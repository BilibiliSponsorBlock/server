import assert from "assert";
import { execFileSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import JSON5 from "json5";
import packageJson from "../../package.json";

function withConfigFiles(files: Record<string, string>, environment: Record<string, string>, script: string): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "sponsor-config-test-"));
    try {
        for (const [name, content] of Object.entries(files)) {
            const filename = path.join(directory, name);
            fs.mkdirSync(path.dirname(filename), { recursive: true });
            fs.writeFileSync(filename, content);
        }
        return execFileSync(process.execPath, ["-e", script], {
            cwd: directory,
            env: { PATH: process.env.PATH, ...environment },
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 10000,
        });
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

function loadConfigFiles(files: Record<string, string>, environment: Record<string, string> = {}) {
    const modulePath = path.resolve("dist/src/config.js");
    return JSON.parse(withConfigFiles(files, environment,
        `process.stdout.write(JSON.stringify(require(${JSON.stringify(modulePath)}).config))`));
}

function loadConfig(input: object, environment: Record<string, string> = {}) {
    return loadConfigFiles({ "config.json5": JSON.stringify(input) }, environment);
}

const commentedConfig = `{
    // JSON5 comments and unquoted keys are valid configuration.
    mode: 'test',
    port: 0x1f90,
    /* Keep URL punctuation intact. */
    bilibiliApiURL: 'https://example.test/video//path?query=/*value*/',
    otel: { enabled: false, },
}`;

describe("configuration file selection and JSON5 parsing", function () {
    this.timeout(15000);

    it("parses JSON5 syntax without altering strings", () => {
        const result = loadConfigFiles({ "config.json5": commentedConfig });
        assert.strictEqual(result.mode, "test");
        assert.strictEqual(result.port, 8080);
        assert.strictEqual(result.bilibiliApiURL, "https://example.test/video//path?query=/*value*/");
    });

    it("prefers config.json5 and supports config.json when the default is absent", () => {
        const legacy = '{"mode":"development","port":8090}';
        assert.strictEqual(loadConfigFiles({ "config.json5": commentedConfig, "config.json": legacy }).port, 8080);
        assert.strictEqual(loadConfigFiles({ "config.json": legacy }).port, 8090);
    });

    it("does not fall back when config.json5 is malformed or unreadable", () => {
        assert.throws(() => loadConfigFiles({ "config.json5": "{ invalid", "config.json": "{}" }), /SyntaxError/);
        assert.throws(() => loadConfigFiles({ "config.json5/directory-marker": "", "config.json": "{}" }), /EISDIR/);
    });

    for (const environment of [
        { npm_lifecycle_event: "test" },
        { npm_lifecycle_event: "test:mirror" },
        { npm_lifecycle_script: packageJson.scripts.test },
        { TEST_POSTGRES: "1" },
    ]) {
        it(`selects config/ci.json5 with ${Object.keys(environment)[0]}=${Object.values(environment)[0]}`, () => {
            const result = loadConfigFiles({
                "config/ci.json5": commentedConfig,
                "config/ci.json": '{"port":8090}',
                "config.json5": '{"port":8091}',
            }, environment);
            assert.strictEqual(result.port, 8080);
            assert.strictEqual(result.mode, "test");
        });
    }

    it("does not use legacy or runtime configuration when the CI config is absent or invalid", () => {
        const files = { "config/ci.json": "{}", "config.json5": "{}", "config.json": "{}" };
        assert.throws(() => loadConfigFiles(files, { TEST_POSTGRES: "1" }), /ENOENT.*ci\.json5/);
        assert.throws(() => loadConfigFiles({ ...files, "config/ci.json5": "{ invalid" }, { TEST_POSTGRES: "1" }), /SyntaxError/);
    });

    it("uses the same JSON5 selection and legacy fallback for telemetry", () => {
        const script = `require(${JSON.stringify(path.resolve("dist/src/otel-register.js"))})`;
        withConfigFiles({ "config.json5": commentedConfig, "config.json": "{ invalid" }, {}, script);
        withConfigFiles({ "config.json": '{"otel":{"enabled":false}}' }, {}, script);
        withConfigFiles({ "config/ci.json5": commentedConfig, "config.json5": "{ invalid" },
            { npm_lifecycle_event: "test" }, script);
        withConfigFiles({ "config/ci.json5": commentedConfig, "config.json5": "{ invalid" },
            { TEST_POSTGRES: "1" }, script);
        assert.throws(() => withConfigFiles({ "config.json5": "{ invalid", "config.json": "{}" }, {}, script), /SyntaxError/);
    });
});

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
        const input = JSON5.parse(fs.readFileSync("deploy/primary/config.json5.example", "utf8"));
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
