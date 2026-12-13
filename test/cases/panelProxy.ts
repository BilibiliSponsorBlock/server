import assert from "assert";
import axios from "axios";
import sinon from "sinon";
import { config } from "../../src/config";
import { proxyPanel } from "../../src/service/statistics/proxy";
import redis from "../../src/service/redis/redis";

function response() {
    const headers: Record<string, string> = {};
    return { headers, code: 200, body: undefined as unknown,
        set(name: string, value: string) { headers[name] = value; return this; },
        status(code: number) { this.code = code; return this; },
        send(value: unknown) { this.body = value; return this; } };
}

describe("mirror public statistics cache", () => {
    const sandbox = sinon.createSandbox();
    const now = Date.parse("2026-12-13T10:04:40Z");
    beforeEach(() => {
        sandbox.stub(config.mirror, "primaryURL").value("https://primary.example.test");
        sandbox.stub(Date,"now").returns(now);
        sandbox.stub(redis,"get").resolves(null);
    });
    afterEach(() => sandbox.restore());
    it("coalesces concurrent requests and respects the original cache deadline", async () => {
        const data = { apiVersion: 1, generatedAt: new Date(now).toISOString(), history: [] as object[] };
        const fetch = sandbox.stub(axios,"get").resolves({ data, headers: { "cache-control": "public, s-maxage=300" } });
        const store = sandbox.stub(redis,"setEx").resolves("OK");
        const replies = Array.from({ length: 10 }, response);
        await Promise.all(replies.map(r => proxyPanel(r as any,"overview")));
        sinon.assert.calledOnce(fetch);
        sinon.assert.calledOnce(store);
        assert.strictEqual(fetch.firstCall.args[0],"https://primary.example.test/api/overview");
        assert.strictEqual(store.firstCall.args[1],20);
        assert(replies.every(r => r.body === data));
    });
    it("never creates zero-valued history when the origin fails", async () => {
        sandbox.stub(axios,"get").rejects(new Error("offline"));
        const res = response();
        await proxyPanel(res as any,"communityStats");
        assert.strictEqual(res.code,503);
        assert.strictEqual(res.headers["Cache-Control"],"no-store");
    });
    it("does not cache a no-store response or renew it past midnight", async () => {
        sandbox.stub(axios,"get").resolves({ data: { apiVersion: 1, today: "2026-12-13" }, headers: { "cache-control": "no-store" } });
        const store = sandbox.stub(redis,"setEx");
        const res = response();
        await proxyPanel(res as any,"contributionStats", { publicUserID: "a".repeat(64), year: "2026", fields: "calendar" });
        sinon.assert.notCalled(store);
        assert.strictEqual(res.headers["Cache-Control"],"no-store");
    });
});
