import assert from "assert";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

function loadConfig(input: object, environment: Record<string, string> = {}) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sponsor-config-test-"));
    try {
        fs.writeFileSync(path.join(directory, "config.json"), JSON.stringify(input));
        const modulePath = path.resolve("dist/src/config.js");
        return JSON.parse(execFileSync(process.execPath, ["-e", `process.stdout.write(JSON.stringify(require(${JSON.stringify(modulePath)}).config))`], {
            cwd: directory,
            env: { PATH: process.env.PATH, ...environment },
            encoding: "utf8",
        }));
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

describe("nested configuration defaults", () => {
    it("allows disabling primary replication independently of business writes", () => {
        const result = loadConfig({ mode: "production", readOnly: false }, {
            mirror_enabled: "false", mirror_backupOnStartup: "false",
        });
        assert.strictEqual(result.mirror.enabled, false);
        assert.strictEqual(result.mirror.backupOnStartup, false);
        assert.strictEqual(result.readOnly, false);
        const defaults = loadConfig({ mode: "production" });
        assert.strictEqual(defaults.mirror.enabled, true);
        assert.strictEqual(defaults.mirror.backupOnStartup, true);
        assert.throws(() => loadConfig({ mode: "mirror", mirror: { enabled: false } }), /mirror.enabled=true/);
        assert.throws(() => loadConfig({ mirror: { enabled: "no" } }), /mirror.enabled must be a boolean/);
    });

    it("supports mirror environment configuration and fail-closed auth defaults", () => {
        const result = loadConfig({ mode: "mirror" }, {
            mirror_primaryURL: "https://primary.example.com", mirror_publicURL: "https://mirror.example.com",
            mirror_token: "test-token", mirror_name: "Test mirror",
        });
        assert.strictEqual(result.mode, "mirror");
        assert.strictEqual(result.mirror.requireAuth, true);
        assert.strictEqual(result.mirror.token, "test-token");
        assert.strictEqual(result.mirror.intervalMs, 300000);

        const anonymous = loadConfig({ mode: "mirror" }, {
            mirror_primaryURL: "https://primary.example.com", mirror_publicURL: "https://mirror.example.com",
            mirror_requireAuth: "false",
        });
        assert.strictEqual(anonymous.mirror.requireAuth, false);
    });
    it("preserves an API relay configured in JSON when Compose overrides are empty", () => {
        const result = loadConfig({ mode: "production", bilibiliApiURL: "http://relay.example.test:18080", bilibiliFallbackApiURL: "" },
            { bilibiliApiURL: "", bilibiliFallbackApiURL: "" });
        assert.strictEqual(result.bilibiliApiURL, "http://relay.example.test:18080");
        assert.strictEqual(result.bilibiliFallbackApiURL, "");
    });
    it("uses explicit API environment overrides in supported runtime modes", () => {
        for (const mode of ["production", "development", "test"]) {
            const result = loadConfig({ mode, bilibiliApiURL: "https://api.bilibili.com" },
                { bilibiliApiURL: "http://relay.example.test:18080" });
            assert.strictEqual(result.bilibiliApiURL, "http://relay.example.test:18080");
            assert.strictEqual(result.bilibiliFallbackApiURL, "");
        }
    });
    it("loads usable Redis defaults from the primary deployment example", () => {
        const input = JSON.parse(fs.readFileSync("deploy/primary/config.json.example", "utf8"));
        const result = loadConfig(input);
        assert.strictEqual(result.redis.expiryTime, 86400);
        assert.strictEqual(result.redis.maxConnections, 15000);
        assert.strictEqual(result.redis.clientCacheSize, 32 * 1024 * 1024);
        assert.strictEqual(result.redis.socket.host, input.redis.socket.host);
        assert.strictEqual(result.postgres.host, input.postgres.host);
        assert.strictEqual(result.mirror.enabled, false);
        assert.strictEqual(result.mirror.backupOnStartup, false);
    });
    it("preserves explicit values, arrays and disabled optional configuration", () => {
        const result = loadConfig({ mode: "test", redis: { enabled: false, expiryTime: 10, clientCacheSize: 0 }, categoryList: ["sponsor"], crons: null });
        assert.strictEqual(result.redis.expiryTime, 10);
        assert.strictEqual(result.redis.clientCacheSize, 0);
        assert.strictEqual(result.redis.enabled, false);
        assert.deepStrictEqual(result.categoryList, ["sponsor"]);
        assert.strictEqual(result.crons, null);
    });
    it("loads category overrides before generating compatibility lists", () => {
        const result = loadConfig({
            categoryList: ["sponsor"],
            categorySupport: { sponsor: ["skip"] },
            categories: {
                sponsor: { actions: ["mute"] },
                jumpscare: { enabled: true },
                custom_warning: { enabled: true, actions: ["mute"] },
            },
        });
        assert.deepStrictEqual(result.categoryList, ["sponsor", "jumpscare", "custom_warning"]);
        assert.deepStrictEqual(result.categorySupport.sponsor, ["mute"]);
        assert.deepStrictEqual(result.categorySupport.custom_warning, ["mute"]);
        assert.strictEqual(result.categories.intro.enabled, false);
        assert.strictEqual(result.categories.custom_warning.sponsorBlock, false);
    });
    it("applies category environment overrides before resolving the registry", () => {
        const result = loadConfig({ categories: { jumpscare: { enabled: true } } }, { categories_jumpscare_enabled: "false" });
        assert.strictEqual(result.categories.jumpscare.enabled, false);
        assert.ok(!result.categoryList.includes("jumpscare"));
    });
    it("still enables legacy connections whose enabled flag was omitted", () => {
        const result = loadConfig({ mode: "test", redis: { host: "localhost", port: 1234 }, postgres: { user: "legacy" } });
        assert.strictEqual(result.redis.enabled, true);
        assert.deepStrictEqual(result.redis.socket, { host: "localhost", port: 1234 });
        assert.strictEqual(result.postgres.enabled, true);
    });
});
