import assert from "assert";
import { db, privateDB } from "../../src/databases/databases";
import { Postgres } from "../../src/databases/Postgres";
import { config } from "../../src/config";
import { Pool } from "pg";
import fs from "fs";
import sinon from "sinon";

describe("PostgreSQL schema layout", () => {
    const key = "schema-transaction-test";
    afterEach(async () => {
        await db.prepare("run", "DELETE FROM config WHERE key = ?", [key]);
        await privateDB.prepare("run", "DELETE FROM config WHERE key = ?", [key]);
    });

    it("uses one database and keeps same-named tables separate under concurrent queries", async () => {
        const queries = Array.from({ length: 20 }, async () => {
            const main = await db.prepare("get", "SELECT current_database() AS db, current_schema() AS schema, value FROM config WHERE key='version'");
            const secret = await privateDB.prepare("get", "SELECT current_database() AS db, current_schema() AS schema, value FROM config WHERE key='version'");
            assert.strictEqual(main.db, secret.db);
            assert.strictEqual(main.schema, "public");
            assert.strictEqual(secret.schema, "private");
            assert.strictEqual(main.value, "47");
            assert.strictEqual(secret.value, "22");
        });
        await Promise.all(queries);
    });

    it("commits cross-schema writes on one connection", async () => {
        await db.transaction(async (client) => {
            await client.query("INSERT INTO public.config VALUES ($1, 'main')", [key]);
            await client.query("INSERT INTO private.config VALUES ($1, 'private')", [key]);
        });
        assert.strictEqual((await db.prepare("get", "SELECT value FROM config WHERE key=?", [key])).value, "main");
        assert.strictEqual((await privateDB.prepare("get", "SELECT value FROM config WHERE key=?", [key])).value, "private");
    });

    it("rolls back both schemas when the second write fails and releases the connection", async () => {
        await assert.rejects(db.transaction(async (client) => {
            await client.query("INSERT INTO public.config VALUES ($1, 'main')", [key]);
            await client.query("INSERT INTO private.config VALUES ('version', 'duplicate')");
        }), /duplicate key/);
        assert.strictEqual(await db.prepare("get", "SELECT value FROM config WHERE key=?", [key]), undefined);
        assert.strictEqual((await privateDB.prepare("get", "SELECT value FROM config WHERE key='version'")).value, "22");
    });

    it("tracks active transactions on commit and rollback", async () => {
        const pg = db;
        const before = pg.activePostgresRequests;
        await pg.transaction(async (client) => {
            assert.strictEqual(pg.activePostgresRequests, before + 1);
            await client.query("SELECT 1");
        });
        assert.strictEqual(pg.activePostgresRequests, before);
        assert(pg.writeResponseTime.length > 0);
        await assert.rejects(pg.transaction(async (client) => {
            assert.strictEqual(pg.activePostgresRequests, before + 1);
            await client.query("SELECT 1 / 0");
        }), /division by zero/);
        assert.strictEqual(pg.activePostgresRequests, before);
        assert(pg.failedResponseTime.length > 0);
    });

    it("releases the active count when acquiring a transaction connection fails", async () => {
        const pg = db;
        const before = pg.activePostgresRequests;
        const stub = sinon.stub((pg as any).pool, "connect").rejects(new Error("pool unavailable"));
        try {
            await assert.rejects(pg.transaction((client) => client.query("SELECT 1")), /pool unavailable/);
            assert.strictEqual(pg.activePostgresRequests, before);
        } finally { stub.restore(); }
    });

    it("does not fall back to public when a private table is absent", async () => {
        await assert.rejects(privateDB.prepare("all", 'SELECT * FROM "vipUsers"'), /failed after/);
    });
});

// Separate database so malformed schema fixtures cannot affect the API tests.

