import { randomUUID } from "crypto";
import { Request, RequestHandler, Response } from "express";
import { Client, PoolClient, types } from "pg";
import { config } from "../../config";
import { operationContext, OperationContext } from "../../databases/operationContext";
import { getIP } from "../../utils/getIP";
import { postSkipSegments } from "../../routes/postSkipSegments";
import { getUserID, voteOnSponsorTime } from "../../routes/voteOnSponsorTime";
import { rateLimitMiddleware } from "../../middleware/requestRateLimit";
import { setUsername } from "../../routes/setUsername";
import { viewedVideoSponsorTime } from "../../routes/viewedVideoSponsorTime";
import { postPortVideo } from "../../routes/postPortVideo";
import { voteOnPortVideo } from "../../routes/voteOnPortVideo";
import { updatePortedSegments } from "../../routes/getPortVideo";
import { inTransaction, mirrorPool } from "./database";
import { uuidPattern } from "./identity";
import { digest } from "./replication";
import { businessReady, isMirror } from "./status";
import { MirrorHTTPError, mirrorRequest } from "./transport";
import { Batch } from "../statistics/batch";
import { UserID } from "../../types/user.model";
import { invalidateViews, writeViewBatch } from "../segment/segmentDailyStats";
import { withTransaction } from "../../databases/transaction";
import { Logger } from "../../utils/logger";

interface MirrorRuntimeHooks {
    reportMirror: () => Promise<unknown>;
    syncAfterWrite: () => Promise<void>;
    publishSoon: () => void;
}
let runtimeHooks: MirrorRuntimeHooks | null = null;
export function registerMirrorRuntimeHooks(hooks: MirrorRuntimeHooks): void {
    runtimeHooks = hooks;
}

export function schedulePublication(): void {
    runtimeHooks?.publishSoon();
}

const handlers = { skipSegments: postSkipSegments, voteOnSponsorTime, setUsername,
    viewedVideoSponsorTime, portVideo: postPortVideo, votePort: voteOnPortVideo, updatePortedSegments };
const routeKinds = new Map(Object.keys(handlers).map(kind => [kind.toLowerCase(), kind as keyof typeof handlers]));
const hasOwn = (value: object, key: PropertyKey): boolean => Object.prototype.hasOwnProperty.call(value, key);
export interface QueuedOperation {
    id: string;
    kind: keyof typeof handlers;
    receivedAt: number;
    query: Record<string, any>;
    body: Record<string, any>;
    ip: string;
    userAgent: string;
}
export interface OperationResult { status: number; body: any }
const replayLimits = new Map<string, RequestHandler>();

function replayLimit(kind: QueuedOperation["kind"]): RequestHandler | undefined {
    if (!config.redisRateLimit || operationContext.getStore()?.simulation) return;
    const settings = kind === "voteOnSponsorTime" ? config.rateLimit?.vote
        : kind === "viewedVideoSponsorTime" ? config.rateLimit?.view : undefined;
    if (!settings) return;
    const key = `${kind}:${JSON.stringify(settings)}`;
    if (!replayLimits.has(key)) replayLimits.set(key, rateLimitMiddleware(settings, kind === "voteOnSponsorTime" ? getUserID : undefined));
    return replayLimits.get(key);
}

/** Business code expects numeric columns as numbers; replication itself retains lossless strings. */
function applicationClient(client: PoolClient): Pick<Client, "query"> {
    return { query: ((text: string, values?: unknown[]) => client.query({ text, values,
        types: { getTypeParser: types.getTypeParser } })) as Client["query"] };
}

