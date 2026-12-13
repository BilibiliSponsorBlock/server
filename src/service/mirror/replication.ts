import { createHash } from "crypto";
import { PoolClient } from "pg";
import { businessTables, Change, PublishedTransaction, tableSQL } from "./tables";
import { inTransaction, mirrorPool, primaryKeys, writeState } from "./database";
import { cachedTables, addCacheKeys, invalidateKeys } from "./invalidation";
import { reputationKey } from "../redis/redisKeys";
import { config } from "../../config";

export const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const identifier = (value: string): string => `"${value.replace(/"/g, '""')}"`;

async function keyMatch(table: string, alias: string, parameter: string): Promise<string> {
    return (await primaryKeys(table)).map(key => `${alias}.${identifier(key)} =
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
        const captured = await client.query(`WITH pending AS (
            SELECT transaction_id,min(id) AS first_id FROM private.mirror_capture
            GROUP BY transaction_id ORDER BY min(id) LIMIT 500
        ) SELECT c.* FROM pending p JOIN private.mirror_capture c USING(transaction_id) ORDER BY p.first_id,c.id`);
        const events = new Map<string, Map<string, Change>>();
        const lookups = new Map<string, Map<string, Change>>();
        for (const item of captured.rows) {
            const table = item.table_name as string;
            tableSQL(table);
            const changes = events.get(item.transaction_id) ?? new Map<string, Change>();
            events.set(item.transaction_id, changes);
            if (item.action === "TRUNCATE") { await writeState("requiresSnapshot", true, client); continue; }
            if (item.action === "VIEWS") {
                if (!changes.has("views")) changes.set("views", { table, action: "VIEWS", old: null, row: null, views: [] });
                changes.get("views").views.push({ uuid: item.view_uuid, delta: item.view_delta, id: item.id });
                continue;
            }
            const rows = lookups.get(table) ?? new Map<string, Change>();
            lookups.set(table, rows);
            // v3 capture stores canonical key-only jsonb text, including lossless bigint keys.
            for (const key of [item.old_row, item.new_row].filter(Boolean)) {
                if (!rows.has(key)) rows.set(key, { table, action: "DELETE", old: key, row: null });
                changes.set(table + key, rows.get(key));
            }
        }
        for (const [table, rows] of lookups) {
            const values = [...rows.values()];
            // Full rows already include every visible delta, including those still awaiting publication.
            const fence = table === "public.sponsorTimes" ? `,
                (SELECT max(id)::text FROM private.mirror_capture WHERE view_uuid=(k.data::jsonb->>'UUID')) AS through` : "";
            const result = await client.query(`SELECT k.n, to_jsonb(t)::text AS row ${fence}
                FROM unnest($1::text[]) WITH ORDINALITY AS k(data,n)
                LEFT JOIN ${tableSQL(table)} t ON ${await keyMatch(table, "t", "k.data")}`, [values.map(v => v.old)]);
            for (const found of result.rows) {
                const change = values[Number(found.n) - 1];
                if (found.row && found.row !== "null") { change.row = found.row; change.action = "UPDATE"; }
                if (found.through) change.through = found.through;
            }
        }
        if (events.size) {
            const logs = [...events].map(([id, changes]) => {
                const payload = JSON.stringify([...changes.values()].sort((a,b) => Number(!!a.views) - Number(!!b.views)));
                return [(++sequence).toString(), id, payload, digest(payload)];
            });
            await client.query(`INSERT INTO private.mirror_log(sequence,transaction_id,payload,digest)
                SELECT * FROM unnest($1::bigint[],$2::text[],$3::text[],$4::text[])`, logs[0].map((_, i) => logs.map(row => row[i])));
            await client.query("DELETE FROM private.mirror_capture WHERE transaction_id=ANY($1::text[])", [[...events.keys()]]);
            await writeState("published", sequence.toString(), client);
        }
        await client.query("COMMIT");
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally {
        if (locked) await client.query("SELECT pg_advisory_unlock(76143001)");
        client.release();
    }
}

export async function applyChange(client: PoolClient, change: Change, invalidations = new Set<string>()): Promise<void> {
    const table = tableSQL(change.table);
    if (change.action === "VIEWS") {
        if (change.table !== "public.sponsorTimes" || !Array.isArray(change.views) || !change.views.length
            || change.views.some(v => !v.uuid || !/^[1-9]\d*$/.test(v.id) || !/^-?[1-9]\d*$/.test(v.delta))) {
            throw new Error("Invalid counter event");
        }
        const applied = await client.query(`WITH incoming AS (
            SELECT uuid, sum(delta) AS amount FROM jsonb_to_recordset($1::jsonb) d(uuid text, delta bigint, id bigint)
            LEFT JOIN private.mirror_view_fence f USING(uuid) WHERE d.id > COALESCE(f.through_id,0) GROUP BY uuid
        ), updated AS (
            UPDATE public."sponsorTimes" s SET views=s.views+i.amount FROM incoming i WHERE s."UUID"=i.uuid RETURNING s."userID",s.views,i.amount
        ) SELECT (SELECT count(*) FROM incoming)=(SELECT count(*) FROM updated) AS ok,
            ARRAY(SELECT DISTINCT "userID" FROM updated WHERE (views>5)<>(views-amount>5)) AS changed`, [JSON.stringify(change.views)]);
        for (const owner of applied.rows[0].changed) invalidations.add(reputationKey(owner));
        if (!applied.rows[0].ok) throw new Error("Missing counter baseline");
        return;
    }
    if (!change.old || !["UPDATE", "DELETE"].includes(change.action)) throw new Error("Invalid replication operation");
    if (change.table.endsWith(".config") && JSON.parse(change.old).key === "version") throw new Error("Schema version is not a data change");
    if (cachedTables.has(change.table)) {
        const previous = await client.query(`SELECT * FROM ${table} t WHERE ${await keyMatch(change.table, "t", "$1")}`, [change.old]);
        addCacheKeys(invalidations, change.table, previous.rows[0]);
        if (change.row) addCacheKeys(invalidations, change.table, JSON.parse(change.row));
    }
    if (change.table === "public.sponsorTimes" && change.through) {
        await client.query(`INSERT INTO private.mirror_view_fence(uuid,through_id) VALUES ($1,$2)
            ON CONFLICT(uuid) DO UPDATE SET through_id=GREATEST(mirror_view_fence.through_id,excluded.through_id)`,
        [JSON.parse(change.old).UUID, change.through]);
    }
    if (!change.row) await client.query(`DELETE FROM ${table} t WHERE ${await keyMatch(change.table, "t", "$1")}`, [change.old]);
    if (change.row) {
        if (change.table.endsWith(".config") && JSON.parse(change.row).key === "version") throw new Error("Invalid config change");
        const keys = await primaryKeys(change.table);
        const columns = Object.keys(JSON.parse(change.row)).filter(k => !keys.includes(k));
        const updates = (columns.length ? columns : keys).map(k => `${identifier(k)}=EXCLUDED.${identifier(k)}`).join(",");
        const actual = (await client.query(`INSERT INTO ${table} AS t SELECT * FROM jsonb_populate_record(NULL::${table},$1::jsonb)
            WHERE true ON CONFLICT (${keys.map(identifier).join(",")}) DO UPDATE SET ${updates} RETURNING to_jsonb(t)::text AS row`, [change.row])).rows[0]?.row;
        if (actual !== change.row) throw new Error("Applied row checksum mismatch");
    }
}

export async function applyTransaction(event: PublishedTransaction, epoch: string): Promise<void> {
    const payload = JSON.stringify(event.changes);
    if (digest(payload) !== event.digest) throw new Error("Incremental checksum mismatch");
    const invalidations = new Set<string>();
    await inTransaction(async client => {
        await client.query("SELECT pg_advisory_xact_lock(76143002)");
        const state = (await client.query("SELECT value FROM private.mirror_state WHERE key='replica' FOR UPDATE")).rows[0]?.value;
        if (!state || state.epoch !== epoch) throw new Error("Replication epoch mismatch");
        if (BigInt(event.sequence) <= BigInt(state.cursor)) return;
        if (BigInt(event.sequence) !== BigInt(state.cursor) + 1n) throw new Error("Replication sequence gap");
        await client.query("SET LOCAL bsb.replication_apply='on'");
        if (!state.includedTransactions.includes(event.transaction)) {
            for (const change of event.changes) await applyChange(client, change, invalidations);
        }
        state.includedTransactions = state.includedTransactions.filter((id: string) => id !== event.transaction);
        state.cursor = event.sequence;
        if (event.changes.some(c => c.table === "private.mirror_operation_receipts")) {
            await client.query(`UPDATE private.mirror_outbox o SET status='applied' FROM private.mirror_operation_receipts r
                WHERE o.id=r.operation_id AND r.node_id=(SELECT (value #>> '{}')::uuid FROM private.mirror_state WHERE key='nodeID')
                AND o.status IN ('accepted','queued')`);
        }
        await writeState("replica", state, client);
    });
    await invalidateKeys(invalidations);
}

export async function expireLog(): Promise<void> {
    await inTransaction(async client => {
        await client.query("SELECT pg_advisory_xact_lock(76143001)");
        const expired = await client.query(`WITH removed AS (DELETE FROM private.mirror_log WHERE sequence IN (
            SELECT sequence FROM private.mirror_log WHERE created_at < now()-($1 * interval '1 day')
            ORDER BY sequence LIMIT 5000) RETURNING sequence) SELECT max(sequence)::text AS floor FROM removed`, [config.mirror.logDays]);
        const floor = expired.rows[0].floor;
        if (floor) await writeState("logFloor", floor, client);
    });
}

export async function validateTables(): Promise<void> {
    for (const table of businessTables) await primaryKeys(table);
}
