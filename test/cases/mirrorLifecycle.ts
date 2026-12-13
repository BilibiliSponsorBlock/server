import assert from "assert";
import fs from "fs";
import path from "path";
import vm from "vm";
import sinon from "sinon";
import ts from "typescript";
import type * as MirrorRuntime from "../../src/service/mirror/runtime";

function deferred<T = void>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

// Each load has private runtime state and only explicit stub dependencies. It cannot
// open real database/Redis connections or replace hooks in the full test runner.
function loadIsolated<T>(file: string, dependencies: Record<string, unknown>, globals: Record<string, unknown> = {}): T {
    const filename = path.resolve(__dirname, "../../src", file);
    const source = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021, esModuleInterop: true },
    }).outputText;
    const exports = {};
    vm.runInNewContext(source, {
        exports, Buffer, URLSearchParams, global: {},
        require: (name: string) => {
            assert.ok(Object.prototype.hasOwnProperty.call(dependencies, name), `Unexpected dependency: ${name}`);
            return dependencies[name];
        },
        ...globals,
    }, { filename });
    return exports as T;
}

function runtimeFixture() {
    const events: string[] = [];
    let ended = false;
    const ensureOpen = () => assert.strictEqual(ended, false, "pool used after end");
    const state: Record<string, any> = { epoch: "epoch", lastRole: "primary" };
    const config = {
        mode: "production", readOnly: false,
        crons: { enabled: true },
        dumpDatabase: { enabled: false, schedule: "0 6 * * *" },
        mirror: { enabled: true, backupOnStartup: true, intervalMs: 300000, backupSchedule: "0 0 * * *",
            stateDirectory: "unused-state", backupDirectory: "unused-backups", primaryURL: "https://primary.example.test" },
    };
    const mirrorStatus = { ready: false, phase: "starting", syncing: false, error: null as string | null, lastSuccess: null as string | null };
    const lease = {
        query: sinon.stub().callsFake(() => { ensureOpen(); return Promise.resolve({ rows: [{ locked: true }] }); }),
        release: sinon.spy(() => { ensureOpen(); events.push("release"); }),
    };
    const mirrorPool = {
        connect: sinon.stub().callsFake(() => { ensureOpen(); return Promise.resolve(lease); }),
        query: sinon.stub().callsFake(() => { ensureOpen(); return Promise.resolve({ rows: [] }); }),
        end: sinon.stub().callsFake(() => { ended = true; events.push("pool.end"); return Promise.resolve(); }),
    };
    const database = {
        mirrorPool,
        readState: sinon.stub().callsFake((key: string, fallback: unknown) => {
            ensureOpen();
            return Promise.resolve(Object.prototype.hasOwnProperty.call(state, key) ? state[key] : fallback);
        }),
        writeState: sinon.stub().callsFake((key: string, value: unknown) => { ensureOpen(); state[key] = value; return Promise.resolve(); }),
        configureCapture: sinon.stub().resolves(), resetSequences: sinon.stub().resolves(),
        versions: sinon.stub().resolves({ public: "1", private: "19" }),
    };
    const snapshots = { checkPgTools: sinon.stub().resolves(),
        pgCommand: sinon.stub().resolves(), restoreSnapshot: sinon.stub().resolves() };
    const backups = { dumpDatabase: sinon.stub().resolves("shared-archive.dump") };
    const replication = { publishChanges: sinon.stub().resolves(), expireLog: sinon.stub().resolves(),
        applyTransaction: sinon.stub().resolves(), digest: sinon.stub().returns("digest") };
    const identity = { loadIdentity: sinon.stub().resolves({ id: "node", publicKey: "key" }), uuidPattern: /.*/ };
    const operations = { pendingOperations: sinon.stub().resolves([]), replayOperation: sinon.stub().resolves({ status: 200 }),
        registerMirrorRuntimeHooks: sinon.spy() };
    const queueMigration = { migrateLegacyQueue: sinon.stub().resolves() };
    const fileSystem = { access: sinon.stub().resolves(), rm: sinon.stub().resolves() };
    const logger = { error: sinon.spy(), info: sinon.spy(), warn: sinon.spy() };
    const redis = { delPattern: sinon.stub().resolves() };
    const transport = {
        MirrorHTTPError: class extends Error {},
        mirrorRequest: sinon.stub().resolves({ protocol: 1, versions: { public: "1", private: "19" }, epoch: "epoch" }),
    };
    const intervals: (() => void)[] = [];
    const setInterval = sinon.spy((callback: () => void) => { intervals.push(callback); return callback; });
    const clearInterval = sinon.spy();
    const crons: { fire: () => void; stop: sinon.SinonSpy; schedule: string }[] = [];
    class CronJob {
        stop = sinon.spy();
        constructor(public schedule: string, public fire: () => void) { crons.push(this); }
    }
    const runtime = loadIsolated<typeof MirrorRuntime>("service/mirror/runtime.ts", {
        crypto: { randomUUID: () => "new-epoch" }, "fs/promises": fileSystem, path, cron: { CronJob },
        "../../config": { config }, "../../utils/logger": { Logger: logger }, "../redis/redis": redis,
        "./database": database, "./identity": identity, "./queueMigration": queueMigration,
        "./operations": operations, "./replication": replication, "./snapshots": snapshots,
        "./snapshotArtifact": { businessSnapshotFile: "business.sql.gz", businessSnapshotFormat: "sql-gzip" },
        "../../cronjob/dumpDatabase": backups,
        "./status": { isMirror: () => config.mode === "mirror", mirrorStatus }, "./transport": transport,
        "./tables": { protocolVersion: 1 }, "../../utils/queryCacher": { QueryCacher: { invalidatePendingReads: sinon.spy() } },
        "../webStatistics": { invalidateWebStatistics: sinon.spy() },
        "../../routes/getContributionStats": { invalidateContributionStats: sinon.spy() },
        "../../routes/getCommunityStats": { invalidateCommunityStats: sinon.spy() },
    }, { setInterval, clearInterval, setTimeout, clearTimeout });
    return { runtime, events, state, config, mirrorStatus, mirrorPool, database, snapshots, backups, replication, identity, operations,
        queueMigration, fileSystem, logger, transport, lease, intervals, setInterval, clearInterval, crons };
}