async function execute(operation: QueuedOperation): Promise<OperationResult> {
    let status = 200;
    let body: unknown = "";
    let sent = false;
    let finishLimit: (() => void) | undefined;
    const request = { query: operation.query, body: operation.body, headers: {
        "user-agent": operation.userAgent, "x-forwarded-for": operation.ip,
    }, socket: { remoteAddress: operation.ip },
    get: (name: string) => name.toLowerCase() === "user-agent" ? operation.userAgent : undefined } as unknown as Request;
    const response = {
        status(code: number) { status = code; return this; },
        send(value: unknown = "") { body = value; sent = true; finishLimit?.(); return this; },
        json(value: unknown) { body = value; sent = true; finishLimit?.(); return this; },
        sendStatus(code: number) { status = code; body = ""; sent = true; finishLimit?.(); return this; },
        setHeader() { return this; }, set() { return this; },
    } as unknown as Response;
    // Replayed votes/views use the same per-client limits as direct primary requests.
    const limit = replayLimit(operation.kind);
    if (limit) {
        await new Promise<void>((resolve, reject) => {
            finishLimit = resolve;
            limit(request, response, error => error ? reject(error) : resolve());
        });
        finishLimit = undefined;
        if (sent) return { status, body };
    }
    await handlers[operation.kind](request, response);
    if (!sent) throw new Error("Operation did not return a response");
    return { status, body };
}

export function validOperation(operation: any): operation is QueuedOperation {
    return operation && uuidPattern.test(operation.id) && hasOwn(handlers, operation.kind)
        && Number.isSafeInteger(operation.receivedAt) && operation.receivedAt <= Date.now() + 300000
        && operation.receivedAt >= Date.now() - 30 * 86400000
        && operation.query && typeof operation.query === "object" && !Array.isArray(operation.query)
        && operation.body && typeof operation.body === "object" && !Array.isArray(operation.body)
        && !hasOwn(operation.query, "adminUserID") && !hasOwn(operation.body, "adminUserID")
        && typeof operation.ip === "string" && operation.ip.length <= 64
        && typeof operation.userAgent === "string" && operation.userAgent.length <= 1024;
}

export async function replayOperation(nodeID: string, operation: QueuedOperation): Promise<OperationResult> {
    if (!validOperation(operation)) return { status: 400, body: "Invalid mirror operation" };
    const hash = digest(JSON.stringify(operation));
    const effects: (() => Promise<unknown>)[] = [];
    const result = await inTransaction(async client => {
        // Per-node ordering and receipt insertion serialize duplicate deliveries, including across workers.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [nodeID]);
        const receipt = (await client.query(`SELECT digest,result FROM private.mirror_operation_receipts
            WHERE node_id=$1 AND operation_id=$2
            UNION ALL SELECT digest,result FROM private.statistics_view_receipts WHERE node_id=$1 AND operation_id=$2`, [nodeID, operation.id])).rows[0];
        if (receipt) {
            if (receipt.digest !== hash) return { status: 409, body: "Operation ID payload mismatch" };
            return JSON.parse(receipt.result);
        }
        const context: OperationContext = { client: applicationClient(client), receivedAt: operation.receivedAt, active: true, afterCommit: effects };
        await client.query("SAVEPOINT mirror_business");
        let outcome: OperationResult;
        try { outcome = await operationContext.run(context, () => execute(operation)); }
        finally { context.active = false; }
        if (outcome.status >= 400) {
            await client.query("ROLLBACK TO SAVEPOINT mirror_business");
            effects.length = 0;
        }
        if (outcome.status >= 500 || outcome.status === 429) return outcome;
        await client.query("INSERT INTO private.mirror_operation_receipts (node_id,operation_id,digest,result) VALUES ($1,$2,$3,$4)",
            [nodeID, operation.id, hash, JSON.stringify(outcome)]);
        return outcome;
    });
    await Promise.allSettled(effects.map(effect => operationContext.run(undefined, effect)));
    return result;
}

