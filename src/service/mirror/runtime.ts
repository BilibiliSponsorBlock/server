import { randomUUID } from "crypto";
import fs from "fs/promises";
import path from "path";
import { CronJob } from "cron";
import { config } from "../../config";
import { Logger } from "../../utils/logger";
import redis from "../redis/redis";
import { mirrorPool, readState, writeState, configureCapture, resetSequences, versions } from "./database";
import { loadIdentity, uuidPattern } from "./identity";
import { migrateLegacyQueue } from "./queueMigration";
import { pendingOperations, registerMirrorRuntimeHooks, replayOperation } from "./operations";
import { applyTransaction, digest, expireLog, publishChanges } from "./replication";
import { checkPgTools, pgCommand, restoreSnapshot, Snapshot } from "./snapshots";
import { businessSnapshotFile, businessSnapshotFormat } from "./snapshotArtifact";
import { dumpDatabase } from "../../cronjob/dumpDatabase";
import { isMirror, mirrorStatus } from "./status";
import { MirrorHTTPError, mirrorRequest } from "./transport";
import { protocolVersion } from "./tables";
import { QueryCacher } from "../../utils/queryCacher";
import { invalidateWebStatistics } from "../webStatistics";
import { invalidateContributionStats } from "../../routes/getContributionStats";
import { invalidateCommunityStats } from "../../routes/getCommunityStats";

interface ReplicaState { epoch: string; cursor: string; includedTransactions: string[]; ready: boolean }
const timers: NodeJS.Timeout[] = [];
let backupJob: CronJob;
let stopped = false;
let started = false;
let primaryRunning = false;
let nextExpiry = Date.now() + 60000;
let lastReport = 0;
let syncRequested = false;
let retryTimer: NodeJS.Timeout | undefined;
let activeSync: Promise<void> | null = null;
let primaryWork = Promise.resolve();
let stopping: Promise<void> | null = null;
const backgroundWork = new Set<Promise<unknown>>();

function trackWork<T>(work: Promise<T>): Promise<T> {
    const tracked = work.finally(() => backgroundWork.delete(tracked));
    backgroundWork.add(tracked);
    return tracked;
}

function queuePrimaryWork(work: () => Promise<void>): Promise<void> {
    if (stopped) return Promise.resolve();
    // Publication, initial snapshot checks and scheduled backups share one queue.
    primaryWork = trackWork(primaryWork.then(async () => {
        if (!stopped) await work();
    }).catch(error => Logger.error(error)));
    return primaryWork;
}

async function reportMirror(): Promise<any> {
    if (stopped) return;
    const identity = await loadIdentity();
    if (stopped) return;
    const result = await mirrorRequest(config.mirror.primaryURL, "/api/mirror/report", "POST", {
        id: identity.id, name: config.mirror.name, publicKey: identity.publicKey, url: config.mirror.publicURL,
        status: { ...mirrorStatus, commit: (global as any).HEADCOMMIT ?? "unknown" },
    });
    lastReport = Date.now();
    return result;
}
async function renewReport(): Promise<void> {
    if (Date.now() - lastReport >= 300000) await reportMirror();
}

export function initializeMirrorService(): Promise<void> {
    if (stopped) return Promise.resolve();
    return trackWork(initializeMirror());
}

