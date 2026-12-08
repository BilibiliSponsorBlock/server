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
import { decryptOperation, encryptOperation, loadIdentity, uuidPattern } from "./identity";
import { digest } from "./replication";
import { businessReady, isMirror } from "./status";
import { MirrorHTTPError, mirrorRequest } from "./transport";
import { Logger } from "../../utils/logger";

interface MirrorRuntimeHooks {
    reportMirror: () => Promise<unknown>;
    syncAfterWrite: () => Promise<void>;
}
let runtimeHooks: MirrorRuntimeHooks | null = null;
export function registerMirrorRuntimeHooks(hooks: MirrorRuntimeHooks): void {
    runtimeHooks = hooks;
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
            WHERE node_id=$1 AND operation_id=$2`, [nodeID, operation.id])).rows[0];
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

export async function enqueueOperation(operation: QueuedOperation): Promise<OperationResult> {
    const identity = await loadIdentity();
    const client = await mirrorPool.connect();
    let result: OperationResult;
    try {
        await client.query("BEGIN");
        const context: OperationContext = { client: applicationClient(client), receivedAt: operation.receivedAt, active: true, simulation: true, afterCommit: [] };
        try { result = await operationContext.run(context, async () => {
            // Validate votes against a pending submission without exposing that submission to readers.
            const uuid = operation.query.UUID ?? operation.body.UUID;
            if (typeof uuid === "string") {
                const dependencies = (await client.query(`SELECT encrypted,result FROM private.mirror_outbox
                    WHERE status IN ('queued','accepted') AND (result->'body' @> $1::jsonb OR result->'body' @> $2::jsonb)
                    ORDER BY position`, [JSON.stringify([{ UUID: uuid }]), JSON.stringify({ UUID: uuid })])).rows;
                for (const dependency of dependencies) {
                    await execute(decryptOperation(dependency.encrypted, identity.encryptionKey) as QueuedOperation);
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
    const encrypted = encryptOperation(operation, identity.encryptionKey);
    await inTransaction(async connection => {
        await connection.query("SELECT pg_advisory_xact_lock(76143004)");
        const size = BigInt((await connection.query("SELECT COALESCE(sum(bytes),0)::text AS bytes FROM private.mirror_outbox WHERE status IN ('queued','accepted')")).rows[0].bytes);
        if (size + BigInt(Buffer.byteLength(encrypted)) > BigInt(config.mirror.queueMaxBytes)) throw new Error("Mirror outbox is full");
        await connection.query("INSERT INTO private.mirror_outbox (id,encrypted,bytes,result) VALUES ($1,$2,$3,$4)",
            [operation.id, encrypted, Buffer.byteLength(encrypted), JSON.stringify(result)]);
    });
    return result;
}

export async function pendingOperations(): Promise<QueuedOperation[]> {
    const identity = await loadIdentity();
    const rows = (await mirrorPool.query("SELECT id,encrypted FROM private.mirror_outbox WHERE status='queued' ORDER BY position LIMIT 50")).rows;
    const result: QueuedOperation[] = [];
    let bytes = 2;
    for (const row of rows) {
        const operation = decryptOperation(row.encrypted, identity.encryptionKey) as QueuedOperation;
        if (operation.receivedAt < Date.now() - 30 * 86400000) {
            await mirrorPool.query("UPDATE private.mirror_outbox SET status='rejected',encrypted='',result=$1 WHERE id=$2",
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

export async function forwardOperation(operation: QueuedOperation): Promise<OperationResult> {
    if (!config.mirror.primaryURL) throw new Error("Mirror primary URL is not configured");
    let upload: any;
    try {
        upload = await mirrorRequest(config.mirror.primaryURL, "/api/mirror/upload", "POST", { operations: [operation] });
    } catch (error) {
        if (error instanceof MirrorHTTPError && error.status === 403 && runtimeHooks) {
            await runtimeHooks.reportMirror();
            upload = await mirrorRequest(config.mirror.primaryURL, "/api/mirror/upload", "POST", { operations: [operation] });
        } else {
            throw error;
        }
    }
    const result = upload?.results?.[0];
    if (!result || result.id !== operation.id || typeof result.status !== "number") {
        throw new Error("Invalid mirror upload receipt");
    }
    if (result.status >= 500) {
        throw new Error(`Primary write failed: HTTP ${result.status}`);
    }
    if (result.status < 400 && runtimeHooks) {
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
    } catch { res.status(503).json({ error: "Primary server is unavailable; write was not applied" }); }
};
export const mirrorWriteMiddleware: RequestHandler = (req, res, next) => { void forwardWrite(req, res, next).catch(next); };