/** Preserve validation, limiter and per-operation receipts while committing the counters once. */
export async function replayViews(nodeID: string, operations: QueuedOperation[]) {
    const affected = new Set<UserID>();
    const output = await inTransaction(async client => {
        await client.query("SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='2s'");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [nodeID]);
        const found = await client.query(`SELECT operation_id,digest,result FROM private.statistics_view_receipts
            WHERE node_id=$1 AND operation_id=ANY($2::uuid[])
            UNION ALL SELECT operation_id,digest,result FROM private.mirror_operation_receipts
            WHERE node_id=$1 AND operation_id=ANY($2::uuid[])`, [nodeID, operations.map(op => op.id)]);
        const known = new Map(found.rows.map(r => [r.operation_id, r]));
        const context: OperationContext = { client: applicationClient(client), active: true, receivedAt: 0, views: [], afterCommit: [] };
        const results = [];
        const receipts: string[][] = [];
        try {
            for (const op of operations) {
                if (op.kind !== "viewedVideoSponsorTime" || !validOperation(op)) throw new Error("Invalid view batch");
                const hash = digest(JSON.stringify(op));
                const old = known.get(op.id);
                context.receivedAt = op.receivedAt;
                const result: OperationResult = old ? old.digest === hash ? JSON.parse(old.result)
                    : { status: 409, body: "Operation ID payload mismatch" } : await operationContext.run(context, () => execute(op));
                results.push({ id: op.id, ...result });
                if (old || result.status >= 500 || result.status === 429) continue;
                const encoded = JSON.stringify(result);
                known.set(op.id, { digest: hash, result: encoded });
                receipts.push([op.id, hash, encoded]);
            }
            await operationContext.run(context, () => withTransaction(connection => writeViewBatch(connection, context.views, affected)));
            if (receipts.length) await client.query(`INSERT INTO private.statistics_view_receipts(node_id,operation_id,digest,result)
                SELECT $1, * FROM unnest($2::uuid[],$3::text[],$4::text[])`, [nodeID, ...receipts[0].map((_, i) => receipts.map(r => r[i]))]);
            return results;
        } finally { context.active = false; }
    });
    invalidateViews(affected);
    return output;
}

export async function enqueueOperation(operation: QueuedOperation): Promise<OperationResult> {
    const client = await mirrorPool.connect();
    let result: OperationResult;
    try {
        await client.query("BEGIN");
        const context: OperationContext = { client: applicationClient(client), receivedAt: operation.receivedAt, active: true, simulation: true, afterCommit: [] };
        try { result = await operationContext.run(context, async () => {
            // Validate votes against a pending submission without exposing that submission to readers.
            const uuid = operation.query.UUID ?? operation.body.UUID;
            if (typeof uuid === "string") {
                const dependencies = (await client.query(`SELECT payload,result FROM private.mirror_outbox
                    WHERE status IN ('queued','accepted') AND (result->'body' @> $1::jsonb OR result->'body' @> $2::jsonb)
                    ORDER BY position`, [JSON.stringify([{ UUID: uuid }]), JSON.stringify({ UUID: uuid })])).rows;
                for (const dependency of dependencies) {
                    await execute(JSON.parse(dependency.payload) as QueuedOperation);
                }
            }
            return execute(operation);
        }); }
        finally { context.active = false; }
    } finally {
        await client.query("ROLLBACK");
        client.release();
    }
    if (result.status >= 400) return result;
    const payload = JSON.stringify(operation);
    await inTransaction(async connection => {
        await connection.query("SELECT pg_advisory_xact_lock(76143004)");
        const size = BigInt((await connection.query("SELECT COALESCE(sum(bytes),0)::text AS bytes FROM private.mirror_outbox WHERE status IN ('queued','accepted')")).rows[0].bytes);
        if (size + BigInt(Buffer.byteLength(payload)) > BigInt(config.mirror.queueMaxBytes)) throw new Error("Mirror outbox is full");
        await connection.query("INSERT INTO private.mirror_outbox (id,payload,bytes,result) VALUES ($1,$2,$3,$4)",
            [operation.id, payload, Buffer.byteLength(payload), JSON.stringify(result)]);
    });
    return result;
}

export async function pendingOperations(): Promise<QueuedOperation[]> {
    const rows = (await mirrorPool.query("SELECT id,payload FROM private.mirror_outbox WHERE status='queued' ORDER BY position LIMIT 50")).rows;
    const result: QueuedOperation[] = [];
    let bytes = 2;
    for (const row of rows) {
        const operation = JSON.parse(row.payload) as QueuedOperation;
        if (operation.receivedAt < Date.now() - 30 * 86400000) {
            await mirrorPool.query("UPDATE private.mirror_outbox SET status='rejected',payload='',bytes=0,result=$1 WHERE id=$2",
                [JSON.stringify({ status: 400, body: "Operation exceeded the 30 day replay window" }), row.id]);
            continue;
        }
        const length = Buffer.byteLength(JSON.stringify(operation)) + 1;
        if (bytes + length > config.mirror.requestMaxBytes && result.length) break;
        result.push(operation);
        bytes += length;
    }
    return result;
}

