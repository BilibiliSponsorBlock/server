import assert from "assert";
import { config } from "../../src/config";
import { db } from "../../src/databases/databases";
import { validateServiceMode } from "../../src/utils/serviceMode";
import { client } from "../utils/httpClient";

describe("service modes", () => {
    const supportedModes = ["", "production", "mirror", "development", "test", "init-db-and-exit"] as const;

    it("accepts supported modes", () => {
        for (const mode of supportedModes) {
            assert.doesNotThrow(() => validateServiceMode(mode));
        }
    });

    it("rejects unknown and removed modes during startup configuration", () => {
        for (const mode of ["unknown", "community-mirror"]) {
            assert.throws(() => validateServiceMode(mode), /Unsupported service mode/);
        }
    });

    it("exposes mirror status but rejects unsigned registration and downloads", async () => {
        assert.strictEqual((await client.get("/api/mirror/status")).status, 200);
        assert.strictEqual((await client.post("/api/mirror/report", {})).status, 400);
        assert.strictEqual((await client.get("/api/mirror/snapshot")).status, 401);
    });

    it("reports primary capabilities without heartbeat or internal topology", async () => {
        const response = await client.get("/api/capabilities");

        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.data.role, "primary");
        assert.strictEqual(response.data.readOnly, config.readOnly);
        assert.strictEqual(response.data.writePolicy, config.readOnly ? "disabled" : "local");
        assert.strictEqual(response.data.dataSource, "authoritative");
        assert.strictEqual(response.data.heartbeat, undefined);
        assert.strictEqual(response.data.commit, undefined);
        assert.strictEqual(response.data.hostname, undefined);
    });

    it("reports disabled writes while retaining the primary role in read-only mode", async () => {
        const originalReadOnly = config.readOnly;
        config.readOnly = true;
        try {
            const response = await client.get("/api/capabilities");
            assert.strictEqual(response.status, 200);
            assert.strictEqual(response.data.role, "primary");
            assert.strictEqual(response.data.readOnly, true);
            assert.strictEqual(response.data.writePolicy, "disabled");
            assert.strictEqual(response.data.cidReplacement.reporting, false);
        } finally {
            config.readOnly = originalReadOnly;
        }
    });

    it("retains detailed status fields", async () => {
        const response = await client.get("/api/status");

        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.data.role, "primary");
        for (const field of ["hostname", "postgresStats", "postgresPrivateStats", "redisStats"]) {
            assert.ok(Object.prototype.hasOwnProperty.call(response.data, field));
        }

        const hostname = await client.get("/api/status/hostname");
        assert.strictEqual(hostname.status, 200);
    });

    it("rejects database run operations when read-only is enabled", async () => {
        const databaseConfig = (db as any).config as { readOnly: boolean };
        const originalReadOnly = databaseConfig.readOnly;
        databaseConfig.readOnly = true;

        try {
            await assert.rejects(
                db.prepare("run", "UPDATE config SET value = value WHERE key = ?", ["version"]),
                /Database writes are disabled in read-only mode/
            );
        } finally {
            databaseConfig.readOnly = originalReadOnly;
        }
    });
});
