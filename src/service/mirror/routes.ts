import { Router, Request, Response, NextFunction } from "express";
import { createHash, createPublicKey, sign, verify, randomBytes, timingSafeEqual } from "crypto";
import path from "path";
import fs from "fs/promises";
import { config } from "../../config";
import redis from "../redis/redis";
import { mirrorPool, readState, versions } from "./database";
import { loadIdentity, nodeID, signatureMessage, uuidPattern } from "./identity";
import { httpsOrigin, mirrorRequest } from "./transport";
import { isMirror, mirrorStatus } from "./status";
import { replayOperation, replayViews, schedulePublication, validOperation } from "./operations";
import { protocolVersion } from "./tables";
import { Snapshot } from "./snapshots";
import { businessSnapshotFile, businessSnapshotFormat } from "./snapshotArtifact";
import { readPage } from "./pages";
import { rateLimitMiddleware } from "../../middleware/requestRateLimit";

export async function dependenciesHealthy(): Promise<boolean> {
    try {
        await mirrorPool.query("SELECT 1 FROM public.config UNION ALL SELECT 1 FROM private.config LIMIT 1");
        if (config.redis.enabled) await redis.sendCommand(["PING"]);
        return true;
    } catch { return false; }
}
function verifiedSignature(req: Request, publicKey: string): boolean {
    const timestamp = req.get("X-Mirror-Time");
    const signature = req.get("X-Mirror-Signature");
    if (!timestamp || !/^\d{13}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp)) > 300000 || !signature || signature.length > 256) return false;
    try {
        return verify(null, Buffer.from(signatureMessage(req.method, req.originalUrl, timestamp, req.method === "GET" ? undefined : req.body)),
            publicKey, Buffer.from(signature, "base64"));
    } catch { return false; }
}
function tokenMatches(req: Request, stored: string | null): boolean {
    const token = req.get("Authorization")?.replace(/^Bearer /, "");
    if (!token || !stored) return false;
    const hash = createHash("sha256").update(token).digest();
    const expected = Buffer.from(stored, "hex");
    return expected.length === hash.length && timingSafeEqual(hash, expected);
}
async function authorize(req: Request, res: Response, next: NextFunction): Promise<void> {
    if (isMirror()) { res.sendStatus(404); return; }
    const id = req.get("X-Mirror-ID");
    if (!id || !uuidPattern.test(id)) { res.sendStatus(401); return; }
    const node = (await mirrorPool.query("SELECT * FROM private.mirror WHERE id=$1", [id])).rows[0];
    if (!node?.enabled || !node.public_key || !verifiedSignature(req, node.public_key)
        || config.mirror.requireAuth && !tokenMatches(req, node.token)) { res.sendStatus(401); return; }
    if (!node.verified_at || Date.now() - new Date(node.verified_at).getTime() > 600000) {
        res.status(403).json({ error: "Report and verify HTTPS health before synchronizing" }); return;
    }
    next();
}
const cursorPattern = /^(0|[1-9]\d{0,30})$/;
export function mirrorRouter(): Router {
    const router = Router();
    // Promise router in the parent does not wrap plain Express child routers.
    const route = (handler: (req: Request, res: Response) => Promise<unknown>) =>
        (req: Request, res: Response, next: NextFunction) => { void handler(req, res).catch(next); };
    router.get("/status", route(async (_req, res) => {
        res.json({ protocol: protocolVersion, role: isMirror() ? "mirror" : "primary", enabled: config.mirror.enabled, ...mirrorStatus,
            healthy: await dependenciesHealthy() });
    }));
    router.use((_req, res, next) => {
        if (!config.mirror.enabled) { res.status(503).json({ error: "Mirror service is disabled" }); return; }
        next();
    });
    router.get("/challenge", route(async (req, res) => {
        const nonce = req.query.nonce;
        if (typeof nonce !== "string" || !/^[a-f0-9]{64}$/.test(nonce)) return res.sendStatus(400);
        const node = await loadIdentity();
        const health = { healthy: await dependenciesHealthy(), ready: mirrorStatus.ready,
            role: isMirror() ? "mirror" : "primary", protocol: protocolVersion };
        return res.json({ id: node.id, health, signature: sign(null, Buffer.from(JSON.stringify([nonce, node.id, health])), node.privateKey).toString("base64") });
    }));
    router.get("/list", route(async (_req, res) => {
        if (!config.mirror.directoryEnabled || isMirror()) return res.sendStatus(404);
        const nodes = (await mirrorPool.query(`SELECT id,name,url,last_seen AS "lastSeen",status->>'commit' AS commit
            FROM private.mirror WHERE enabled AND verified_at>now()-interval '10 minutes'
            AND last_seen>now()-interval '15 minutes' AND status->>'ready'='true' ORDER BY name,id`)).rows;
        return res.json({ mirrors: nodes, updatedAt: new Date().toISOString() });
    }));
    router.post("/report", route(async (req, res) => {
        if (isMirror()) return res.sendStatus(404);
        const { id, name, url, publicKey, status } = req.body ?? {};
        if (typeof publicKey !== "string" || publicKey.length > 1024 || id !== nodeID(publicKey) || req.get("X-Mirror-ID") !== id
            || typeof name !== "string" || !name.trim() || name.length > 100 || !status || typeof status !== "object"
            || typeof url !== "string" || url.length > 2048 || !verifiedSignature(req, publicKey)) return res.sendStatus(400);
        if (createPublicKey(publicKey).asymmetricKeyType !== "ed25519") return res.sendStatus(400);
        const existing = (await mirrorPool.query("SELECT * FROM private.mirror WHERE id=$1", [id])).rows[0];
        if (existing && (!existing.enabled || existing.public_key && existing.public_key !== publicKey)
            || config.mirror.requireAuth && !tokenMatches(req, existing?.token)) return res.sendStatus(401);
        const origin = httpsOrigin(url);
        const nonce = randomBytes(32).toString("hex");
        const proof = await mirrorRequest(origin, `/api/mirror/challenge?nonce=${nonce}`);
        if (proof.id !== id || proof.health?.role !== "mirror" || proof.health?.protocol !== protocolVersion
            || !proof.health.healthy || !verify(null, Buffer.from(JSON.stringify([nonce, id, proof.health])), publicKey, Buffer.from(proof.signature, "base64"))) {
            return res.status(403).json({ error: "Mirror HTTPS challenge or health verification failed" });
        }
        const safeStatus = { ready: proof.health.ready === true, commit: String(status.commit ?? "unknown").slice(0, 100),
            phase: String(status.phase ?? "unknown").slice(0, 100) };
        await mirrorPool.query(`INSERT INTO private.mirror (id,name,public_key,url,verified_at,last_seen,status)
            VALUES ($1,$2,$3,$4,now(),now(),$5) ON CONFLICT (id) DO UPDATE SET name=excluded.name,
            public_key=excluded.public_key,url=excluded.url,verified_at=now(),last_seen=now(),status=excluded.status`,
        [id, name.trim(), publicKey, origin, JSON.stringify(safeStatus)]);
        return res.json({ protocol: protocolVersion, epoch: await readState("epoch", ""), versions: await versions() });
    }));
    router.use((req, res, next) => { void authorize(req, res, next).catch(next); });
    router.get("/snapshot", route(async (_req, res) => {
        const snapshot = await readState<Snapshot | null>("snapshot", null);
        if (!snapshot || snapshot.protocol !== protocolVersion || snapshot.format !== businessSnapshotFormat
            || snapshot.epoch !== await readState("epoch", "") || await readState("requiresSnapshot", false)) return res.status(503).json({ error: "No complete snapshot available yet" });
        return res.json(snapshot);
    }));
    router.get("/snapshot/:id/download", route(async (req, res) => {
        const id = req.params.id;
        if (!uuidPattern.test(id)) return res.sendStatus(400);
        const root = path.resolve(config.mirror.backupDirectory, id);
        const manifest = JSON.parse(await fs.readFile(path.join(root, "manifest.json"), "utf8")) as Snapshot;
        if (manifest.protocol !== protocolVersion || manifest.format !== businessSnapshotFormat || manifest.epoch !== await readState("epoch", "")) {
            return res.status(409).json({ error: "snapshot_required" });
        }
        return res.download(path.join(root, businessSnapshotFile), businessSnapshotFile);
    }));
    router.get("/changes", route(async (req, res) => {
        const cursor = String(req.query.cursor ?? "0");
        const offset = Number(req.query.offset ?? 0);
        if (!cursorPattern.test(cursor) || !Number.isSafeInteger(offset) || offset < 0) return res.sendStatus(400);
        const state = (await mirrorPool.query(`SELECT jsonb_object_agg(key,value) AS data FROM private.mirror_state
            WHERE key IN ('epoch','published','requiresSnapshot','logFloor')`)).rows[0].data ?? {};
        const epoch = state.epoch ?? "";
        const published = state.published ?? "0";
        if (req.query.epoch !== epoch || state.requiresSnapshot || BigInt(cursor) < BigInt(state.logFloor ?? "0")) {
            return res.status(409).json({ error: "snapshot_required" });
        }
        const highWater = String(req.query.highWater ?? published);
        if (!cursorPattern.test(highWater) || BigInt(highWater) > BigInt(published) || BigInt(cursor) > BigInt(highWater)) return res.sendStatus(400);
        try {
            return res.json({ epoch, highWater, ...await readPage(cursor, highWater, offset, config.mirror.requestMaxBytes) });
        } catch (error) {
            if (error instanceof RangeError) return res.sendStatus(400);
            throw error;
        }
    }));
    router.post("/upload", rateLimitMiddleware({ windowMs: 60000, max: 300, statusCode: 429,
        message: "Too many mirror uploads" }, undefined, "rl:mirror-upload:"), route(async (req, res) => {
        const operations = req.body?.operations;
        if (!Array.isArray(operations) || operations.length > 50) return res.sendStatus(400);
        if (req.body.viewBatch === true && operations.length && operations.every(op => validOperation(op) && op.kind === "viewedVideoSponsorTime")) {
            return res.json({ results: await replayViews(req.get("X-Mirror-ID"), operations) });
        }
        const results = [];
        for (const operation of operations) {
            const result = validOperation(operation) ? await replayOperation(req.get("X-Mirror-ID"), operation) : { status: 400, body: "Invalid mirror operation" };
            results.push({ id: operation?.id, ...result });
            if (result.status >= 500 || result.status === 429) break;
        }
        schedulePublication();
        return res.json({ results });
    }));
    router.post("/ack", route(async (req, res) => {
        const { cursor, epoch } = req.body ?? {};
        if (typeof cursor !== "string" || !cursorPattern.test(cursor) || epoch !== await readState("epoch", "")
            || BigInt(cursor) > BigInt(await readState("published", "0"))) return res.sendStatus(400);
        await mirrorPool.query("UPDATE private.mirror SET acknowledged_cursor=$1,last_seen=now() WHERE id=$2", [cursor, req.get("X-Mirror-ID")]);
        return res.json({ ok: true });
    }));
    router.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
        void error;
        void _next;
        if (!res.headersSent) res.status(503).json({ error: "Mirror operation unavailable; retry later" });
    });
    return router;
}
