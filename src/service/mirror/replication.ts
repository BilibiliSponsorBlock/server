import { createHash } from "crypto";
import { PoolClient } from "pg";
import { businessTables, Change, PublishedTransaction, tableSQL } from "./tables";
import { inTransaction, mirrorPool, primaryKeys, readState, writeState } from "./database";
import { config } from "../../config";

export const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const identifier = (value: string): string => `"${value.replace(/"/g, '""')}"`;

async function keyMatch(table: string, alias: string, parameter: string): Promise<string> {
    return (await primaryKeys(table)).map(key => `${alias}.${identifier(key)} IS NOT DISTINCT FROM
        (jsonb_populate_record(NULL::${tableSQL(table)},${parameter}::jsonb)).${identifier(key)}`).join(" AND ");
}

/** Publish a repeatable-read view. Re-read touched keys, rather than sorting transaction IDs as commit order. */
export async function publishChanges(): Promise<void> {
    const client = await mirrorPool.connect();
    let locked = false;
    try {
        locked = (await client.query("SELECT pg_try_advisory_lock(76143001) AS locked")).rows[0].locked;
        if (!locked) return;
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
        let sequence = BigInt((await client.query("SELECT value FROM private.mirror_state WHERE key='published'")).rows[0]?.value ?? "0");
        const transactions = await client.query(`SELECT transaction_id FROM private.mirror_capture
            GROUP BY transaction_id ORDER BY min(id) LIMIT 500`);
        for (const transaction of transactions.rows) {
            const captured = (await client.query(`SELECT table_name,action,old_row,new_row FROM private.mirror_capture
                WHERE transaction_id=$1 ORDER BY id`, [transaction.transaction_id])).rows;
            const changes: Change[] = [];
            for (const item of captured) {
                const table = item.table_name as string;
                tableSQL(table);
                if (item.action === "TRUNCATE") {
                    // Truncate cannot be replayed as a historical statement over a newer view.
                    // Require a new snapshot so the entire affected table is verified together.
                    await writeState("requiresSnapshot", true, client);
                    continue;
                }
                for (const keyRow of [item.old_row, item.new_row].filter(Boolean)) {
                    const row = (await client.query(`SELECT to_jsonb(t)::text AS row FROM ${tableSQL(table)} t
                        WHERE ${await keyMatch(table, "t", "$1")} LIMIT 1`, [keyRow])).rows[0]?.row ?? null;
                    changes.push({ table, action: row ? "UPDATE" : "DELETE", old: keyRow, row });
                }
            }
            const payload = JSON.stringify(changes);
            sequence++;
            await client.query("INSERT INTO private.mirror_log (sequence,transaction_id,payload,digest) VALUES ($1,$2,$3,$4)",
                [sequence.toString(), transaction.transaction_id, payload, digest(payload)]);
            await client.query("DELETE FROM private.mirror_capture WHERE transaction_id=$1", [transaction.transaction_id]);
        }
        await writeState("published", sequence.toString(), client);
        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        if (locked) await client.query("SELECT pg_advisory_unlock(76143001)");
        client.release();
    }
}

export async function applyChange(client: PoolClient, change: Change): Promise<void> {
    const table = tableSQL(change.table);
    if (!change.old || !["UPDATE", "DELETE"].includes(change.action)) throw new Error("Invalid replication operation");
    if (change.table.endsWith(".config") && JSON.parse(change.old).key === "version") throw new Error("Schema version is not a data change");
    await client.query(`DELETE FROM ${table} t WHERE ${await keyMatch(change.table, "t", "$1")}`, [change.old]);
    if (change.row) {
        if (change.table.endsWith(".config") && JSON.parse(change.row).key === "version") throw new Error("Invalid config change");
        await client.query(`INSERT INTO ${table} SELECT * FROM jsonb_populate_record(NULL::${table},$1::jsonb)`, [change.row]);
        const keys = await primaryKeys(change.table);
        const actual = (await client.query(`SELECT to_jsonb(t)::text AS row FROM ${table} t
            WHERE ${keys.map(key => `t.${identifier(key)} IS NOT DISTINCT FROM (jsonb_populate_record(NULL::${table},$1::jsonb)).${identifier(key)}`).join(" AND ")}`, [change.row])).rows[0]?.row;
        if (actual !== change.row) throw new Error("Applied row checksum mismatch");
    }
}

export async function applyTransaction(event: PublishedTransaction, epoch: string): Promise<void> {
    const payload = JSON.stringify(event.changes);
    if (digest(payload) !== event.digest) throw new Error("Incremental checksum mismatch");
    await inTransaction(async client => {
        await client.query("SELECT pg_advisory_xact_lock(76143002)");
        const state = (await client.query("SELECT value FROM private.mirror_state WHERE key='replica' FOR UPDATE")).rows[0]?.value;
        if (!state || state.epoch !== epoch) throw new Error("Replication epoch mismatch");
        if (BigInt(event.sequence) <= BigInt(state.cursor)) return;
        if (BigInt(event.sequence) !== BigInt(state.cursor) + 1n) throw new Error("Replication sequence gap");
        await client.query("SET LOCAL bsb.replication_apply='on'");
        if (!state.includedTransactions.includes(event.transaction)) {
            for (const change of event.changes) await applyChange(client, change);
        }
        state.includedTransactions = state.includedTransactions.filter((id: string) => id !== event.transaction);
        state.cursor = event.sequence;
        await client.query(`UPDATE private.mirror_outbox o SET status='applied' FROM private.mirror_operation_receipts r
            WHERE o.id=r.operation_id AND r.node_id=$1 AND o.status IN ('accepted','queued')`, [await readState<string | null>("nodeID", null)]);
        await writeState("replica", state, client);
    });
}

export async function expireLog(): Promise<void> {
    await inTransaction(async client => {
        await client.query("SELECT pg_advisory_xact_lock(76143001)");
        const expired = await client.query(`DELETE FROM private.mirror_log WHERE created_at < now()-($1 * interval '1 day') RETURNING sequence::text`, [config.mirror.logDays]);
        if (expired.rows.length) {
            const floor = expired.rows.reduce((max, row) => BigInt(row.sequence) > max ? BigInt(row.sequence) : max, 0n);
            const previous = BigInt(await readState("logFloor", "0"));
            await writeState("logFloor", (floor > previous ? floor : previous).toString(), client);
        }
    });
}

export async function validateTables(): Promise<void> {
    for (const table of businessTables) await primaryKeys(table);
}
