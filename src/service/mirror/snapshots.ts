import { spawn } from "child_process";
import { createReadStream, createWriteStream } from "fs";
import fs from "fs/promises";
import path from "path";
import { randomUUID, createHash } from "crypto";
import { uuidPattern } from "./identity";
import { pipeline } from "stream/promises";
import { PoolClient } from "pg";
import { config } from "../../config";
import { businessTables, protocolVersion, tableSQL } from "./tables";
import { mirrorPool, readState, versions, writeState } from "./database";
import { businessSnapshotFile, businessSnapshotFormat, deriveBusinessSnapshot, unpackBusinessSnapshot } from "./snapshotArtifact";

export interface Snapshot {
    id: string;
    protocol: number;
    format: typeof businessSnapshotFormat;
    epoch: string;
    cursor: string;
    includedTransactions: string[];
    versions: { public: string; private: string };
    createdAt: string;
    sha256: string;
    bytes: number;
    tables: Record<string, { count: string; blocks: string[] }>;
}
const quote = (value: string): string => `'${value.replace(/'/g, "''")}'`;
// Counts are computed separately from the grouped block digest (including empty tables).
export async function tableManifest(client: Pick<PoolClient, "query">, table: string): Promise<{ count: string; blocks: string[] }> {
    const result = await client.query(`WITH rows AS MATERIALIZED (SELECT md5(to_jsonb(t)::text) AS hash FROM ${tableSQL(table)} t),
        numbered AS (SELECT hash,(row_number() OVER (ORDER BY hash)-1)/10000 AS block FROM rows),
        blocks AS (SELECT block,md5(string_agg(hash,'' ORDER BY hash)) AS hash FROM numbered GROUP BY block)
        SELECT (SELECT count(*)::text FROM rows) AS count,
        COALESCE((SELECT jsonb_agg(hash ORDER BY block) FROM blocks),'[]'::jsonb) AS blocks`);
    return result.rows[0];
}

export function pgEnvironment(): NodeJS.ProcessEnv {
    return { ...process.env, PGHOST: config.postgres.host, PGPORT: String(config.postgres.port),
        PGUSER: config.postgres.user, PGPASSWORD: String(config.postgres.password), PGDATABASE: config.postgres.db,
        PGOPTIONS: "-c search_path=public -c timezone=UTC", PGCONNECT_TIMEOUT: "15" };
}

export async function pgCommand(command: string, args: string[], output?: string): Promise<void> {
    const child = spawn(command, args, { env: pgEnvironment(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let error = "";
    child.stderr.on("data", data => { error = (error + String(data)).slice(-8192); });
    const completion = new Promise<void>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", code => code === 0 ? resolve() : reject(new Error(`${command} failed (${code}): ${error}`)));
    });
    const transfer = output ? pipeline(child.stdout, createWriteStream(output, { mode: 0o600 })) : (child.stdout.resume(), Promise.resolve());
    await Promise.all([completion, transfer]);
}

export async function fileDigest(file: string): Promise<string> {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest("hex");
}

export async function checkPgTools(): Promise<void> {
    // pg_dump rejects older clients. Verify the supported major explicitly before enabling backups.
    const version = Number((await mirrorPool.query("SHOW server_version_num")).rows[0].server_version_num);
    const child = spawn("pg_dump", ["--version"], { windowsHide: true });
    let output = "";
    child.stdout.on("data", data => { output += String(data); });
    await new Promise<void>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", code => code === 0 ? resolve() : reject(new Error("pg_dump is unavailable")));
    });
    const major = Number(output.match(/(\d+)\.\d+/)?.[1]);
    if (!major || major < Math.floor(version / 10000)) {
        throw new Error(`pg_dump ${major || "unknown"} is older than PostgreSQL ${Math.floor(version / 10000)}; use a server image with matching or newer PostgreSQL client tools`);
    }
    await pgCommand("pg_restore", ["--version"]);
    await pgCommand("psql", ["--version"]);
}

let activeSnapshot: Promise<Snapshot | null> | undefined;

export function createSnapshot(): Promise<Snapshot | null> {
    if (!activeSnapshot) activeSnapshot = buildSnapshot().finally(() => { activeSnapshot = undefined; });
    return activeSnapshot;
}