function indexFixture(runtime: typeof MirrorRuntime, events: string[]) {
    const handlers: Record<string, (...args: any[]) => void> = {};
    const timers: { fire: () => void; delay: number; unref: sinon.SinonSpy }[] = [];
    const globalState: { HEADCOMMIT?: string } = {};
    const httpDrained = deferred();
    const server = {
        close: sinon.spy((callback: () => void) => {
            events.push("http.close");
            void httpDrained.promise.then(() => { events.push("http.drained"); callback(); });
        }),
        setTimeout: sinon.stub().returnsThis(),
    };
    const createServer = sinon.spy((callback: () => void) => { void Promise.resolve().then(callback); return server; });
    const redis = { quit: sinon.stub().callsFake(() => { events.push("redis.quit"); return Promise.resolve(); }) };
    const exit = sinon.spy((code: number) => { events.push(`exit:${code}`); });
    const clearTimeout = sinon.spy();
    const logger = { info: sinon.spy(), warn: sinon.spy(), error: sinon.spy() };
    const startAllCrons = sinon.spy();
    loadIsolated("index.ts", {
        "./service/segment/segmentDailyStats": { viewBuffer: { drain: sinon.stub().resolves() } },
        "./service/mirror/operations": { forwardedViews: { drain: sinon.stub().resolves() } },
        "./service/statistics/rollups": { configureRollups: sinon.stub().resolves(), startRollups: sinon.spy(), stopRollups: sinon.stub().resolves() },
        "./config": { config: { mode: "production", readOnly: false, cidReplacement: { enabled: false } } },
        "./databases/databases": { initDb: () => Promise.resolve() }, "./app": { createServer },
        "./utils/logger": { Logger: logger }, "./cronjob": { startAllCrons }, "./utils/getCommit": { getCommit: () => "test-commit" },
        "./service/redis/redis": { __esModule: true, default: redis, connectionPromise: Promise.resolve() },
        "./service/cid/cidDiskCache": { getCidDiskCache: sinon.spy() }, "./service/mirror/runtime": runtime,
    }, {
        global: globalState,
        process: { on: (event: string, callback: (...args: any[]) => void) => { handlers[event] = callback; }, exit },
        setTimeout: (fire: () => void, delay: number) => { const timer = { fire, delay, unref: sinon.spy() }; timers.push(timer); return timer; },
        clearTimeout,
    });
    return { handlers, timers, globalState, httpDrained, server, createServer, redis, exit, clearTimeout, logger, startAllCrons };
}