describe("PostgreSQL migration startup checks", function() {
    this.timeout(15000);
    const database = `bsb_test_schema_startup_${process.pid}`;
    let admin: Pool;
    let fixtures: Pool;
    const adapter = (createDbIfNotExists = true) => new Postgres({
        schema: "private", fileNamePrefix: "private", readOnly: false, createDbIfNotExists,
        dbSchemaFileName: config.privateDBSchema, dbSchemaFolder: config.schemaFolder,
        postgres: { ...config.postgres, database }, postgresReadOnly: { ...config.postgresReadOnly, enabled: false }
    });
    before(async () => {
        admin = new Pool({ ...config.postgres, database: "postgres" });
        await admin.query(`CREATE DATABASE "${database}"`);
        fixtures = new Pool({ ...config.postgres, database });
    });
    after(async () => {
        if (fixtures) {
            await fixtures.end();
            await admin.query(`DROP DATABASE "${database}"`);
        }
        await admin?.end();
    });
    beforeEach(async () => {
        await fixtures.query("DROP SCHEMA IF EXISTS private CASCADE; CREATE SCHEMA private");
    });
    for (const create of [true, false]) {
        it(`rejects a precreated private schema, auto-init=${create}`, async () => {
            const connection = adapter(create);
            try { await assert.rejects(connection.init(), /Incomplete private schema/); }
            finally { await connection.close(); }
            assert.strictEqual((await fixtures.query("SELECT to_regclass('private.votes') AS name")).rows[0].name, null);
        });
        it(`rejects a missing private version, auto-init=${create}`, async () => {
            await fixtures.query("CREATE TABLE private.config (key text PRIMARY KEY, value text)");
            const connection = adapter(create);
            try { await assert.rejects(connection.init(), /Incomplete private schema/); }
            finally { await connection.close(); }
            assert.strictEqual((await fixtures.query("SELECT count(*)::int AS count FROM private.config")).rows[0].count, 0);
        });
    }
    it("still permits explicitly initializing private tables for a new database", async () => {
        const connection = adapter();
        try {
            await connection.init(true);
            assert.strictEqual((await fixtures.query("SELECT value FROM private.config WHERE key='version'")).rows[0].value, "22");
        } finally { await connection.close(); }
    });

    it("removes legacy mirror state while preserving unrelated configuration", async () => {
        const connection = await fixtures.connect();
        try {
            await connection.query("CREATE TABLE public.config (key text PRIMARY KEY, value text)");
            await connection.query("INSERT INTO public.config VALUES ('version', '43'), ('mirrorHeartbeat', '123'), ('retained', 'value')");
            await connection.query(fs.readFileSync("databases/_upgrade_sponsorTimes_44.sql", "utf8"));
            await connection.query(`INSERT INTO public.mirrors ("mirrorId", "url", "publicKey", "createdAt")
                VALUES ('legacy', 'https://legacy.example.invalid', 'legacy-key', 1)`);
            await connection.query("UPDATE public.config SET value = '46' WHERE key = 'version'");
            await connection.query("CREATE TABLE private.config (key text PRIMARY KEY, value text)");
            await connection.query("INSERT INTO private.config VALUES ('version', '17')");
            await connection.query("SET search_path TO private");

            // The migration targets public explicitly and is safe to repeat.
            for (let attempt = 0; attempt < 2; attempt++) {
                await connection.query(fs.readFileSync("databases/_upgrade_sponsorTimes_47.sql", "utf8"));
                assert.strictEqual((await connection.query("SELECT to_regclass('public.mirrors') AS name")).rows[0].name, null);
                assert.deepStrictEqual((await connection.query("SELECT key, value FROM public.config ORDER BY key")).rows, [
                    { key: "retained", value: "value" },
                    { key: "version", value: "47" },
                ]);
                assert.strictEqual((await connection.query("SELECT value FROM private.config WHERE key='version'")).rows[0].value, "17");
            }
        } finally {
            await connection.query("ROLLBACK");
            await connection.query("RESET search_path");
            await connection.query("DROP TABLE IF EXISTS public.mirrors, public.config");
            connection.release();
        }
    });

    it("upgrades a ready v21 rollup without clearing any progress or video references", async () => {
        await fixtures.query(`SET search_path=private;${fs.readFileSync(config.privateDBSchema, "utf8")}RESET search_path;`);
        for (let version = 16; version <= 21; version++) {
            const sql = fs.readFileSync(`databases/_upgrade_private_${version}.sql`, "utf8");
            await fixtures.query(`SET search_path=private;${sql}RESET search_path;`);
        }
        await fixtures.query(`INSERT INTO private.statistics_rollup_state VALUES (true,'[600,null]',true,12345,38);
            INSERT INTO private.dashboard_video_refs VALUES ('retained-video')`);
        const adapter21 = adapter(false);
        try {
            await adapter21.init();
            const row = (await fixtures.query(`SELECT identity,ready,generation::int,phase,page_cursor,seed_until,
                (SELECT video_id FROM private.dashboard_video_refs) AS video FROM private.statistics_rollup_state`)).rows[0];
            assert.deepStrictEqual(row, { identity: "[600,null]", ready: true, generation: 38, phase: "active",
                page_cursor: null, seed_until: null, video: "retained-video" });
        } finally { await adapter21.close(); }
    });

    it("renames legacy queue storage without discarding ciphertext during schema upgrade", async () => {
        await fixtures.query(`SET search_path=private;${fs.readFileSync(config.privateDBSchema, "utf8")}RESET search_path;`);
        for (const version of [16, 17, 18]) {
            await fixtures.query(`SET search_path=private;${fs.readFileSync(`databases/_upgrade_private_${version}.sql`, "utf8")}RESET search_path;`);
        }
        const id = "00000000-0000-0000-0000-000000000019";
        await fixtures.query("INSERT INTO private.mirror_outbox (id,encrypted,bytes) VALUES ($1,$2,$3)", [id, "legacy-ciphertext", 17]);
        const connection = adapter(false);
        try {
            await connection.init();
            assert.strictEqual((await fixtures.query("SELECT value FROM private.config WHERE key='version'")).rows[0].value, "22");
            assert.strictEqual((await fixtures.query("SELECT payload FROM private.mirror_outbox WHERE id=$1", [id])).rows[0].payload, "legacy-ciphertext");
            assert.strictEqual((await fixtures.query("SELECT 1 FROM information_schema.columns WHERE table_schema='private' AND table_name='mirror_outbox' AND column_name='encrypted'")).rowCount, 0);
        } finally { await connection.close(); }
    });

    it("upgrades an existing private v15 database without changing votes and restarts safely", async () => {
        await fixtures.query(`SET search_path=private;${fs.readFileSync(config.privateDBSchema, "utf8")}RESET search_path;`);
        await fixtures.query(`INSERT INTO private.votes ("UUID", "userID", "hashedIP", "type")
            VALUES ('migration-vote', 'migration-user', 'migration-ip', 1)`);
        assert.strictEqual((await fixtures.query("SELECT value FROM private.config WHERE key='version'")).rows[0].value, "15");
        for (let attempt = 0; attempt < 2; attempt++) {
            const connection = adapter(false);
            try {
                await connection.init();
                assert.strictEqual((await fixtures.query("SELECT value FROM private.config WHERE key='version'")).rows[0].value, "22");
                assert.strictEqual((await fixtures.query("SELECT count(*)::int AS count FROM private.segment_daily_stats")).rows[0].count, 0);
                assert.strictEqual((await fixtures.query("SELECT count(*)::int AS count FROM private.votes WHERE \"UUID\"='migration-vote'")).rows[0].count, 1);
                assert.strictEqual((await fixtures.query("SELECT to_regclass('public.segment_daily_stats') AS name")).rows[0].name, null);
            } finally { await connection.close(); }
        }
    });

});