async function buildSnapshot(): Promise<Snapshot | null> {
    const client = await mirrorPool.connect();
    const root = path.resolve(config.mirror.backupDirectory);
    const id = randomUUID();
    const temporary = path.join(root, `${id}.tmp`);
    let snapshotLock = false;
    let publicationLock = false;
    try {
        snapshotLock = (await client.query("SELECT pg_try_advisory_lock(76143003) AS locked")).rows[0].locked;
        if (!snapshotLock) return null;
        // Keep publication from clearing/setting the truncate flag during this snapshot.
        // Business writers continue; their transactional capture remains pending.
        await client.query("SELECT pg_advisory_lock(76143001)");
        publicationLock = true;
        await fs.mkdir(root, { recursive: true, mode: 0o700 });
        await fs.mkdir(temporary, { mode: 0o700 });
        // A truncate invalidates older cursors; rotate the epoch before taking the snapshot.
        if (await readState("requiresSnapshot", false)) await writeState("epoch", randomUUID());
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const exported = (await client.query("SELECT pg_export_snapshot() AS snapshot")).rows[0].snapshot;
        const manifest: Snapshot = {
            id, protocol: protocolVersion, format: businessSnapshotFormat, epoch: (await client.query("SELECT value FROM private.mirror_state WHERE key='epoch'")).rows[0].value,
            cursor: (await client.query("SELECT value FROM private.mirror_state WHERE key='published'")).rows[0]?.value ?? "0",
            includedTransactions: (await client.query("SELECT DISTINCT transaction_id FROM private.mirror_capture")).rows.map(row => row.transaction_id),
            versions: await versions(client), createdAt: new Date().toISOString(), sha256: "", bytes: 0, tables: {},
        };
        const archive = path.join(temporary, "internal.dump");
        await fs.writeFile(archive, "", { flag: "wx", mode: 0o600 });
        // Export the database once. The mirror artifact is extracted from this archive offline.
        await pgCommand("pg_dump", ["--format=custom", "--compress=gzip:1", "--no-owner", "--no-acl",
            "--no-publications", "--no-subscriptions", `--snapshot=${exported}`, `--file=${archive}`]);
        for (const table of businessTables) manifest.tables[table] = await tableManifest(client, table);
        await client.query("COMMIT");
        const businessFile = path.join(temporary, businessSnapshotFile);
        await deriveBusinessSnapshot(archive, businessFile);
        manifest.sha256 = await fileDigest(businessFile);
        manifest.bytes = (await fs.stat(businessFile)).size;
        await fs.writeFile(path.join(temporary, "manifest.json"), JSON.stringify(manifest), { mode: 0o600 });
        await fs.rename(temporary, path.join(root, id));
        await writeState("snapshot", manifest);
        await writeState("requiresSnapshot", false);
        for (const entry of await fs.readdir(root, { withFileTypes: true })) {
            if (!entry.isDirectory() || !uuidPattern.test(entry.name) || entry.name === id) continue;
            const directory = path.join(root, entry.name);
            if ((await fs.stat(directory)).mtimeMs < Date.now() - config.mirror.backupDays * 86400000) {
                await fs.rm(directory, { recursive: true });
            }
        }
        return manifest;
    } catch (error) {
        await client.query("ROLLBACK");
        await fs.rm(temporary, { recursive: true, force: true });
        throw error;
    } finally {
        if (publicationLock) await client.query("SELECT pg_advisory_unlock(76143001)");
        if (snapshotLock) await client.query("SELECT pg_advisory_unlock(76143003)");
        client.release();
    }
}

export async function restoreSnapshot(manifest: Snapshot, archive: string): Promise<void> {
    if (manifest.protocol !== protocolVersion || manifest.format !== businessSnapshotFormat
        || JSON.stringify(manifest.versions) !== JSON.stringify(await versions())) {
        throw new Error("Snapshot protocol/schema mismatch; deploy matching server versions");
    }
    if (JSON.stringify(Object.keys(manifest.tables).sort()) !== JSON.stringify([...businessTables].sort())) throw new Error("Snapshot table set mismatch");
    if (await fileDigest(archive) !== manifest.sha256) throw new Error("Snapshot checksum mismatch");
    const staging = await fs.mkdtemp(path.join(path.dirname(archive), ".restore-"));
    const sqlFile = path.join(staging, "data.sql");
    const prefix = path.join(staging, "prefix.sql");
    const suffix = path.join(staging, "suffix.sql");
    try {
        await unpackBusinessSnapshot(archive, sqlFile);
        await fs.writeFile(prefix, `SET LOCAL bsb.replication_apply='on';\nTRUNCATE private.mirror_view_fence, ${businessTables.map(tableSQL).join(",")};\n`, { mode: 0o600 });
        let verification = "";
        for (const table of businessTables) {
            // Verify restored contents inside the same transaction, before opening the service.
            const expected = manifest.tables[table];
            verification += `DO $verify$ DECLARE actual jsonb; BEGIN
                WITH rows AS MATERIALIZED (SELECT md5(to_jsonb(t)::text) AS hash FROM ${tableSQL(table)} t),
                numbered AS (SELECT hash,(row_number() OVER (ORDER BY hash)-1)/10000 AS block FROM rows),
                blocks AS (SELECT block,md5(string_agg(hash,'' ORDER BY hash)) AS hash FROM numbered GROUP BY block)
                SELECT jsonb_build_object('count',(SELECT count(*)::text FROM rows),'blocks',
                    COALESCE((SELECT jsonb_agg(hash ORDER BY block) FROM blocks),'[]'::jsonb)) INTO actual;
                IF actual <> ${quote(JSON.stringify(expected))}::jsonb THEN RAISE EXCEPTION 'Mirror table verification failed: ${table}'; END IF;
            END $verify$;\n`;
        }
        verification += `DO $sequences$ DECLARE r record; n bigint; BEGIN
            FOR r IN SELECT table_schema,table_name,column_name,pg_get_serial_sequence(format('%I.%I',table_schema,table_name),column_name) AS sequence
                FROM information_schema.columns WHERE format('%s.%s',table_schema,table_name)=ANY(ARRAY[${businessTables.map(quote).join(",")}]) LOOP
                IF r.sequence IS NOT NULL THEN
                    EXECUTE format('SELECT max(%I) FROM %I.%I',r.column_name,r.table_schema,r.table_name) INTO n;
                    PERFORM setval(r.sequence::regclass,GREATEST(COALESCE(n,0),1),COALESCE(n,0)>0);
                END IF;
            END LOOP;
        END $sequences$;\n`;
        const replica = { epoch: manifest.epoch, cursor: manifest.cursor, includedTransactions: manifest.includedTransactions, ready: false };
        verification += `INSERT INTO private.mirror_state VALUES ('replica',${quote(JSON.stringify(replica))}::jsonb)
            ON CONFLICT (key) DO UPDATE SET value=excluded.value;\n`;
        await fs.writeFile(suffix, verification, { mode: 0o600 });
        await pgCommand("psql", ["-X", "--set=ON_ERROR_STOP=1", "--single-transaction", "--file", prefix, "--file", sqlFile, "--file", suffix]);
    } finally {
        await fs.rm(staging, { recursive: true, force: true });
    }
}
