import { AsyncLocalStorage } from "async_hooks";
import { Client } from "pg";

/** Only mirror request simulation/replay joins ambient transactions. Normal requests are unchanged. */
export interface OperationContext {
    client: Pick<Client, "query">;
    receivedAt: number;
    active: boolean;
    simulation?: boolean;
    views?: { uuid: string; receivedAt: number }[];
    afterCommit: (() => Promise<unknown>)[];
}

export const operationContext = new AsyncLocalStorage<OperationContext>();
export function operationTime(): number {
    return operationContext.getStore()?.receivedAt ?? Date.now();
}

function extractCteNames(query: string): Set<string> {
    const names = new Set<string>();
    const withMatch = /\bWITH(?:\s+RECURSIVE)?\b/gi;
    let match: RegExpExecArray | null;
    while ((match = withMatch.exec(query)) !== null) {
        let index = match.index + match[0].length;
        for (;;) {
            const head = query.slice(index).match(/^\s*("[A-Za-z_][A-Za-z_0-9]*"|[A-Za-z_][A-Za-z_0-9]*)\s*(?:\([^)]*\)\s*)?\bAS\b(?:\s+(?:NOT\s+)?MATERIALIZED\b)?\s*\(/i);
            if (!head) break;
            names.add(head[1].replace(/^"|"$/g, "").toLowerCase());
            index += head[0].length;
            let depth = 1;
            let inSingleQuote = false;
            while (index < query.length && depth > 0) {
                const ch = query[index++];
                if (ch === "'") {
                    if (query[index] === "'") index++;
                    else inSingleQuote = !inSingleQuote;
                } else if (!inSingleQuote) {
                    if (ch === "(") depth++;
                    else if (ch === ")") depth--;
                }
            }
            const comma = query.slice(index).match(/^\s*,/);
            if (!comma) break;
            index += comma[0].length;
        }
    }
    return names;
}

export function qualifyOperationQuery(query: string, schema: string): string {
    // Repository SQL uses simple identifiers. Explicit schema references, CTEs and aliases stay intact.
    const cteNames = /\bWITH\b/i.test(query) ? extractCteNames(query) : new Set<string>();
    return query.replace(/\b(FROM|JOIN|INTO|UPDATE|TRUNCATE(?:\s+TABLE)?)\s+("[A-Za-z_][A-Za-z_0-9]*"|[A-Za-z_][A-Za-z_0-9]*)(?![A-Za-z_0-9"])(\s*\.)?/gi,
        (match, keyword: string, table: string, qualified: string) => {
            if (qualified || /^(SET|SELECT|public|private|excluded)$/i.test(table)
                || cteNames.has(table.replace(/^"|"$/g, "").toLowerCase())) return match;
            return `${keyword} ${schema}.${table}`;
        });
}
