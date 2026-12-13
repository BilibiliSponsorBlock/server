import assert from "assert";
import { Batch, BatchFull } from "../../src/service/statistics/batch";
import { groupReports, writeViewBatch } from "../../src/service/segment/segmentDailyStats";
import { encodePage, readPage } from "../../src/service/mirror/pages";
import { mirrorPool } from "../../src/service/mirror/database";
import { businessTables } from "../../src/service/mirror/tables";
import { addCacheKeys } from "../../src/service/mirror/invalidation";
import { applyChange } from "../../src/service/mirror/replication";
import sinon from "sinon";

describe("bounded view aggregation", () => {
    it("keeps arrivals on both sides of Shanghai midnight separate and preserves the latest timestamp", () => {
        const midnight = Date.parse("2026-11-01T16:00:00Z");
        const data = groupReports([0,-1,20,2].map(ms => ({ uuid: "a", receivedAt: midnight + ms })));
        assert.deepStrictEqual(data.get("a").get("2026-11-01"), { count: 1, latest: midnight - 1 });
        assert.deepStrictEqual(data.get("a").get("2026-11-02"), { count: 3, latest: midnight + 20 });
    });
    it("coalesces a hot key, counts mute views and omits missing or shadow-hidden IDs", async () => {
        const prepare = sinon.stub();
        prepare.onFirstCall().resolves([{ UUID: "a", userID: "u", category: "intro", service: "YouTube", actionType: "skip",
            startTime: 1, endTime: 1.125 }, { UUID: "m", actionType: "mute" }]);
        const ids = [...Array(1000).fill("a"), "m", "unknown"];
        await writeViewBatch({ prepare }, ids.map(uuid => ({ uuid, receivedAt: 1700000000000 })));
        assert.strictEqual(prepare.callCount, 2);
        assert.deepStrictEqual(prepare.firstCall.args[2], [["a","m","unknown"],[1000,1,1]]);
        assert.deepStrictEqual(prepare.lastCall.args[2].slice(2), [["a"],["u"],["intro"],["skip"],[1000],[125000],[1700000000000]]);
    });
    it("waits for commit, rejects overflow, isolates failed batches and drains on close", async () => {
        let release: () => void;
        const commit = new Promise<void>(resolve => { release = resolve; });
        const calls: number[][] = [];
        const queue = new Batch<number,number>(100,2,3, async batch => {
            calls.push(batch);
            await commit;
            if (batch.includes(3)) throw new Error("rollback");
            return batch;
        });
        const first = Promise.all([queue.push(1),queue.push(2)]);
        const failed = assert.rejects(queue.push(3), /rollback/);
        await assert.rejects(queue.push(4), BatchFull);
        assert.strictEqual(queue.stats.committed, 0);
        release();
        assert.deepStrictEqual(await first, [1,2]);
        await failed;
        const last = queue.push(5);
        await queue.drain(true);
        assert.strictEqual(await last, 5);
        assert.deepStrictEqual(calls, [[1,2],[3],[5]]);
        assert.strictEqual(queue.stats.pending,0);
        await assert.rejects(queue.push(6), BatchFull);
    });
});

describe("v3 mirror pages", () => {
    const row = (sequence: string, payload = "[]") => ({ sequence, transaction_id: sequence, digest: "a".repeat(64), payload });
    it("keeps daily data and derived tables off mirrors", () => {
        assert(!businessTables.some(name => /daily|dashboard|contributor|statistics/.test(name)));
    });
    it("orders by the qualified bigint and keeps all sequence digits", async () => {
        const ids = ["9","10","99","100","999","1000","9007199254740993"];
        const query = sinon.stub(mirrorPool,"query").resolves({ rows: ids.map(id => row(id)) } as any);
        try {
            const page = await readPage("8",ids.at(-1),0,16384);
            assert.deepStrictEqual(page.events.map(e => e.sequence), ids);
            assert.match(String(query.firstCall.args[0]), /ORDER BY l\.sequence$/);
        } finally { query.restore(); }
    });
    it("stays within the encoded byte budget and round trips oversized Unicode transactions", () => {
        const data = row("11", JSON.stringify(["🪴汉字\"".repeat(8000)]));
        assert.strictEqual(encodePage([row("10"),data],0,16384).events.length,1);
        let payload = "";
        while (payload.length < data.payload.length) {
            const page = encodePage([data], payload.length, 16384);
            assert(Buffer.byteLength(JSON.stringify(page)) <= 16384);
            payload += page.event.chunk;
            assert.strictEqual(page.event.complete, payload.length === data.payload.length);
        }
        assert.strictEqual(payload,data.payload);
    });
    it("applies a delta in one SQL statement without invalidating segment data", async () => {
        const query = sinon.stub().resolves({ rows: [{ ok: true, changed: ["u"] }] });
        const keys = new Set<string>();
        await applyChange({ query } as any, { table: "public.sponsorTimes", action: "VIEWS", old: null, row: null,
            views: [{ id: "15", delta: "123", uuid: "a" }] }, keys);
        sinon.assert.calledOnce(query);
        assert.match(query.firstCall.args[0], /mirror_view_fence/);
        assert.deepStrictEqual([...keys], ["reputation.v1.user.u"]);
        addCacheKeys(keys, "public.sponsorTimes", { videoID: "test", cid: "1", service: "YouTube", userID: "u" });
        assert([...keys].some(k => k.endsWith("videoID.test")));
    });
});
