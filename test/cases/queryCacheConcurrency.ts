import assert from "assert";
import sinon from "sinon";
import { config } from "../../src/config";
import { operationContext } from "../../src/databases/operationContext";
import redis, { TooManyActiveConnectionsError } from "../../src/service/redis/redis";
import { QueryCacher } from "../../src/utils/queryCacher";

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

describe("query cache concurrent loads", () => {
    const sandbox = sinon.createSandbox();
    beforeEach(() => {
        QueryCacher.invalidatePendingReads();
        sandbox.stub(config.redis, "enabled").value(true);
        sandbox.stub(redis, "getWithCache").resolves(null);
        sandbox.stub(redis, "setExWithCache").resolves("OK");
        sandbox.stub(redis, "setWithCache").resolves("OK");
        sandbox.stub(redis, "del").resolves(1);
    });
    afterEach(() => {
        sandbox.restore();
        QueryCacher.invalidatePendingReads();
    });

    it("coalesces 50 cold reads into one query and one serialization without sharing mutable rows", async () => {
        const data = [{ UUID: "cache-row", userID: "owner", nested: { votes: 1 } }];
        const load = deferred<typeof data>();
        const started = deferred<void>();
        const fetch = sandbox.stub().callsFake(() => { started.resolve(); return load.promise; });
        const serialize = sandbox.spy(JSON, "stringify");
        const callers = Array.from({ length: 50 }, () => QueryCacher.get<typeof data>(fetch, "coalesced-cold", 300));
        await started.promise;
        assert.strictEqual(fetch.callCount, 1);
        load.resolve(data);
        const results = await Promise.all(callers);
        assert.strictEqual((redis.getWithCache as sinon.SinonStub).callCount, 1);
        assert.strictEqual((redis.setExWithCache as sinon.SinonStub).callCount, 1);
        assert.strictEqual(serialize.getCalls().filter(call => call.args[0] === data).length, 1);
        results[0][0].nested.votes = 9;
        delete results[0][0].userID;
        assert.strictEqual(results[1][0].nested.votes, 1);
        assert.strictEqual(results[1][0].userID, "owner");
        assert.strictEqual(data[0].nested.votes, 1);
    });

    it("parses a concurrent cache hit once and reads Redis again after the load finishes", async () => {
        const payload = '[{"UUID":"warm","votes":1}]';
        (redis.getWithCache as sinon.SinonStub).resolves(payload);
        const parse = sandbox.spy(JSON, "parse");
        const fetch = sandbox.stub().rejects(new Error("should not query"));
        const results = await Promise.all(Array.from({ length: 20 }, () => QueryCacher.get<{ UUID: string; votes: number }[]>(fetch, "coalesced-warm")));
        assert.strictEqual(parse.getCalls().filter(call => call.args[0] === payload).length, 1);
        results[0][0].votes = 100;
        assert.strictEqual(results[1][0].votes, 1);
        (redis.getWithCache as sinon.SinonStub).resolves('[{"UUID":"warm","votes":2}]');
        assert.strictEqual((await QueryCacher.get<{ UUID: string; votes: number }[]>(fetch, "coalesced-warm"))[0].votes, 2);
        sinon.assert.notCalled(fetch);
    });

    it("copies nested arrays, special property names and dates without leaking mutations", async () => {
        const data = { rows: [{ values: [1, 2] }], date: new Date("2026-01-01T00:00:00Z"),
            ...JSON.parse('{"__proto__":{"flag":true}}') };
        const callers = await Promise.all([QueryCacher.get(async () => data, "nested-copy"), QueryCacher.get(async () => data, "nested-copy")]);
        callers[0].rows[0].values.push(3);
        callers[0].date.setFullYear(2030);
        callers[0]["__proto__"].flag = false;
        assert.deepStrictEqual(callers[1].rows[0].values, [1, 2]);
        assert.strictEqual(callers[1].date.getUTCFullYear(), 2026);
        assert.strictEqual(callers[1]["__proto__"].flag, true);
        assert.strictEqual(Object.getPrototypeOf(callers[1]), Object.prototype);
    });

    it("releases a failed load so the next caller can retry", async () => {
        const failure = new Error("database unavailable");
        const fetch = sandbox.stub().rejects(failure);
        const callers = Array.from({ length: 10 }, () => QueryCacher.get(fetch, "failed-load"));
        await Promise.all(callers.map(caller => assert.rejects(caller, error => error === failure)));
        assert.strictEqual(fetch.callCount, 1);
        fetch.resolves({ recovered: true });
        assert.deepStrictEqual(await QueryCacher.get(fetch, "failed-load"), { recovered: true });
        assert.strictEqual(fetch.callCount, 2);
    });

    it("falls back on bad cached JSON but preserves overload rejection", async () => {
        const fetch = sandbox.stub().resolves({ value: "database" });
        (redis.getWithCache as sinon.SinonStub).resolves("broken JSON");
        assert.deepStrictEqual(await QueryCacher.get(fetch, "bad-json"), { value: "database" });
        (redis.getWithCache as sinon.SinonStub).rejects(new TooManyActiveConnectionsError("overloaded"));
        await assert.rejects(QueryCacher.get(fetch, "overloaded"), TooManyActiveConnectionsError);
        assert.strictEqual(fetch.callCount, 1);
    });

    for (const invalidate of ["key", "replication"] as const) {
        it(`detaches stale reads and suppresses stale cache fills after ${invalidate} invalidation`, async () => {
            const old = deferred<{ version: number }>();
            const started = deferred<void>();
            const fetch = sandbox.stub();
            fetch.onFirstCall().callsFake(() => { started.resolve(); return old.promise; });
            fetch.onSecondCall().resolves({ version: 2 });
            const key = `invalidate-${invalidate}`;
            const first = QueryCacher.get(fetch, key);
            await started.promise;
            if (invalidate === "key") QueryCacher.clearKey(key);
            else QueryCacher.invalidatePendingReads();
            assert.deepStrictEqual(await QueryCacher.get(fetch, key), { version: 2 });
            old.resolve({ version: 1 });
            assert.deepStrictEqual(await first, { version: 1 });
            assert.strictEqual(fetch.callCount, 2);
            const write = redis.setExWithCache as sinon.SinonStub;
            assert.strictEqual(write.callCount, 1);
            assert.strictEqual(write.firstCall.args[2], '{"version":2}');
        });
    }

    it("shares traced and untraced loads with the same cache policy", async () => {
        const fetch = sandbox.stub().resolves({ value: 1 });
        const [data, trace] = await Promise.all([
            QueryCacher.get(fetch, "traced"), QueryCacher.getTraced(fetch, "traced"),
        ]);
        assert.deepStrictEqual(data, trace.data);
        assert.strictEqual(fetch.callCount, 1);
        assert.ok(trace.dbStartTime >= trace.startTime);
        assert.ok(trace.endTime >= trace.dbStartTime);
    });

    it("keeps different TTL policies separate and honors permanent caching", async () => {
        const fetch = sandbox.stub().resolves({ value: 1 });
        await Promise.all([QueryCacher.get(fetch, "ttl-policy", 10), QueryCacher.get(fetch, "ttl-policy", -1)]);
        assert.strictEqual(fetch.callCount, 2);
        sinon.assert.calledOnce(redis.setWithCache as sinon.SinonStub);
    });

    it("bypasses shared reads inside mirror operation transactions", async () => {
        const fetch = sandbox.stub().resolves({ value: 1 });
        await operationContext.run({ client: null, receivedAt: Date.now(), active: true, afterCommit: [] }, async () => {
            await Promise.all([QueryCacher.get(fetch, "transaction"), QueryCacher.get(fetch, "transaction")]);
        });
        assert.strictEqual(fetch.callCount, 2);
        sinon.assert.notCalled(redis.getWithCache as sinon.SinonStub);
        sinon.assert.notCalled(redis.setExWithCache as sinon.SinonStub);
    });

    it("does not serialize a result when Redis is disabled", async () => {
        (config.redis as { enabled: boolean }).enabled = false;
        const data = { toJSON() { throw new Error("unused serialization"); } };
        assert.strictEqual(await QueryCacher.get(async () => data, "disabled-cache"), data);
        sinon.assert.notCalled(redis.setExWithCache as sinon.SinonStub);
    });

    it("returns data without waiting for a stalled cache write and handles its failure", async () => {
        const write = deferred<string>();
        (redis.setExWithCache as sinon.SinonStub).returns(write.promise);
        const data = await QueryCacher.get(async () => ({ value: 1 }), "slow-fill");
        assert.deepStrictEqual(data, { value: 1 });
        write.reject(new Error("cache write failed"));
        await new Promise<void>(resolve => setImmediate(resolve));
    });
});
