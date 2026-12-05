import assert from "assert";
import sinon from "sinon";
import { config } from "../../src/config";
import { db } from "../../src/databases/databases";
import { Postgres } from "../../src/databases/Postgres";
import { client } from "../utils/httpClient";

const baseUrl = "https://github.com/BilibiliSponsorBlock/plugin/releases/tag/";
const key = "synthetic-update-publish-test-key-0123456789";
const options = { headers: { Authorization: `Bearer ${key}` }, validateStatus: () => true };
const release = (version = "0.19.0", tag = version) => ({ channel: "stable", version, releaseUrl: baseUrl + tag });
const publish = (version = "0.19.0", tag = version) => client.post("/api/update", release(version, tag), options);

describe("extension update API", () => {
    // The runner owns shared video/limiter stubs; restore only this suite's stubs.
    const sandbox = sinon.createSandbox();
    const originalKey = process.env.UPDATE_PUBLISH_KEY;
    const originalMode = config.mode;
    const originalReadOnly = config.readOnly;

    beforeEach(async () => {
        process.env.UPDATE_PUBLISH_KEY = key;
        config.mode = "test";
        config.readOnly = false;
        await db.prepare("run", `DELETE FROM public."extensionUpdates"`);
    });
    afterEach(() => {
        config.mode = originalMode;
        config.readOnly = originalReadOnly;
        if (originalKey === undefined) delete process.env.UPDATE_PUBLISH_KEY;
        else process.env.UPDATE_PUBLISH_KEY = originalKey;
        sandbox.restore();
    });
    after(async () => { await db.prepare("run", `DELETE FROM public."extensionUpdates"`); });

    it("returns uncached 404 before publication and rejects unknown channels", async () => {
        const response = await client.get("/api/update?channel=stable");
        assert.strictEqual(response.status, 404);
        assert.strictEqual(response.headers["cache-control"], "no-store");
        for (const query of ["channel=beta", "channel=", "channel=stable&channel=stable", "channel[x]=stable"]) {
            assert.strictEqual((await client.get(`/api/update?${query}`)).status, 400);
        }
    });

    it("disables publishing when the dedicated key is absent or too short", async () => {
        for (const value of [undefined, "", "short", "x".repeat(31), `${key} `, `${key}\n`]) {
            if (value === undefined) delete process.env.UPDATE_PUBLISH_KEY;
            else process.env.UPDATE_PUBLISH_KEY = value;
            const response = await publish();
            assert.strictEqual(response.status, 503);
            assert.strictEqual(response.headers["cache-control"], "no-store");
        }
        assert.strictEqual((await client.get("/api/update")).status, 404);
    });

    it("requires the dedicated Bearer key, including for retries", async () => {
        for (const authorization of [undefined, "Bearer wrong", `Basic ${key}`, `Bearer ${config.adminUserID}`, `Bearer ${key}extra`]) {
            const response = await client.post("/api/update", release(), {
                headers: { Authorization: authorization }, validateStatus: () => true,
            });
            assert.strictEqual(response.status, 401);
            assert.strictEqual(response.headers["cache-control"], "no-store");
        }
        assert.strictEqual((await publish()).status, 200);
        assert.strictEqual((await client.post("/api/update", release())).status, 401);
    });

    it("publishes a server timestamp, returns exact public fields and reads persisted data", async () => {
        const startedAt = Date.now();
        const response = await client.post("/api/update", { ...release(), publishedAt: "client-controlled" }, options);
        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(Object.keys(response.data).sort(), ["channel", "publishedAt", "releaseUrl", "version"]);
        assert.ok(Date.parse(response.data.publishedAt) >= startedAt);
        assert.strictEqual(new Date(response.data.publishedAt).toISOString(), response.data.publishedAt);
        const stored = await db.prepare("get", `SELECT * FROM public."extensionUpdates" WHERE channel = 'stable'`);
        assert.deepStrictEqual(stored, response.data);
        const fetched = await client.get("/api/update?channel=stable");
        assert.strictEqual(fetched.status, 200);
        assert.deepStrictEqual(fetched.data, stored);
        assert.strictEqual(fetched.headers["cache-control"], "no-store");
        assert.strictEqual(fetched.headers.etag, undefined);

        // A separate read-only pool can read persisted updates but cannot write them.
        const reader = new Postgres({
            dbSchemaFileName: config.dbSchema, dbSchemaFolder: config.schemaFolder,
            fileNamePrefix: "sponsorTimes", schema: "public", readOnly: true, createDbIfNotExists: false,
            postgres: { ...config.postgres, database: config.postgres.db }, postgresReadOnly: config.postgresReadOnly,
        });
        try {
            await reader.init();
            assert.deepStrictEqual(await reader.prepare("get", `SELECT * FROM public."extensionUpdates"`), stored);
            await assert.rejects(reader.transaction(async c => { await c.query(`DELETE FROM public."extensionUpdates"`); }), /read-only/);
        } finally { await reader.close(); }
    });

    it("always returns update JSON for conditional requests", async () => {
        await publish();
        for (const path of ["/api/update", "/API/UPDATE/"]) {
            const response = await client.get(path, { headers: { "If-None-Match": "*", "If-Modified-Since": new Date().toUTCString() } });
            assert.strictEqual(response.status, 200);
            assert.strictEqual(response.data.version, "0.19.0");
            assert.strictEqual(response.headers["cache-control"], "no-store");
        }
    });

    it("rejects invalid versions and untrusted or mismatched release URLs", async () => {
        const versions = [null, 19, {}, "", "v0.19.0", "0.19.0-beta.1", "0.19.0+build", "01.19.0", "0.019.0", "0.19.00", "1.2.3.4.5", "65536", "-1", "1.2 ", "1.2\n", "1.2\r", "1e2", "1..2"];
        for (const version of versions) {
            assert.strictEqual((await client.post("/api/update", { ...release(), version }, options)).status, 400, JSON.stringify(version));
        }
        const urls = [
            undefined, 5, {}, "javascript:alert(1)", `${baseUrl}0.19.1`, `${baseUrl}0.19.0?x=y`, `${baseUrl}0.19.0#x`,
            `${baseUrl}0.19.0\n`, ` ${baseUrl}0.19.0`, `${baseUrl}0.19.0\r`,
            `${baseUrl}0.19.0/`, `${baseUrl}%30.19.0`, `${baseUrl.replace("https:", "http:")}0.19.0`,
            `${baseUrl.replace("github.com", "github.com.evil.test")}0.19.0`,
            `${baseUrl.replace("github.com", "user@github.com")}0.19.0`,
            `${baseUrl.replace("github.com", "github.com:443")}0.19.0`,
            `${baseUrl.replace("/plugin/", "/another/")}0.19.0`, `${baseUrl}../0.19.0`,
        ];
        for (const releaseUrl of urls) {
            assert.strictEqual((await client.post("/api/update", { ...release(), releaseUrl }, options)).status, 400, JSON.stringify(releaseUrl));
        }
        for (const body of [{}, [], { ...release(), channel: "beta" }, { ...release(), channel: ["stable"] }]) {
            assert.strictEqual((await client.post("/api/update", body, options)).status, 400);
        }
        const malformed = await client.post("/api/update", "{", { ...options, headers: { ...options.headers, "Content-Type": "application/json" } });
        assert.strictEqual(malformed.status, 400);
        assert.strictEqual(malformed.headers["cache-control"], "no-store");
        assert.strictEqual((await client.get("/api/update")).status, 404);
    });

    it("accepts one to four numeric components, numeric ordering, and v tags", async () => {
        for (const version of ["0", "0.9", "0.19.0", "0.19.0.1", "65535.65535.65535.65535"]) {
            const response = await publish(version, `v${version}`);
            assert.strictEqual(response.status, 200);
            assert.strictEqual(response.data.version, version);
        }
    });

    it("rejects downgrades, makes retries idempotent, and rejects conflicting equal versions", async () => {
        const first = await publish();
        assert.deepStrictEqual((await publish()).data, first.data);
        for (const [version, tag] of [["0.18.9", "0.18.9"], ["0.9.9", "0.9.9"], ["0.19.0", "v0.19.0"], ["0.19", "0.19"], ["0.19.0.0", "0.19.0.0"]]) {
            assert.strictEqual((await publish(version, tag)).status, 409);
        }
        assert.deepStrictEqual((await client.get("/api/update")).data, first.data);
        assert.strictEqual((await publish("0.19.0.1")).status, 200);
    });

    it("serializes concurrent first publications and upgrades across connections", async () => {
        const responses = await Promise.all(["0.19.1", "0.19.3", "0.19.0", "0.19.2", "0.19.3"].map(version => publish(version)));
        assert.ok(responses.every(response => [200, 409].includes(response.status)));
        assert.strictEqual((await client.get("/api/update")).data.version, "0.19.3");
        const retries = await Promise.all(Array.from({ length: 8 }, () => publish("0.19.3")));
        assert.ok(retries.every(response => response.status === 200));
        assert.ok(retries.every(response => response.data.publishedAt === retries[0].data.publishedAt));
        const conflicts = await Promise.all([publish("0.20.0"), publish("0.20.0", "v0.20.0")]);
        assert.deepStrictEqual(conflicts.map(response => response.status).sort(), [200, 409]);
    });

    it("allows reads and blocks publishing when read-only is enabled", async () => {
        await publish();
        config.readOnly = true;
        const response = await publish("0.20.0");
        assert.strictEqual(response.status, 405);
        assert.strictEqual(response.headers["cache-control"], "no-store");
        assert.strictEqual(response.headers.allow, "GET, HEAD, OPTIONS");
        assert.strictEqual((await client.get("/api/update")).data.version, "0.19.0");
    });

    it("returns uncached 503 when persistence is unavailable", async () => {
        sandbox.stub(db, "transaction").rejects(new Error("synthetic outage"));
        const response = await publish();
        assert.strictEqual(response.status, 503);
        assert.strictEqual(response.headers["cache-control"], "no-store");
        sandbox.stub(db, "prepare").rejects(new Error("synthetic outage"));
        const fetched = await client.get("/api/update", { validateStatus: () => true });
        assert.strictEqual(fetched.status, 503);
        assert.strictEqual(fetched.headers["cache-control"], "no-store");
    });
});