async function initializeMirror(): Promise<void> {
    if (!["production", "mirror"].includes(config.mode)) return;
    if (config.readOnly) { mirrorStatus.phase = "read-only"; mirrorStatus.ready = true; return; }
    await configureCapture(config.mirror.enabled);
    if (stopped) return;
    if (!isMirror() && config.contributionStats?.enabled && await readState("historyIncomplete", false)) {
        config.contributionStats.enabled = false;
        Logger.warn("Daily history unavailable after promotion. Restore statistics before enabling historical panels.");
    }
    if (!config.mirror.enabled) {
        if (config.dumpDatabase.enabled && config.crons?.enabled) await checkPgTools();
        mirrorStatus.phase = "disabled";
        mirrorStatus.ready = true;
        return;
    }
    await checkPgTools();
    if (stopped) return;
    const identity = await loadIdentity();
    if (stopped) return;
    await migrateLegacyQueue(path.resolve(config.mirror.stateDirectory, "identity.json"));
    if (stopped) return;
    await writeState("nodeID", identity.id);
    if (stopped) return;
    const lastRole = await readState("lastRole", "primary");
    if (stopped) return;
    const replica = await readState<ReplicaState | null>("replica", null);
    if (stopped) return;
    if (isMirror()) {
        // A former primary may contain divergent writes absent from its old replica cursor.
        if (lastRole !== "mirror") await writeState("replica", null);
        mirrorStatus.ready = replica?.ready === true && lastRole === "mirror";
        mirrorStatus.lastSuccess = await readState<string | null>("lastSuccess", null);
        mirrorStatus.phase = mirrorStatus.ready ? "serving" : "initializing";
        await writeState("historyIncomplete", true);
        await writeState("lastRole", "mirror");
    } else {
        if (lastRole === "mirror" && !replica?.ready) throw new Error("Cannot promote an uninitialized mirror");
        if (lastRole === "mirror") {
            // The operator fences the old primary first. This node starts a new replication history.
            await mirrorPool.query("TRUNCATE private.mirror_log,private.mirror_capture");
            await writeState("epoch", randomUUID());
            await writeState("published", "0");
            await writeState("logFloor", "0");
            await writeState("snapshot", null);
            await resetSequences(mirrorPool);
            await reconcileOutbox();
            await mirrorPool.query("UPDATE private.mirror_outbox SET status='queued' WHERE status='accepted'");
            await writeState("promotionPending", true);
        }
        if (!await readState("epoch", "")) await writeState("epoch", randomUUID());
        await writeState("lastRole", "primary");
        mirrorStatus.phase = "serving";
        mirrorStatus.ready = true;
    }
}

async function reconcileOutbox(): Promise<void> {
    const identity = await loadIdentity();
    await mirrorPool.query(`UPDATE private.mirror_outbox o SET status=CASE WHEN (r.result::jsonb->>'status')::int<400 THEN 'applied' ELSE 'rejected' END,
        result=r.result::jsonb,payload='',bytes=0 FROM private.mirror_operation_receipts r WHERE o.id=r.operation_id AND r.node_id=$1 AND (o.status IN ('accepted','queued') OR o.bytes>0)`, [identity.id]);
}
async function clearBusinessCaches(): Promise<void> {
    QueryCacher.invalidatePendingReads();
    invalidateWebStatistics();
    invalidateContributionStats();
    invalidateCommunityStats();
    // Restrict invalidation to business namespaces; never flush unrelated Redis databases or locks.
    for (const prefix of ["segments.", "labels.", "rating.", "reputation.", "port.video.", "user.v1.", "vip.temp.", "contributions.", "community.", "web.stats."]) {
        await redis.delPattern(`${prefix}*`);
    }
}

