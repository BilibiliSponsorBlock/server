import { AsyncLocalStorage } from "async_hooks";
import { Client } from "pg";

/** Only mirror request simulation/replay joins ambient transactions. Normal requests are unchanged. */
export interface OperationContext {
    client: Pick<Client, "query">;
    receivedAt: number;
    active: boolean;
    simulation?: boolean;
    afterCommit: (() => Promise<unknown>)[];
}

export const operationContext = new AsyncLocalStorage<OperationContext>();
export function operationTime(): number {
    return operationContext.getStore()?.receivedAt ?? Date.now();
}

export function qualifyOperationQuery(query: string, schema: string): string {
    // Repository SQL uses simple identifiers. Explicit schema references, CTEs and aliases stay intact.
    return query.replace(/\b(FROM|JOIN|INTO|UPDATE|TRUNCATE(?:\s+TABLE)?)\s+("[A-Za-z_][A-Za-z_0-9]*"|[A-Za-z_][A-Za-z_0-9]*)(?![A-Za-z_0-9"])(\s*\.)?/gi,
        (match, keyword: string, table: string, qualified: string) => {
            if (qualified || /^(SET|SELECT|public|private|excluded)$/i.test(table)) return match;
            return `${keyword} ${schema}.${table}`;
        });
}
