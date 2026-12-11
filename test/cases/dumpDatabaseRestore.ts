import assert from "assert";
import { execFile } from "child_process";
import { randomUUID } from "crypto";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { promisify } from "util";
import { Pool } from "pg";
import { config } from "../../src/config";
import { dumpDatabase } from "../../src/cronjob/dumpDatabase";

const execute = promisify(execFile);

describe("PostgreSQL backup restore", function() {
    this.timeout(60000);
    it("restores public/private schemas, data, indexes, and sequences into a new database", async () => {
        const originalPostgres = config.postgres;
        const originalDump = config.dumpDatabase;
        const connection = { host: originalPostgres.host, port: originalPostgres.port, user: originalPostgres.user,
            password: originalPostgres.password, connectionTimeoutMillis: 5000 };
        const admin = new Pool({ ...connection, database: "postgres" });
        const suffix = randomUUID().replace(/-/g, "");
        const sourceName = `bsb_test_dump_${suffix}`;
        const targetName = `bsb_test_restore_${suffix}`;
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bsb-pgdump-restore-"));
        let source: Pool | undefined, restored: Pool | undefined;
        try {
            await admin.query(`CREATE DATABASE "${sourceName}"`);
            await admin.query(`CREATE DATABASE "${targetName}"`);
            source = new Pool({ ...connection, database: sourceName });
            await source.query(`CREATE SCHEMA private;
                CREATE TABLE public.backup_probe (id serial PRIMARY KEY, note text NOT NULL);
                CREATE TABLE private.backup_probe (id bigint PRIMARY KEY, note text NOT NULL);
                CREATE UNIQUE INDEX backup_note ON public.backup_probe(note);
                INSERT INTO public.backup_probe(note) VALUES ('公开数据'), ('quote '' and newline' || chr(10) || 'end');
                INSERT INTO private.backup_probe VALUES (9007199254740993, 'private restore probe');`);
            config.postgres = { ...originalPostgres, db: sourceName };
            config.dumpDatabase = { ...originalDump, appExportPath: directory,
                // Legacy CSV table selection must not narrow the full PostgreSQL backup.
                tables: [{ name: "nonexistent_legacy_table" }], s3Upload: { ...originalDump.s3Upload, enabled: false } };
            const archive = await dumpDatabase();
            const header = await fs.open(archive, "r");
            try {
                const buffer = Buffer.alloc(5);
                await header.read(buffer, 0, 5, 0);
                assert.strictEqual(buffer.toString(), "PGDMP");
            } finally { await header.close(); }
            await execute("pg_restore", ["--exit-on-error", "--no-owner", "--no-acl", `--dbname=${targetName}`, archive], {
                env: { ...process.env, PGHOST: connection.host, PGPORT: String(connection.port),
                    PGUSER: connection.user, PGPASSWORD: String(connection.password) },
            });
            restored = new Pool({ ...connection, database: targetName });
            for (const schema of ["public", "private"]) {
                assert.deepStrictEqual((await restored.query(`SELECT * FROM ${schema}.backup_probe ORDER BY id`)).rows,
                    (await source.query(`SELECT * FROM ${schema}.backup_probe ORDER BY id`)).rows);
            }
            assert.strictEqual((await restored.query("INSERT INTO public.backup_probe(note) VALUES ('after restore') RETURNING id")).rows[0].id, 3);
            await assert.rejects(restored.query("INSERT INTO public.backup_probe(note) VALUES ('after restore')"), /duplicate key/);
            assert.deepStrictEqual(await fs.readdir(directory), [path.basename(archive)]);
        } finally {
            config.postgres = originalPostgres;
            config.dumpDatabase = originalDump;
            await Promise.all([source?.end(), restored?.end()]);
            // Only the two random databases created by this test are removed.
            try {
                await admin.query(`DROP DATABASE IF EXISTS "${sourceName}" WITH (FORCE)`);
                await admin.query(`DROP DATABASE IF EXISTS "${targetName}" WITH (FORCE)`);
            } finally {
                await admin.end();
                await fs.rm(directory, { recursive: true, force: true });
            }
        }
    });
});
