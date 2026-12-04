import assert from "assert";
import { client } from "../utils/httpClient";
import { config } from "../../src/config";
import { db } from "../../src/databases/databases";

describe("getReady", () => {
    it("returns ready when an unlimited PostgreSQL request limit is configured", async () => {
        const postgres = config.postgres;
        const originalEnabled = postgres.enabled;
        const originalLimit = postgres.maxActiveRequests;
        const database = db as any;
        const originalGetStats = database.getStats;

        postgres.enabled = true;
        postgres.maxActiveRequests = 0;
        database.getStats = () => ({ activeRequests: 0, avgReadTime: 1 });

        try {
            const response = await client.get("/api/ready");

            assert.strictEqual(response.status, 200);
        } finally {
            postgres.enabled = originalEnabled;
            postgres.maxActiveRequests = originalLimit;
            if (originalGetStats) database.getStats = originalGetStats;
            else delete database.getStats;
        }
    });

    it("returns 500 when PostgreSQL reaches its configured request limit", async () => {
        const postgres = config.postgres;
        const originalEnabled = postgres.enabled;
        const originalLimit = postgres.maxActiveRequests;
        const database = db as any;
        const originalGetStats = database.getStats;

        postgres.enabled = true;
        postgres.maxActiveRequests = 10;
        database.getStats = () => ({ activeRequests: 8, avgReadTime: 1 });

        try {
            const response = await client.get("/api/ready", { validateStatus: () => true });

            assert.strictEqual(response.status, 500);
        } finally {
            postgres.enabled = originalEnabled;
            postgres.maxActiveRequests = originalLimit;
            if (originalGetStats) database.getStats = originalGetStats;
            else delete database.getStats;
        }
    });

    it("returns a safe request ID without echoing an invalid incoming value", async () => {
        const response = await client.get("/api/ready", {
            headers: { "X-Request-ID": "invalid request id" },
        });

        assert.strictEqual(response.status, 200);
        assert.match(response.headers["x-request-id"], /^[A-Za-z0-9._-]{8,128}$/);
        assert.notStrictEqual(response.headers["x-request-id"], "invalid request id");
    });

    it("preserves a valid incoming request ID", async () => {
        const requestID = "deployment-check-123";
        const response = await client.get("/api/ready", {
            headers: { "X-Request-ID": requestID },
        });

        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.headers["x-request-id"], requestID);
    });
});
