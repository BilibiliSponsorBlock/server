import assert from "assert";
import sinon from "sinon";
import { DatabaseConfig, Postgres } from "../../src/databases/Postgres";
import { OperationContext, operationContext } from "../../src/databases/operationContext";
import { Logger } from "../../src/utils/logger";

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: Error) => void;
    const promise = new Promise<T>((finish, fail) => { resolve = finish; reject = fail; });
    return { promise, resolve, reject };
}

describe("PostgreSQL read concurrency without a database", () => {
    let sandbox: sinon.SinonSandbox;
    let clock: sinon.SinonFakeTimers;
    let config: DatabaseConfig;
    let primary: { query: sinon.SinonStub; totalCount: number; idleCount: number; waitingCount: number };
    let replica: typeof primary;
    let db: Postgres;
    const rows = [{ value: "result" }];

    beforeEach(() => {
        sandbox = sinon.createSandbox();
        clock = sandbox.useFakeTimers({ now: 1000000, toFake: ["Date", "setTimeout", "clearTimeout"] });
        sandbox.stub(Logger, "error");
        sandbox.stub(Logger, "debug");
        sandbox.stub(Math, "random").returns(1);
        config = {
            dbSchemaFileName: "", dbSchemaFolder: "", fileNamePrefix: "", schema: "public",
            readOnly: false, createDbIfNotExists: false,
            postgres: {
                enabled: true, db: "unused", maxTries: 3, timeout: 60000,
                maxActiveRequests: 0, highLoadThreshold: 10, redisTimeoutThreshold: 1000,
            },
            postgresReadOnly: {
                enabled: false, db: "unused", weight: 1, readTimeout: 250,
                maxTries: 3, fallbackOnFail: true, stopRetryThreshold: 800,
            },
        };
        primary = { query: sandbox.stub(), totalCount: 0, idleCount: 0, waitingCount: 0 };
        replica = { query: sandbox.stub(), totalCount: 0, idleCount: 0, waitingCount: 0 };
        db = new Postgres(config);
        // Supply fake pools directly: these tests never initialize a database connection.
        Object.assign(db, { pool: primary });
    });

    afterEach(() => sandbox.restore());

    function enableReplica() {
        config.postgresReadOnly.enabled = true;
        Object.assign(db, { poolRead: replica });
    }

    it("issues one primary query when a replica-enabled read takes 400ms without a replica", async () => {
        const query = deferred<{ rows: typeof rows }>();
        primary.query.returns(query.promise);
        const read = db.prepare("all", "SELECT ? AS value", [1], { useReplica: true });
        await clock.tickAsync(400);
        assert.strictEqual(primary.query.callCount, 1);
        assert.strictEqual(db.getStats().activeRequests, 1);
        query.resolve({ rows });
        assert.strictEqual(await read, rows);
        assert.strictEqual(db.getStats().activeRequests, 0);
        assert.strictEqual(clock.countTimers(), 0);
        assert.deepStrictEqual(primary.query.firstCall.args, [{ text: "SELECT $1 AS value", values: [1] }]);
    });

    for (const useReplica of [false, true]) {
        it(`clears the timer after a fast read (replica=${useReplica})`, async () => {
            if (useReplica) enableReplica();
            const pool = useReplica ? replica : primary;
            pool.query.resolves({ rows });
            assert.strictEqual(await db.prepare("get", "SELECT 1", [], { useReplica }), rows[0]);
            assert.strictEqual(db.getStats().activeRequests, 0);
            assert.strictEqual(clock.countTimers(), 0);
            await clock.tickAsync(60000);
            assert.strictEqual(pool.query.callCount, 1);
        });
    }

    for (const losingOutcome of ["resolve", "reject"] as const) {
        it(`falls back once from a slow replica and counts it until it ${losingOutcome}s`, async () => {
            enableReplica();
            const slow = deferred<{ rows: typeof rows }>();
            const fallback = deferred<{ rows: typeof rows }>();
            replica.query.returns(slow.promise);
            primary.query.returns(fallback.promise);
            const unhandled: unknown[] = [];
            const listener = (reason: unknown) => { unhandled.push(reason); };
            process.on("unhandledRejection", listener);
            try {
                const read = db.prepare("all", "SELECT 1", [], { useReplica: true });
                await clock.tickAsync(249);
                assert.strictEqual(primary.query.callCount, 0);
                await clock.tickAsync(1);
                assert.strictEqual(primary.query.callCount, 1);
                assert.strictEqual(replica.query.callCount, 1);
                assert.strictEqual(db.getStats().activeRequests, 2);
                await clock.tickAsync(1000);
                assert.strictEqual(primary.query.callCount, 1);
                assert.strictEqual(replica.query.callCount, 1);
                fallback.resolve({ rows });
                assert.strictEqual(await read, rows);
                assert.strictEqual(db.getStats().activeRequests, 1);
                assert.strictEqual(clock.countTimers(), 0);
                if (losingOutcome === "resolve") slow.resolve({ rows: [] });
                else slow.reject(new Error("late replica rejection"));
                await clock.tickAsync(0);
                await new Promise<void>((resolve) => setImmediate(resolve));
                assert.strictEqual(db.getStats().activeRequests, 0);
                assert.deepStrictEqual(unhandled, []);
            } finally {
                process.removeListener("unhandledRejection", listener);
            }
        });
    }

    it("can return the original replica result while the primary fallback stays counted", async () => {
        enableReplica();
        const slow = deferred<{ rows: typeof rows }>();
        const fallback = deferred<{ rows: typeof rows }>();
        replica.query.returns(slow.promise);
        primary.query.returns(fallback.promise);
        const read = db.prepare("all", "SELECT 1", [], { useReplica: true });
        await clock.tickAsync(250);
        slow.resolve({ rows });
        assert.strictEqual(await read, rows);
        assert.strictEqual(db.getStats().activeRequests, 1);
        assert.strictEqual(clock.countTimers(), 0);
        fallback.resolve({ rows: [] });
        await clock.tickAsync(0);
        assert.strictEqual(db.getStats().activeRequests, 0);
    });

    it("falls back from a slow primary to an available replica within a two-attempt limit", async () => {
        enableReplica();
        (Math.random as sinon.SinonStub).returns(0);
        config.postgres.maxTries = 2;
        config.postgresReadOnly.maxTries = 2;
        const slow = deferred<{ rows: typeof rows }>();
        primary.query.returns(slow.promise);
        replica.query.resolves({ rows });
        const read = db.prepare("all", "SELECT 1", [], { useReplica: true });
        await clock.tickAsync(250);
        assert.strictEqual(await read, rows);
        assert.strictEqual(primary.query.callCount, 1);
        assert.strictEqual(replica.query.callCount, 1);
        assert.strictEqual(db.getStats().activeRequests, 1);
        slow.resolve({ rows: [] });
        await clock.tickAsync(0);
        assert.strictEqual(db.getStats().activeRequests, 0);
        assert.strictEqual(clock.countTimers(), 0);
    });

    for (const blockedBy of ["retry limit", "replica cooldown", "retry load threshold"]) {
        it(`waits for the primary when fallback is blocked by ${blockedBy}`, async () => {
            enableReplica();
            (Math.random as sinon.SinonStub).returns(0);
            if (blockedBy === "retry limit") config.postgres.maxTries = 1;
            if (blockedBy === "replica cooldown") Object.assign(db, { lastPoolReadFail: Date.now() });
            if (blockedBy === "retry load threshold") config.postgresReadOnly.stopRetryThreshold = 1;
            const pending = deferred<{ rows: typeof rows }>();
            primary.query.returns(pending.promise);
            const read = db.prepare("all", "SELECT 1", [], { useReplica: true });
            await clock.tickAsync(400);
            assert.strictEqual(primary.query.callCount, 1);
            assert.strictEqual(replica.query.callCount, 0);
            pending.resolve({ rows });
            assert.strictEqual(await read, rows);
            assert.strictEqual(clock.countTimers(), 0);
        });
    }

    for (const type of ["all", "run"] as const) {
        it(`does not replay a pending ${type} query after its timeout`, async () => {
            const pending = deferred<{ rows: typeof rows }>();
            primary.query.returns(pending.promise);
            const failed = assert.rejects(db.prepare(type, "SELECT 1", [], { useReplica: true }), /failed after 1 tries/);
            await clock.tickAsync(60000);
            await failed;
            assert.strictEqual(primary.query.callCount, 1);
            assert.strictEqual(db.getStats().activeRequests, 1);
            assert.strictEqual(clock.countTimers(), 0);
            pending.reject(new Error("late primary failure"));
            await clock.tickAsync(0);
            assert.strictEqual(db.getStats().activeRequests, 0);
        });
    }

    for (const synchronous of [false, true]) {
        it(`limits ${synchronous ? "synchronous throws" : "rejected reads"} to maxTries`, async () => {
            if (synchronous) primary.query.throws(new Error("query failed"));
            else primary.query.rejects(new Error("query failed"));
            await assert.rejects(db.prepare("all", "SELECT 1", [], { useReplica: true }), /failed after 3 tries/);
            assert.strictEqual(primary.query.callCount, 3);
            assert.strictEqual(db.getStats().activeRequests, 0);
            assert.strictEqual(clock.countTimers(), 0);
            primary.query.resolves({ rows });
            assert.strictEqual(await db.prepare("all", "SELECT 1"), rows);
            assert.strictEqual(db.getStats().activeRequests, 0);
        });
    }

    it("retries a failed replica on the primary", async () => {
        enableReplica();
        replica.query.rejects(new Error("replica failed"));
        primary.query.resolves({ rows });
        assert.strictEqual(await db.prepare("all", "SELECT 1", [], { useReplica: true }), rows);
        assert.strictEqual(replica.query.callCount, 1);
        assert.strictEqual(primary.query.callCount, 1);
        assert.strictEqual(db.getStats().activeRequests, 0);
        assert.strictEqual(clock.countTimers(), 0);
    });

    it("waits on the existing replica after a primary fallback fails", async () => {
        enableReplica();
        config.postgresReadOnly.fallbackOnFail = false;
        const pending = deferred<{ rows: typeof rows }>();
        replica.query.returns(pending.promise);
        primary.query.rejects(new Error("primary failed"));
        const read = db.prepare("all", "SELECT 1", [], { useReplica: true });
        await clock.tickAsync(250);
        assert.strictEqual(replica.query.callCount, 1);
        assert.strictEqual(primary.query.callCount, 1);
        assert.strictEqual(db.getStats().activeRequests, 1);
        pending.resolve({ rows });
        assert.strictEqual(await read, rows);
        assert.strictEqual(db.getStats().activeRequests, 0);
        assert.strictEqual(clock.countTimers(), 0);
    });

    it("times out two stalled pools without replaying either and counts both until settlement", async () => {
        enableReplica();
        const first = deferred<{ rows: typeof rows }>();
        const second = deferred<{ rows: typeof rows }>();
        replica.query.returns(first.promise);
        primary.query.returns(second.promise);
        const failed = assert.rejects(db.prepare("all", "SELECT 1", [], { useReplica: true }), /failed after 2 tries/);
        await clock.tickAsync(60250);
        await failed;
        assert.strictEqual(replica.query.callCount, 1);
        assert.strictEqual(primary.query.callCount, 1);
        assert.strictEqual(db.getStats().activeRequests, 2);
        assert.strictEqual(clock.countTimers(), 0);
        first.reject(new Error("late replica failure"));
        await clock.tickAsync(0);
        assert.strictEqual(db.getStats().activeRequests, 1);
        second.resolve({ rows });
        await clock.tickAsync(0);
        assert.strictEqual(db.getStats().activeRequests, 0);
    });

    it("respects a replica retry limit of one even when the primary allows three", async () => {
        enableReplica();
        config.postgresReadOnly.maxTries = 1;
        replica.query.rejects(new Error("replica failed"));
        await assert.rejects(db.prepare("all", "SELECT 1", [], { useReplica: true }), /failed after 1 tries/);
        assert.strictEqual(replica.query.callCount, 1);
        assert.strictEqual(primary.query.callCount, 0);
        assert.strictEqual(db.getStats().activeRequests, 0);
        assert.strictEqual(clock.countTimers(), 0);
    });

    it("retries a rejected primary read and returns its successful retry", async () => {
        primary.query.onFirstCall().rejects(new Error("temporary failure"));
        primary.query.onSecondCall().resolves({ rows });
        assert.strictEqual(await db.prepare("all", "SELECT 1", [], { useReplica: true }), rows);
        assert.strictEqual(primary.query.callCount, 2);
        assert.strictEqual(db.getStats().activeRequests, 0);
        assert.strictEqual(clock.countTimers(), 0);
    });

    it("does not replay a completed query when result logging throws", async () => {
        primary.query.resolves({ rows });
        (Logger.debug as sinon.SinonStub).onSecondCall().throws(new Error("logging failed"));
        await assert.rejects(db.prepare("all", "SELECT 1"), /logging failed/);
        assert.strictEqual(primary.query.callCount, 1);
        assert.strictEqual(db.getStats().activeRequests, 0);
        assert.strictEqual(clock.countTimers(), 0);
    });

    it("does not retry a failed write even with replica options", async () => {
        enableReplica();
        primary.query.rejects(new Error("write failed"));
        await assert.rejects(db.prepare("run", "UPDATE config SET value = ?", [1], {
            useReplica: true, forceReplica: true,
        }), /failed after 1 tries/);
        assert.strictEqual(primary.query.callCount, 1);
        assert.strictEqual(replica.query.callCount, 0);
        assert.strictEqual(db.getStats().activeRequests, 0);
        assert.strictEqual(clock.countTimers(), 0);
        primary.query.resolves({ rows });
        assert.strictEqual(await db.prepare("run", "UPDATE config SET value = ?", [2]), undefined);
    });

    it("keeps numbered parameters, schema qualification and result semantics in operationContext", async () => {
        config.schema = "private";
        const query = sandbox.stub().resolves({ rows });
        const context: OperationContext = { client: { query }, receivedAt: Date.now(), active: true, afterCommit: [] };
        await operationContext.run(context, async () => {
            assert.strictEqual(await db.prepare("all", "SELECT * FROM config WHERE key = ? AND value = ?", [1, 2]), rows);
            assert.deepStrictEqual(query.firstCall.args, [
                "SELECT * FROM private.config WHERE key = $1 AND value = $2", [1, 2],
            ]);
            assert.strictEqual(await db.prepare("get", "SELECT * FROM config"), rows[0]);
            assert.strictEqual(await db.prepare("run", "UPDATE config SET value = ?", [3]), undefined);
            context.active = false;
            await assert.rejects(db.prepare("all", "SELECT 1"), /Operation transaction has ended/);
        });
        assert.strictEqual(primary.query.callCount, 0);
        assert.strictEqual(db.getStats().activeRequests, 0);
        assert.strictEqual(clock.countTimers(), 0);
    });
});