async function pullChanges(state: ReplicaState): Promise<void> {
    let highWater: string | undefined;
    let offset = 0;
    let transaction = "";
    const file = path.resolve(config.mirror.stateDirectory, "incoming-transaction.utf16");
    let payloadHash = "";
    let usedFile = false;
    try {
        for (;;) {
            if (stopped) return;
            await renewReport();
            if (stopped) return;
            const query = new URLSearchParams({ epoch: state.epoch, cursor: state.cursor, offset: String(offset), ...(highWater ? { highWater } : {}) });
            const page = await mirrorRequest(config.mirror.primaryURL, `/api/mirror/changes?${query}`);
            if (stopped) return;
            if (page.epoch !== state.epoch) throw new Error("Replication epoch mismatch");
            if (typeof page.highWater !== "string" || (highWater !== undefined && page.highWater !== highWater)) {
                throw new Error("Inconsistent replication watermark");
            }
            highWater = page.highWater;
            mirrorStatus.highWater = highWater;
            mirrorStatus.cursor = state.cursor;
            if (Array.isArray(page.events) && page.events.length) {
                if (offset || page.events.length > 100 || page.event) throw new Error("Invalid transaction page");
                for (const event of page.events) {
                    if (stopped) return;
                    if (BigInt(event.sequence) !== BigInt(state.cursor) + 1n || BigInt(event.sequence) > BigInt(highWater)
                        || digest(event.payload) !== event.digest) throw new Error("Invalid incremental transaction");
                    await applyTransaction({ sequence: event.sequence, transaction: event.transaction,
                        changes: JSON.parse(event.payload), digest: event.digest }, state.epoch);
                    mirrorStatus.cursor = state.cursor = event.sequence;
                }
                if (state.cursor === highWater) break;
                continue;
            }
            if (!page.event) {
                if (state.cursor !== highWater) throw new Error("Missing incremental transaction");
                break;
            }
            const event = page.event;
            if (BigInt(event.sequence) > BigInt(highWater) || event.offset !== offset || event.nextOffset !== offset + event.chunk.length || event.nextOffset <= offset
                || BigInt(event.sequence) !== BigInt(state.cursor) + 1n) throw new Error("Invalid incremental chunk");
            if (offset === 0) {
                transaction = event.transaction;
                payloadHash = event.digest;
                usedFile = true;
                await fs.writeFile(file, Buffer.from(event.chunk, "utf16le"), { mode: 0o600 });
            } else {
                if (transaction !== event.transaction || payloadHash !== event.digest) throw new Error("Incremental transaction changed");
                await fs.appendFile(file, Buffer.from(event.chunk, "utf16le"));
            }
            offset = event.nextOffset;
            if (!event.complete) continue;
            const payload = await fs.readFile(file, "utf16le");
            if (stopped) return;
            if (digest(payload) !== payloadHash) throw new Error("Incremental checksum mismatch");
            await applyTransaction({ sequence: event.sequence, transaction, changes: JSON.parse(payload), digest: payloadHash }, state.epoch);
            mirrorStatus.cursor = state.cursor = event.sequence;
            offset = 0;
            if (state.cursor === highWater) break;
        }
    } finally {
        if (usedFile) await fs.rm(file, { force: true });
    }
}

async function initializeReplica(): Promise<ReplicaState | null> {
    if (stopped) return null;
    mirrorStatus.ready = false;
    mirrorStatus.phase = "downloading";
    const snapshot: Snapshot = await mirrorRequest(config.mirror.primaryURL, "/api/mirror/snapshot");
    if (stopped) return null;
    if (snapshot.protocol !== protocolVersion || snapshot.format !== businessSnapshotFormat
        || JSON.stringify(snapshot.versions) !== JSON.stringify(await versions())
        || !uuidPattern.test(snapshot.id) || !Number.isSafeInteger(snapshot.bytes) || snapshot.bytes <= 0) throw new Error("Incompatible snapshot");
    if (stopped) return null;
    const directory = path.resolve(config.mirror.stateDirectory);
    const archive = path.join(directory, "incoming.sql.gz");
    const backupFile = path.join(directory, "before-restore.dump");
    // Keep an internal rollback archive only if restore fails.
    await pgCommand("pg_dump", ["--format=custom", "--no-publications", "--no-subscriptions", `--file=${backupFile}`]);
    if (stopped) return null;
    await renewReport();
    if (stopped) return null;
    await mirrorRequest(config.mirror.primaryURL, `/api/mirror/snapshot/${snapshot.id}/download`, "GET", undefined, { file: archive, bytes: snapshot.bytes });
    if (stopped) return null;
    mirrorStatus.phase = "restoring";
    await restoreSnapshot(snapshot, archive);
    await fs.rm(archive, { force: true });
    await fs.rm(backupFile, { force: true });
    await clearBusinessCaches();
    if (stopped) return null;
    return readState<ReplicaState>("replica", null);
}

async function pullChangesWithReset(state: ReplicaState): Promise<ReplicaState> {
    try {
        await pullChanges(state);
        return state;
    } catch (error) {
        if (!(error instanceof MirrorHTTPError) || error.status !== 409) throw error;
        if (stopped) return state;
        const resetState = await initializeReplica();
        if (stopped) return state;
        await pullChanges(resetState);
        return resetState;
    }
}