async function uploadOperations(operations: QueuedOperation[]) {
    if (!config.mirror.primaryURL) throw new Error("Mirror primary URL is not configured");
    const uploadBody = { operations, viewBatch: operations.every(op => op.kind === "viewedVideoSponsorTime") };
    let upload: any;
    try {
        upload = await mirrorRequest(config.mirror.primaryURL, "/api/mirror/upload", "POST", uploadBody);
    } catch (error) {
        if (error instanceof MirrorHTTPError && error.status === 403 && runtimeHooks) {
            await runtimeHooks.reportMirror();
            upload = await mirrorRequest(config.mirror.primaryURL, "/api/mirror/upload", "POST", uploadBody);
        } else {
            throw error;
        }
    }
    return upload?.results;
}

export const forwardedViews = new Batch<QueuedOperation, OperationResult>(config.statistics.flushIntervalMs, 50,
    config.statistics.maxPendingEvents, async operations => {
        const results = [];
        for (let start = 0; start < operations.length;) {
            let end = start;
            let bytes = 40;
            while (end < operations.length) {
                bytes += Buffer.byteLength(JSON.stringify(operations[end])) + 1;
                if (bytes > config.mirror.requestMaxBytes) break;
                end++;
            }
            if (end === start) throw new Error("View exceeds request limit");
            const page = await uploadOperations(operations.slice(start, end));
            if (!Array.isArray(page) || page.length !== end - start) throw new Error("Incomplete upload");
            results.push(...page);
            start = end;
        }
        return results;
    });

export async function forwardOperation(operation: QueuedOperation): Promise<OperationResult> {
    const view = operation.kind === "viewedVideoSponsorTime";
    const result = view ? await forwardedViews.push(operation) : (await uploadOperations([operation]))?.[0];
    if (!result || result.id !== operation.id || typeof result.status !== "number") {
        throw new Error("Invalid mirror upload receipt");
    }
    if (result.status >= 500) {
        throw new Error(`Primary write failed: HTTP ${result.status}`);
    }
    if (!view && result.status < 400 && runtimeHooks) {
        await runtimeHooks.syncAfterWrite().catch(error => Logger.error(error));
    }
    return { status: result.status, body: result.body };
}

const forwardWrite = async (req: Request, res: Response, next: () => void): Promise<void> => {
    if (!isMirror()) return next();
    if (!businessReady()) { res.status(503).json({ error: "Mirror is initializing" }); return; }
    // Match Express's case-insensitive routes and optional trailing slash.
    const kind = routeKinds.get(req.path.replace(/^\/api\//i, "").replace(/\/+$/, "").toLowerCase());
    const isWrite = req.method !== "GET" && req.method !== "HEAD"
        || ["voteOnSponsorTime", "viewedVideoSponsorTime"].includes(kind);
    if (!isWrite) return next();
    if (req.method !== "POST" && !(req.method === "GET" && ["voteOnSponsorTime", "viewedVideoSponsorTime"].includes(kind))) {
        res.sendStatus(405); return;
    }
    if (!hasOwn(handlers, kind)) { res.status(403).json({ error: "This operation is available on the primary only" }); return; }
    if (config.readOnly) { res.sendStatus(403); return; }
    if (req.query.adminUserID !== undefined || req.body?.adminUserID !== undefined) { res.sendStatus(403); return; }
    const operation: QueuedOperation = { id: randomUUID(), kind, receivedAt: Date.now(), query: req.query,
        body: req.body ?? {}, ip: getIP(req), userAgent: req.get("user-agent")?.slice(0, 1024) ?? "" };
    if (Buffer.byteLength(JSON.stringify(operation)) + 64 > config.mirror.requestMaxBytes) {
        res.sendStatus(413); return;
    }
    try {
        const result = await forwardOperation(operation);
        if (result.status < 400) res.set({ "X-Mirror-Write-Status": "forwarded", "X-Mirror-Operation-ID": operation.id });
        res.status(result.status).send(result.body);
    } catch { res.status(503).json({ error: "Primary write could not be confirmed" }); }
};
export const mirrorWriteMiddleware: RequestHandler = (req, res, next) => { void forwardWrite(req, res, next).catch(next); };