describe("mirror service lifecycle", () => {
    it("schedules one shared backup when both consumers are enabled", async () => {
        const f = runtimeFixture();
        f.config.dumpDatabase.enabled = true;
        f.config.mirror.backupOnStartup = false;
        f.runtime.startMirrorService();
        await flush();
        assert.strictEqual(f.crons.length, 1);
        assert.strictEqual(f.crons[0].schedule, f.config.mirror.backupSchedule);
        f.crons[0].fire();
        await flush();
        sinon.assert.calledOnce(f.backups.dumpDatabase);
        await f.runtime.stopMirrorService();
    });

    it("schedules and drains standalone backup without capture publication or node identity", async () => {
        const f = runtimeFixture();
        f.config.mirror.enabled = false;
        f.config.dumpDatabase.enabled = true;
        const archive = deferred();
        f.backups.dumpDatabase.returns(archive.promise);
        await f.runtime.initializeMirrorService();
        f.runtime.startMirrorService();
        await flush();
        sinon.assert.calledOnce(f.snapshots.checkPgTools);
        sinon.assert.notCalled(f.identity.loadIdentity);
        assert.strictEqual(f.intervals.length, 0);
        assert.strictEqual(f.crons.length, 1);
        assert.strictEqual(f.crons[0].schedule, f.config.dumpDatabase.schedule);
        sinon.assert.notCalled(f.backups.dumpDatabase);
        f.crons[0].fire();
        await flush();
        sinon.assert.calledOnce(f.backups.dumpDatabase);
        sinon.assert.notCalled(f.replication.publishChanges);
        const stopping = f.runtime.stopMirrorService();
        await flush();
        sinon.assert.notCalled(f.mirrorPool.end);
        archive.resolve();
        await stopping;
        sinon.assert.calledOnce(f.mirrorPool.end);
        sinon.assert.notCalled(f.replication.expireLog);
    });

    it("does not schedule standalone backup when business crons are disabled", async () => {
        const f = runtimeFixture();
        f.config.mirror.enabled = false;
        f.config.dumpDatabase.enabled = true;
        f.config.crons.enabled = false;
        await f.runtime.initializeMirrorService();
        f.runtime.startMirrorService();
        assert.strictEqual(f.crons.length, 0);
        sinon.assert.notCalled(f.snapshots.checkPgTools);
        await f.runtime.stopMirrorService();
    });

    it("disables capture without loading identity, requiring PG tools, polling or dumping", async () => {
        const f = runtimeFixture();
        f.config.mirror.enabled = false;
        f.snapshots.checkPgTools.rejects(new Error("PG tools are absent"));
        await f.runtime.initializeMirrorService();
        f.runtime.startMirrorService();
        await f.runtime.synchronizeMirror();
        await flush();
        sinon.assert.calledOnceWithExactly(f.database.configureCapture, false);
        assert.strictEqual(f.mirrorStatus.phase, "disabled");
        assert.strictEqual(f.mirrorStatus.ready, true);
        for (const stub of [f.snapshots.checkPgTools, f.backups.dumpDatabase, f.snapshots.pgCommand,
            f.identity.loadIdentity, f.queueMigration.migrateLegacyQueue, f.database.readState,
            f.replication.publishChanges, f.mirrorPool.connect, f.setInterval]) sinon.assert.notCalled(stub);
        assert.strictEqual(f.crons.length, 0);
        await f.runtime.stopMirrorService();
    });

    it("preserves mode and read-only gates", async () => {
        for (const [mode, readOnly] of [["test", false], ["development", false], ["production", true], ["mirror", true]] as const) {
            const f = runtimeFixture();
            f.config.mode = mode;
            f.config.readOnly = readOnly;
            await f.runtime.initializeMirrorService();
            f.runtime.startMirrorService();
            await f.runtime.synchronizeMirror();
            sinon.assert.notCalled(f.database.configureCapture);
            sinon.assert.notCalled(f.snapshots.checkPgTools);
            sinon.assert.notCalled(f.setInterval);
            sinon.assert.notCalled(f.mirrorPool.connect);
            assert.strictEqual(f.crons.length, 0);
            if (readOnly) assert.strictEqual(f.mirrorStatus.phase, "read-only");
            await f.runtime.stopMirrorService();
        }
    });

    it("keeps enabled capture and legacy queue migration in initialization", async () => {
        const f = runtimeFixture();
        await f.runtime.initializeMirrorService();
        sinon.assert.calledOnceWithExactly(f.database.configureCapture, true);
        sinon.assert.callOrder(f.database.configureCapture, f.snapshots.checkPgTools, f.identity.loadIdentity, f.queueMigration.migrateLegacyQueue);
        assert.strictEqual(f.mirrorStatus.ready, true);
        await f.runtime.stopMirrorService();
    });

    for (const backupOnStartup of [false, true]) {
        it(`honors backupOnStartup=${backupOnStartup} while keeping daily backups`, async () => {
            const f = runtimeFixture();
            f.config.mirror.backupOnStartup = backupOnStartup;
            f.runtime.startMirrorService();
            await flush();
            assert.strictEqual(f.backups.dumpDatabase.callCount, backupOnStartup ? 1 : 0);
            assert.strictEqual(f.database.readState.getCalls().some(call => call.args[0] === "snapshot"), backupOnStartup);
            assert.strictEqual(f.crons.length, 1);
            f.crons[0].fire();
            await flush();
            assert.strictEqual(f.backups.dumpDatabase.callCount, backupOnStartup ? 2 : 1);
            assert.strictEqual(f.replication.expireLog.callCount, backupOnStartup ? 2 : 1);
            await f.runtime.stopMirrorService();
        });
    }

    it("reuses a valid startup snapshot", async () => {
        const f = runtimeFixture();
        f.state.snapshot = { id: "snapshot", protocol: 1, format: "sql-gzip", epoch: "epoch", versions: { public: "1", private: "19" } };
        f.runtime.startMirrorService();
        await flush();
        sinon.assert.calledOnce(f.fileSystem.access);
        sinon.assert.notCalled(f.backups.dumpDatabase);
        await f.runtime.stopMirrorService();
    });

    it("drains active publication and skips queued startup work after pause", async () => {
        const f = runtimeFixture();
        const publication = deferred();
        f.replication.publishChanges.callsFake(async () => {
            await publication.promise;
            await f.mirrorPool.query();
            f.events.push("published");
        });
        f.state.requiresSnapshot = true;
        f.runtime.startMirrorService();
        await flush();
        sinon.assert.calledOnce(f.replication.publishChanges);
        f.runtime.pauseMirrorService();
        const stopping = f.runtime.stopMirrorService();
        assert.strictEqual(f.runtime.stopMirrorService(), stopping);
        f.intervals[0]();
        f.crons[0].fire();
        f.runtime.startMirrorService();
        await flush();
        sinon.assert.notCalled(f.mirrorPool.end);
        publication.resolve();
        await stopping;
        assert.deepStrictEqual(f.events, ["published", "pool.end"]);
        sinon.assert.calledOnce(f.replication.publishChanges);
        sinon.assert.notCalled(f.backups.dumpDatabase);
        assert.strictEqual(f.database.readState.getCalls().some(call => call.args[0] === "snapshot"), false);
        sinon.assert.calledOnce(f.clearInterval);
        assert.ok(f.crons[0].stop.called);
    });

    it("drains an in-flight startup snapshot check without launching its backup", async () => {
        const f = runtimeFixture();
        const snapshot = deferred<null>();
        f.database.readState.withArgs("snapshot", null).returns(snapshot.promise);
        f.runtime.startMirrorService();
        await flush();
        assert.ok(f.database.readState.calledWith("snapshot", null));
        const stopping = f.runtime.stopMirrorService();
        await flush();
        sinon.assert.notCalled(f.mirrorPool.end);
        snapshot.resolve(null);
        await stopping;
        sinon.assert.notCalled(f.backups.dumpDatabase);
        sinon.assert.calledOnce(f.replication.publishChanges);
        assert.strictEqual(f.database.readState.getCalls().some(call => call.args[0] === "epoch"), false);
    });

    for (const source of ["startup", "scheduled", "required"] as const) {
        it(`drains an active ${source} snapshot before ending the pool`, async () => {
            const f = runtimeFixture();
            const snapshot = deferred();
            f.config.mirror.backupOnStartup = source === "startup";
            f.state.requiresSnapshot = source === "required";
            f.backups.dumpDatabase.callsFake(async () => {
                await snapshot.promise;
                await f.mirrorPool.query();
                f.events.push("snapshot.finished");
            });
            f.runtime.startMirrorService();
            await flush();
            if (source === "scheduled") { f.crons[0].fire(); await flush(); }
            sinon.assert.calledOnce(f.backups.dumpDatabase);
            f.intervals[0]();
            f.crons[0].fire();
            const stopping = f.runtime.stopMirrorService();
            await flush();
            sinon.assert.notCalled(f.mirrorPool.end);
            snapshot.resolve();
            await stopping;
            assert.deepStrictEqual(f.events, ["snapshot.finished", "pool.end"]);
            sinon.assert.calledOnce(f.backups.dumpDatabase);
            sinon.assert.notCalled(f.replication.expireLog);
            assert.strictEqual(f.logger.error.callCount, 0);
        });
    }

    it("serializes scheduled backups and publication behind the startup snapshot", async () => {
        const f = runtimeFixture();
        const firstSnapshot = deferred();
        f.backups.dumpDatabase.onFirstCall().returns(firstSnapshot.promise);
        f.runtime.startMirrorService();
        await flush();
        f.crons[0].fire();
        f.intervals[0]();
        f.intervals[0]();
        await flush();
        sinon.assert.calledOnce(f.backups.dumpDatabase);
        assert.strictEqual(f.replication.publishChanges.callCount, 2);
        firstSnapshot.resolve();
        await flush();
        assert.strictEqual(f.backups.dumpDatabase.callCount, 2);
        assert.strictEqual(f.replication.publishChanges.callCount, 4);
        assert.strictEqual(f.replication.expireLog.callCount, 2);
        await f.runtime.stopMirrorService();
    });

    it("drains synchronization and releases its lease without a requested follow-up", async () => {
        const f = runtimeFixture();
        f.config.mode = "mirror";
        const report = deferred<any>();
        f.transport.mirrorRequest.returns(report.promise);
        const syncing = f.runtime.synchronizeMirror();
        await flush();
        assert.strictEqual(f.runtime.synchronizeMirror(), syncing);
        const stopping = f.runtime.stopMirrorService();
        await flush();
        sinon.assert.notCalled(f.mirrorPool.end);
        report.resolve({});
        await stopping;
        assert.deepStrictEqual(f.events, ["release", "pool.end"]);
        sinon.assert.calledOnce(f.mirrorPool.connect);
        sinon.assert.calledOnce(f.transport.mirrorRequest);
        assert.ok(f.lease.query.calledWith("SELECT pg_advisory_unlock(76143005)"));
        sinon.assert.notCalled(f.snapshots.pgCommand);
        sinon.assert.notCalled(f.database.readState);
        sinon.assert.notCalled(f.logger.error);
        await f.runtime.synchronizeMirror();
        sinon.assert.calledOnce(f.mirrorPool.connect);
    });

    it("drains initialization and does not start PG checks after pause", async () => {
        const f = runtimeFixture();
        const capture = deferred();
        f.database.configureCapture.returns(capture.promise);
        const initializing = f.runtime.initializeMirrorService();
        const stopping = f.runtime.stopMirrorService();
        await flush();
        sinon.assert.notCalled(f.mirrorPool.end);
        capture.resolve();
        await Promise.all([initializing, stopping]);
        sinon.assert.notCalled(f.snapshots.checkPgTools);
        sinon.assert.notCalled(f.identity.loadIdentity);
        sinon.assert.calledOnce(f.mirrorPool.end);
    });
});

