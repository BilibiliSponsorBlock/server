import { randomUUID } from "crypto";
import fs from "fs/promises";
import path from "path";
import { CronJob } from "cron";
import { config } from "../../config";
import { Logger } from "../../utils/logger";
import redis from "../redis/redis";
import { mirrorPool, readState, writeState, installCapture, resetSequences, versions } from "./database";
import { loadIdentity, uuidPattern } from "./identity";
import { migrateLegacyQueue } from "./queueMigration";
import { pendingOperations, registerMirrorRuntimeHooks, replayOperation } from "./operations";
import { applyTransaction, digest, expireLog, publishChanges } from "./replication";
import { checkPgTools, createSnapshot, pgCommand, restoreSnapshot, Snapshot } from "./snapshots";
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
let primaryRunning = false;
let lastReport = 0;
let syncRequested = false;
let activeSync: Promise<void> | null = null;

async function reportMirror(): Promise<any> {
    const identity = await loadIdentity();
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

export async function initializeMirrorService(): Promise<void> {
    if (!["production", "mirror"].includes(config.mode)) return;
    if (config.readOnly) { mirrorStatus.phase = "read-only"; mirrorStatus.ready = true; return; }
    await installCapture();
    await checkPgTools();
    const identity = await loadIdentity();
    await migrateLegacyQueue(path.resolve(config.mirror.stateDirectory, "identity.json"));
    await writeState("nodeID", identity.id);
    const lastRole = await readState("lastRole", "primary");
    const replica = await readState<ReplicaState | null>("replica", null);
    if (isMirror()) {
        // A former primary may contain divergent writes absent from its old replica cursor.
        if (lastRole !== "mirror") await writeState("replica", null);
        mirrorStatus.ready = replica?.ready === true && lastRole === "mirror";
        mirrorStatus.lastSuccess = await readState<string | null>("lastSuccess", null);
        mirrorStatus.phase = mirrorStatus.ready ? "serving" : "initializing";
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
        result=r.result::jsonb,payload='',bytes=0 FROM private.mirror_operation_receipts r WHERE o.id=r.operation_id AND r.node_id=$1`, [identity.id]);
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
    let appliedAny = false;
    try {
        for (;;) {
            if (stopped) return;
            await renewReport();
            const query = new URLSearchParams({ epoch: state.epoch, cursor: state.cursor, offset: String(offset), ...(highWater ? { highWater } : {}) });
            const page = await mirrorRequest(config.mirror.primaryURL, `/api/mirror/changes?${query}`);
            if (page.epoch !== state.epoch) throw new Error("Replication epoch mismatch");
            highWater = page.highWater;
            if (!page.event) {
                if (state.cursor !== highWater) throw new Error("Missing incremental transaction");
                break;
            }
            const event = page.event;
            if (event.offset !== offset || event.nextOffset !== offset + event.chunk.length || event.nextOffset <= offset
                || BigInt(event.sequence) !== BigInt(state.cursor) + 1n) throw new Error("Invalid incremental chunk");
            if (offset === 0) {
                transaction = event.transaction;
                payloadHash = event.digest;
                await fs.writeFile(file, Buffer.from(event.chunk, "utf16le"), { mode: 0o600 });
            } else {
                if (transaction !== event.transaction || payloadHash !== event.digest) throw new Error("Incremental transaction changed");
                await fs.appendFile(file, Buffer.from(event.chunk, "utf16le"));
            }
            offset = event.nextOffset;
            if (!event.complete) continue;
            const payload = await fs.readFile(file, "utf16le");
            if (digest(payload) !== payloadHash) throw new Error("Incremental checksum mismatch");
            await applyTransaction({ sequence: event.sequence, transaction, changes: JSON.parse(payload), digest: payloadHash }, state.epoch);
            state.cursor = event.sequence;
            offset = 0;
            appliedAny = true;
        }
    } finally {
        if (appliedAny) await clearBusinessCaches();
        await fs.rm(file, { force: true });
    }
}

async function initializeReplica(): Promise<ReplicaState> {
    mirrorStatus.ready = false;
    mirrorStatus.phase = "downloading";
    const snapshot: Snapshot = await mirrorRequest(config.mirror.primaryURL, "/api/mirror/snapshot");
    if (snapshot.protocol !== protocolVersion || JSON.stringify(snapshot.versions) !== JSON.stringify(await versions())
        || !uuidPattern.test(snapshot.id) || !Number.isSafeInteger(snapshot.bytes) || snapshot.bytes <= 0) throw new Error("Incompatible snapshot");
    const directory = path.resolve(config.mirror.stateDirectory);
    const archive = path.join(directory, "incoming.dump");
    const backupFile = path.join(directory, "before-restore.dump");
    // Keep an internal rollback archive only if restore fails.
    await pgCommand("pg_dump", ["--format=custom", "--no-publications", "--no-subscriptions", `--file=${backupFile}`]);
    await renewReport();
    await mirrorRequest(config.mirror.primaryURL, `/api/mirror/snapshot/${snapshot.id}/download`, "GET", undefined, { file: archive, bytes: snapshot.bytes });
    mirrorStatus.phase = "restoring";
    await restoreSnapshot(snapshot, archive);
    await fs.rm(archive, { force: true });
    await fs.rm(backupFile, { force: true });
    await clearBusinessCaches();
    return readState<ReplicaState>("replica", null);
}

async function pullChangesWithReset(state: ReplicaState): Promise<ReplicaState> {
    try {
        await pullChanges(state);
        return state;
    } catch (error) {
        if (!(error instanceof MirrorHTTPError) || error.status !== 409) throw error;
        const resetState = await initializeReplica();
        await pullChanges(resetState);
        return resetState;
    }
}

async function runSynchronization(): Promise<void> {
    if (mirrorStatus.syncing || stopped) return;
    const lease = await mirrorPool.connect();
    let locked = false;
    try {
        locked = (await lease.query("SELECT pg_try_advisory_lock(76143005) AS locked")).rows[0].locked;
        if (!locked) return;
        mirrorStatus.syncing = true;
        const report = await reportMirror();
        if (report.protocol !== protocolVersion || JSON.stringify(report.versions) !== JSON.stringify(await versions())) throw new Error("Primary schema/protocol mismatch");
        let state = await readState<ReplicaState | null>("replica", null);
        if (!state || state.epoch !== report.epoch) state = await initializeReplica();
        mirrorStatus.phase = mirrorStatus.ready ? "serving" : "catching-up";
        // Establish an authoritative baseline before validating queued operations at the primary.
        state = await pullChangesWithReset(state);
        const operations = await pendingOperations();
        if (operations.length) {
            await renewReport();
            const upload = await mirrorRequest(config.mirror.primaryURL, "/api/mirror/upload", "POST", { operations });
            for (const result of upload.results) {
                if (!operations.some(operation => operation.id === result.id)) throw new Error("Unknown operation receipt");
                if (result.status >= 500 || result.status === 429) break;
                await mirrorPool.query("UPDATE private.mirror_outbox SET status=$1,result=$2,payload=CASE WHEN $1='rejected' THEN '' ELSE payload END,bytes=CASE WHEN $1='rejected' THEN 0 ELSE bytes END WHERE id=$3 AND status='queued'",
                    [result.status < 400 ? "accepted" : "rejected", JSON.stringify(result), result.id]);
            }
        }
        state = await pullChangesWithReset(state);
        state.ready = true;
        // Preserve the actual inclusion set advanced by applyTransaction.
        const persisted = await readState<ReplicaState>("replica", state);
        await writeState("replica", { ...persisted, ready: true });
        await reconcileOutbox();
        await mirrorRequest(config.mirror.primaryURL, "/api/mirror/ack", "POST", { epoch: state.epoch, cursor: state.cursor });
        mirrorStatus.ready = true;
        mirrorStatus.phase = "serving";
        mirrorStatus.lastSuccess = new Date().toISOString();
        await writeState("lastSuccess", mirrorStatus.lastSuccess);
        mirrorStatus.error = null;
        await reportMirror();
    } catch (error) {
        mirrorStatus.error = error instanceof MirrorHTTPError ? error.message : "Synchronization failed; check the server log";
        Logger.error(error);
    } finally {
        mirrorStatus.syncing = false;
        if (locked) await lease.query("SELECT pg_advisory_unlock(76143005)");
        lease.release();
    }
}

export function synchronizeMirror(): Promise<void> {
    if (stopped) return Promise.resolve();
    if (activeSync !== null) {
        syncRequested = true;
        return activeSync;
    }
    activeSync = runSynchronization().finally(() => {
        activeSync = null;
        if (syncRequested && !stopped) {
            syncRequested = false;
            void synchronizeMirror();
        }
    });
    return activeSync;
}

async function syncAfterWrite(): Promise<void> {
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

registerMirrorRuntimeHooks({ reportMirror, syncAfterWrite });

async function primaryTick(): Promise<void> {
    if (stopped || primaryRunning) return;
    primaryRunning = true;
    try {
        if (await readState("promotionPending", false)) {
            const identity = await loadIdentity();
            for (const operation of await pendingOperations()) {
                const result = await replayOperation(identity.id, operation);
                if (result.status >= 500 || result.status === 429) break;
                await mirrorPool.query("UPDATE private.mirror_outbox SET status=$1,result=$2,payload='',bytes=0 WHERE id=$3",
                    [result.status < 400 ? "applied" : "rejected", JSON.stringify(result), operation.id]);
            }
            if (!(await pendingOperations()).length) await writeState("promotionPending", false);
        }
        await publishChanges();
        if (await readState("requiresSnapshot", false)) await createSnapshot();
    } catch (error) { Logger.error(error); }
    finally { primaryRunning = false; }
}
export function startMirrorService(): void {
    if (config.readOnly) return;
    if (isMirror()) {
        void synchronizeMirror();
        timers.push(setInterval(() => void synchronizeMirror(), config.mirror.intervalMs));
    } else if (config.mode === "production") {
        void primaryTick();
        timers.push(setInterval(() => void primaryTick(), 1000));
        const backup = async () => {
            try { await publishChanges(); await createSnapshot(); await expireLog(); }
            catch (error) { Logger.error(error); }
        };
        backupJob = new CronJob(config.mirror.backupSchedule, () => void backup(), null, true, "Asia/Shanghai");
        void (async () => {
            const snapshot = await readState<Snapshot | null>("snapshot", null);
            let valid = snapshot?.epoch === await readState("epoch", "")
                && JSON.stringify(snapshot?.versions) === JSON.stringify(await versions());
            if (valid) {
                try { await fs.access(path.resolve(config.mirror.backupDirectory, snapshot.id, "business.dump")); }
                catch { valid = false; }
            }
            if (!valid) await backup();
        })().catch(error => Logger.error(error));
    }
}
export async function stopMirrorService(): Promise<void> {
    stopped = true;
    for (const timer of timers) clearInterval(timer);
    backupJob?.stop();
    await mirrorPool.end();
}
