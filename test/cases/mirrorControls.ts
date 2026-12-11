import assert from "assert";
import { randomUUID } from "crypto";
import { config } from "../../src/config";
import { businessTables, tableSQL } from "../../src/service/mirror/tables";
import { configureCapture, mirrorPool, readState, writeState } from "../../src/service/mirror/database";
import { client } from "../utils/httpClient";

describe("primary replication controls", () => {
    const key = `capture-control-${randomUUID()}`;
    const initialEnabled = config.mirror.enabled;
    after(async () => {
        for (const table of businessTables) {
            await mirrorPool.query(`DROP TRIGGER IF EXISTS mirror_capture ON ${tableSQL(table)}`);
            await mirrorPool.query(`DROP TRIGGER IF EXISTS mirror_capture_truncate ON ${tableSQL(table)}`);
        }
        await mirrorPool.query("DELETE FROM public.config WHERE key=$1", [key]);
        await mirrorPool.query("TRUNCATE private.mirror_capture,private.mirror_log");
        await mirrorPool.query("DELETE FROM private.mirror_state WHERE key='captureDisabled'");
        config.mirror.enabled = initialEnabled;
    });

    it("stops capture for primary writes and creates a fresh history on re-enable", async () => {
        await configureCapture(true);
        const oldEpoch = randomUUID();
        await writeState("epoch", oldEpoch);
        await writeState("published", "20");
        await writeState("logFloor", "10");
        await writeState("snapshot", { id: "old-snapshot" });
        await mirrorPool.query("INSERT INTO public.config (key,value) VALUES ($1,'before-disable')", [key]);
        const before = (await mirrorPool.query("SELECT COUNT(*)::text AS count FROM private.mirror_capture")).rows[0].count;
        assert.ok(Number(before) > 0);

        await configureCapture(false);
        await mirrorPool.query("UPDATE public.config SET value='while-disabled' WHERE key=$1", [key]);
        assert.strictEqual((await mirrorPool.query("SELECT COUNT(*)::text AS count FROM private.mirror_capture")).rows[0].count, before);
        assert.strictEqual(await readState("captureDisabled", false), true);
        await configureCapture(false);
        assert.strictEqual((await mirrorPool.query("SELECT value FROM public.config WHERE key=$1", [key])).rows[0].value, "while-disabled");

        await configureCapture(true);
        const newEpoch = await readState("epoch", "");
        assert.notStrictEqual(newEpoch, oldEpoch);
        assert.strictEqual(await readState("published", ""), "0");
        assert.strictEqual(await readState("logFloor", ""), "0");
        assert.strictEqual(await readState("snapshot", null), null);
        assert.strictEqual((await mirrorPool.query("SELECT COUNT(*)::text AS count FROM private.mirror_capture")).rows[0].count, "0");
        assert.strictEqual((await mirrorPool.query("SELECT value FROM public.config WHERE key=$1", [key])).rows[0].value, "while-disabled");
        await mirrorPool.query("UPDATE public.config SET value='after-enable' WHERE key=$1", [key]);
        assert.strictEqual((await mirrorPool.query("SELECT COUNT(*)::text AS count FROM private.mirror_capture")).rows[0].count, "1");
        await configureCapture(true);
        assert.strictEqual(await readState("epoch", ""), newEpoch);
    });

    it("blocks synchronization routes while disabled and leaves health status available", async () => {
        config.mirror.enabled = false;
        try {
            for (const endpoint of ["/api/mirror/snapshot", "/api/mirror/changes", "/api/mirror/list"]) {
                const response = await client.get(endpoint, { validateStatus: () => true });
                assert.strictEqual(response.status, 503);
                assert.strictEqual(response.data.error, "Mirror service is disabled");
            }
            const upload = await client.post("/api/mirror/upload", { operations: [] }, { validateStatus: () => true });
            assert.strictEqual(upload.status, 503);
            const status = await client.get("/api/mirror/status");
            assert.strictEqual(status.status, 200);
            assert.strictEqual(status.data.enabled, false);
        } finally { config.mirror.enabled = initialEnabled; }
    });
});
