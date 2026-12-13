import { Pool, PoolClient, types } from "pg";
import { randomUUID } from "crypto";
import { config } from "../../config";
import { businessTables, tableSQL } from "./tables";
import { Logger } from "../../utils/logger";

// Replication transports row JSON as text and all cursor/bigint values as strings.
const mirrorTypes = { getTypeParser: (oid: number, format: string) =>
    oid === 20 || oid === 1700 ? (value: string) => value : types.getTypeParser(oid, format as "text") };
export const mirrorPool = new Pool({
    ...config.postgres, database: config.postgres.db, max: 4, types: mirrorTypes,
    connectionTimeoutMillis: config.postgres.connectionTimeoutMillis ?? 5000,
    options: "-c search_path=public -c timezone=UTC", application_name: "bsb-mirror",
});
mirrorPool.on("error", error => Logger.error(error));

export async function inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await mirrorPool.connect();
    try {
        await client.query("BEGIN");
        const result = await work(client);
        await client.query("COMMIT");
        return result;
    } catch (error) {
        await client.query("ROLLBACK");
        throw error;
    } finally { client.release(); }
}

export async function readState<T>(key: string, fallback: T): Promise<T> {
    return (await mirrorPool.query("SELECT value FROM private.mirror_state WHERE key=$1", [key])).rows[0]?.value ?? fallback;
}
export async function writeState(key: string, value: unknown, client: Pick<PoolClient, "query"> = mirrorPool): Promise<void> {
    await client.query(`INSERT INTO private.mirror_state VALUES ($1,$2::jsonb)
        ON CONFLICT (key) DO UPDATE SET value=excluded.value`, [key, JSON.stringify(value)]);
}

const keys = new Map<string, string[]>();
export async function primaryKeys(table: string): Promise<string[]> {
    if (!keys.has(table)) {
        const result = await mirrorPool.query(`SELECT a.attname FROM pg_index i
            JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=ANY(i.indkey)
            WHERE i.indrelid=$1::regclass AND i.indisprimary ORDER BY array_position(i.indkey,a.attnum)`, [tableSQL(table)]);
        if (!result.rows.length) throw new Error(`Missing replication primary key: ${table}`);
        keys.set(table, result.rows.map(row => row.attname));
    }
    return keys.get(table);
}

export async function installCapture(client: Pick<PoolClient, "query"> = mirrorPool): Promise<void> {
    for (const table of businessTables) {
        const args = (await primaryKeys(table)).map(key => `'${key.replace(/'/g, "''")}'`).join(",");
        await client.query(`DO $install$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='${tableSQL(table)}'::regclass AND tgname='mirror_capture' AND tgnargs>0) THEN
                DROP TRIGGER IF EXISTS mirror_capture ON ${tableSQL(table)};
                DROP TRIGGER IF EXISTS mirror_capture_truncate ON ${tableSQL(table)};
                CREATE TRIGGER mirror_capture AFTER INSERT OR UPDATE OR DELETE ON ${tableSQL(table)}
                    FOR EACH ROW EXECUTE FUNCTION private.mirror_capture_change(${args});
                CREATE TRIGGER mirror_capture_truncate AFTER TRUNCATE ON ${tableSQL(table)}
                    FOR EACH STATEMENT EXECUTE FUNCTION private.mirror_capture_change();
            END IF;
        END $install$`);
    }
}

/** A capture gap requires a new epoch and snapshot before replicas can resume. */
export async function configureCapture(enabled: boolean): Promise<void> {
    await inTransaction(async client => {
        if (!enabled) {
            for (const table of businessTables) {
                await client.query(`DROP TRIGGER IF EXISTS mirror_capture ON ${tableSQL(table)}`);
                await client.query(`DROP TRIGGER IF EXISTS mirror_capture_truncate ON ${tableSQL(table)}`);
            }
            await writeState("captureDisabled", true, client);
            return;
        }
        await installCapture(client);
        const disabled = (await client.query("SELECT value FROM private.mirror_state WHERE key='captureDisabled'")).rows[0]?.value;
        if (disabled === true) {
            // Only local replication history is reset; all business tables and receipts are retained.
            await client.query("TRUNCATE private.mirror_capture, private.mirror_log");
            await writeState("epoch", randomUUID(), client);
            await writeState("published", "0", client);
            await writeState("logFloor", "0", client);
            await writeState("snapshot", null, client);
            await writeState("requiresSnapshot", false, client);
        }
        await writeState("captureDisabled", false, client);
    });
}

export async function versions(client: Pick<PoolClient, "query"> = mirrorPool): Promise<{ public: string; private: string }> {
    const result = await client.query(`SELECT (SELECT value FROM public.config WHERE key='version') AS public,
        (SELECT value FROM private.config WHERE key='version') AS private`);
    return result.rows[0];
}

export async function resetSequences(client: Pick<PoolClient, "query">): Promise<void> {
    for (const table of businessTables) {
        const columns = await client.query(`SELECT column_name, pg_get_serial_sequence($1,column_name) AS sequence
            FROM information_schema.columns WHERE table_schema=$2 AND table_name=$3`, [tableSQL(table), ...table.split(".")]);
        for (const column of columns.rows.filter(row => row.sequence)) {
            await client.query(`SELECT setval($1::regclass, GREATEST(COALESCE((SELECT max("${column.column_name}") FROM ${tableSQL(table)}),0),1),
                COALESCE((SELECT max("${column.column_name}") FROM ${tableSQL(table)}),0)>0)`, [column.sequence]);
        }
    }
}