describe("server shutdown ordering", () => {
    it("pauses before HTTP drain and keeps Redis alive until mirror jobs and the pool finish", async () => {
        const f = runtimeFixture();
        const publication = deferred();
        f.replication.publishChanges.callsFake(async () => { await publication.promise; f.events.push("published"); });
        const pause = sinon.spy(f.runtime, "pauseMirrorService");
        const index = indexFixture(f.runtime, f.events);
        await flush();
        assert.strictEqual(index.globalState.HEADCOMMIT, "test-commit");
        sinon.assert.calledOnce(f.replication.publishChanges);
        index.handlers.SIGTERM();
        sinon.assert.callOrder(pause, index.server.close);
        await flush();
        sinon.assert.notCalled(f.mirrorPool.end);
        sinon.assert.notCalled(index.redis.quit);
        index.httpDrained.resolve();
        await flush();
        sinon.assert.notCalled(f.mirrorPool.end);
        sinon.assert.notCalled(index.redis.quit);
        publication.resolve();
        await flush();
        assert.deepStrictEqual(f.events, ["http.close", "http.drained", "published", "pool.end", "redis.quit", "exit:0"]);
        sinon.assert.calledOnce(index.clearTimeout);
    });

    it("retains a referenced 15 second deadline for a hung mirror job", async () => {
        const f = runtimeFixture();
        const publication = deferred();
        f.replication.publishChanges.returns(publication.promise);
        const index = indexFixture(f.runtime, f.events);
        await flush();
        index.handlers.SIGTERM();
        index.httpDrained.resolve();
        await flush();
        assert.strictEqual(index.timers.length, 1);
        assert.strictEqual(index.timers[0].delay, 15000);
        sinon.assert.notCalled(index.timers[0].unref);
        sinon.assert.notCalled(index.clearTimeout);
        sinon.assert.notCalled(f.mirrorPool.end);
        sinon.assert.notCalled(index.redis.quit);
        index.timers[0].fire();
        sinon.assert.calledOnceWithExactly(index.exit, 1);
        publication.resolve();
        await flush();
    });

    it("sets the commit before mirror initialization and prevents startup after shutdown", async () => {
        const f = runtimeFixture();
        const capture = deferred();
        f.database.configureCapture.returns(capture.promise);
        const index = indexFixture(f.runtime, f.events);
        await flush();
        sinon.assert.calledOnce(f.database.configureCapture);
        assert.strictEqual(index.globalState.HEADCOMMIT, "test-commit");
        index.handlers.SIGTERM();
        await flush();
        sinon.assert.notCalled(f.mirrorPool.end);
        capture.resolve();
        await flush();
        sinon.assert.notCalled(index.createServer);
        sinon.assert.notCalled(index.startAllCrons);
        sinon.assert.notCalled(f.snapshots.checkPgTools);
        sinon.assert.callOrder(f.mirrorPool.end, index.redis.quit, index.exit);
    });
});