async function runSynchronization(): Promise<void> {
    if (mirrorStatus.syncing || stopped) return;
    const lease = await mirrorPool.connect();
    let locked = false;
    try {
        if (stopped) return;
        locked = (await lease.query("SELECT pg_try_advisory_lock(76143005) AS locked")).rows[0].locked;
        if (!locked || stopped) return;
        mirrorStatus.syncing = true;
        const report = await reportMirror();
        if (stopped) return;
        if (report.protocol !== protocolVersion || JSON.stringify(report.versions) !== JSON.stringify(await versions())) throw new Error("Primary schema/protocol mismatch");
        if (stopped) return;
        let state = await readState<ReplicaState | null>("replica", null);
        if (stopped) return;
        if (!state || state.epoch !== report.epoch) state = await initializeReplica();
        if (stopped) return;
        mirrorStatus.phase = mirrorStatus.ready ? "serving" : "catching-up";
        // Establish an authoritative baseline before validating queued operations at the primary.
        state = await pullChangesWithReset(state);
        if (stopped) return;
        const operations = await pendingOperations();
        if (stopped) return;
        if (operations.length) {
            await renewReport();
            if (stopped) return;
            const upload = await mirrorRequest(config.mirror.primaryURL, "/api/mirror/upload", "POST", { operations });
            for (const result of upload.results) {
                if (!operations.some(operation => operation.id === result.id)) throw new Error("Unknown operation receipt");
                if (result.status >= 500 || result.status === 429) break;
                await mirrorPool.query("UPDATE private.mirror_outbox SET status=$1,result=$2,payload=CASE WHEN $1='rejected' THEN '' ELSE payload END,bytes=CASE WHEN $1='rejected' THEN 0 ELSE bytes END WHERE id=$3 AND status='queued'",
                    [result.status < 400 ? "accepted" : "rejected", JSON.stringify(result), result.id]);
            }
        }
        if (stopped) return;
        if (operations.length) state = await pullChangesWithReset(state);
        if (stopped) return;
        state.ready = true;
        // Preserve the actual inclusion set advanced by applyTransaction.
        const persisted = await readState<ReplicaState>("replica", state);
        await writeState("replica", { ...persisted, ready: true });
        await reconcileOutbox();
        if (stopped) return;
        await mirrorRequest(config.mirror.primaryURL, "/api/mirror/ack", "POST", { epoch: state.epoch, cursor: state.cursor });
        if (stopped) return;
        mirrorStatus.ready = true;
        mirrorStatus.phase = "serving";
        mirrorStatus.lastSuccess = new Date().toISOString();
        await writeState("lastSuccess", mirrorStatus.lastSuccess);
        mirrorStatus.error = null;
        await reportMirror();
    } catch (error) {
        if (!stopped && error instanceof MirrorHTTPError && error.status === 429 && !retryTimer) {
            retryTimer = setTimeout(() => {
                retryTimer = undefined;
                void synchronizeMirror();
            }, 60000 + Math.floor(Math.random() * 5000));
            retryTimer.unref();
        }
        mirrorStatus.error = error instanceof MirrorHTTPError ? error.message : "Synchronization failed; check the server log";
        Logger.error(error);
    } finally {
        mirrorStatus.syncing = false;
        if (locked) await lease.query("SELECT pg_advisory_unlock(76143005)");
        lease.release();
    }
}

export function synchronizeMirror(): Promise<void> {
    if (stopped || retryTimer || !config.mirror.enabled || config.readOnly || !isMirror()) return Promise.resolve();
    if (activeSync !== null) {
        syncRequested = true;
        return activeSync;
    }
    activeSync = trackWork(runSynchronization().catch(error => Logger.error(error)).finally(() => {
        activeSync = null;
        if (syncRequested && !stopped) {
            syncRequested = false;
            void synchronizeMirror();
        }
    }));
    return activeSync;
}

let followingWrite: Promise<void> | undefined;
function syncAfterWrite(): Promise<void> {
    followingWrite ??= new Promise<void>(resolve => setTimeout(resolve, 150))
        .then(waitForSyncAfterWrite).finally(() => { followingWrite = undefined; });
    return followingWrite;
}

async function waitForSyncAfterWrite(): Promise<void> {
    if (stopped || !isMirror()) return;
    let timer: NodeJS.Timeout | undefined;
    try {
        const current = synchronizeMirror();
        const waitForSync = syncRequested
            ? current.then(() => (activeSync ?? synchronizeMirror()))
            : current;
        const timeout = new Promise<void>(resolve => {
            timer = setTimeout(resolve, 2000);
            timer.unref();
        });
        await Promise.race([waitForSync, timeout]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

registerMirrorRuntimeHooks({ reportMirror, syncAfterWrite, publishSoon: () => { void primaryTick(); } });

async function primaryTick(): Promise<void> {
    if (stopped || primaryRunning) return;
    primaryRunning = true;
    try {
        await queuePrimaryWork(async () => {
            const promotionPending = await readState("promotionPending", false);
            if (stopped) return;
            if (promotionPending) {
                const identity = await loadIdentity();
                if (stopped) return;
                for (const operation of await pendingOperations()) {
                    if (stopped) return;
                    const result = await replayOperation(identity.id, operation);
                    if (result.status >= 500 || result.status === 429) break;
                    await mirrorPool.query("UPDATE private.mirror_outbox SET status=$1,result=$2,payload='',bytes=0 WHERE id=$3",
                        [result.status < 400 ? "applied" : "rejected", JSON.stringify(result), operation.id]);
                }
                if (stopped) return;
                if (!(await pendingOperations()).length) await writeState("promotionPending", false);
            }
            if (stopped) return;
            await publishChanges();
            if (stopped) return;
            if (Date.now() >= nextExpiry) {
                nextExpiry = Date.now() + 60000;
                await expireLog();
            }
            const requiresSnapshot = await readState("requiresSnapshot", false);
            if (requiresSnapshot && !stopped) await dumpDatabase();
        });
    } finally { primaryRunning = false; }
}

async function backup(): Promise<void> {
    if (stopped) return;
    if (config.mirror.enabled) await publishChanges();
    if (stopped) return;
    await dumpDatabase();
    if (stopped) return;
    if (config.mirror.enabled) await expireLog();
}

async function checkStartupSnapshot(): Promise<void> {
    const snapshot = await readState<Snapshot | null>("snapshot", null);
    if (stopped) return;
    const epoch = await readState("epoch", "");
    if (stopped) return;
    let valid = snapshot?.protocol === protocolVersion && snapshot.format === businessSnapshotFormat && snapshot.epoch === epoch
        && JSON.stringify(snapshot.versions) === JSON.stringify(await versions());
    if (stopped) return;
    if (valid) {
        try { await fs.access(path.resolve(config.mirror.backupDirectory, snapshot.id, businessSnapshotFile)); }
        catch { valid = false; }
    }
    if (!valid && !stopped) await backup();
}

export function startMirrorService(): void {
    if (stopped || started || config.readOnly) return;
    if (isMirror()) {
        if (!config.mirror.enabled) return;
        started = true;
        void synchronizeMirror();
        timers.push(setInterval(() => void synchronizeMirror(), config.mirror.intervalMs));
    } else if (config.mode === "production") {
        if (!config.mirror.enabled && !(config.dumpDatabase.enabled && config.crons?.enabled)) return;
        started = true;
        if (config.mirror.enabled) {
            void primaryTick();
            timers.push(setInterval(() => void primaryTick(), 1000));
        }
        const schedule = config.mirror.enabled ? config.mirror.backupSchedule : config.dumpDatabase.schedule;
        // One scheduler and one archive pipeline, even when both backup consumers are enabled.
        backupJob = new CronJob(schedule, () => void queuePrimaryWork(backup), null, true, "Asia/Shanghai");
        if (config.mirror.enabled && config.mirror.backupOnStartup) void queuePrimaryWork(checkStartupSnapshot);
    }
}

export function pauseMirrorService(): void {
    stopped = true;
    syncRequested = false;
    if (retryTimer) clearTimeout(retryTimer);
    for (const timer of timers) clearInterval(timer);
    timers.length = 0;
    backupJob?.stop();
}

export function stopMirrorService(): Promise<void> {
    pauseMirrorService();
    if (stopping === null) stopping = (async () => {
        // Pausing prevents producers and queued continuations from starting more work.
        // Keep the pool usable until every in-flight job has released its connections.
        await Promise.allSettled([...backgroundWork]);
        await mirrorPool.end();
    })();
    return stopping;
}
