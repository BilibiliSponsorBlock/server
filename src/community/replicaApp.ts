import express, { Request } from "express";
import { CATEGORY_DEFINITIONS } from "../config/categoryDefinitions";
import { ReplicaStore } from "./replicaStore";
import { parseDirectory } from "./directory";
import { SignedDocument, sha256, verifyDocument } from "./signing";
import { supportedActions } from "./snapshot";

export interface DirectorySource { document: SignedDocument; publicKey: string }

function filterValues(req: Request, singular: string, plural: string, defaults: readonly string[]): string[] {
    const one = req.query[singular];
    const many = req.query[plural];
    if (one !== undefined && many !== undefined) throw new Error("Conflicting filters");
    const values: unknown = many === undefined ? (one === undefined ? defaults : [one])
        : typeof many === "string" ? JSON.parse(many) : null;
    if (!Array.isArray(values) || !values.length || values.some(value => typeof value !== "string" || !defaults.includes(value))) {
        throw new Error("Unsupported category or action filter");
    }
    return values;
}

function validateQuery(req: Request, direct: boolean): void {
    const allowed = ["category", "categories", "actionType", "actionTypes", "service", ...(direct ? ["videoID", "cid"] : [])];
    if (Object.keys(req.query).some(key => !allowed.includes(key))
        || (req.query.service !== undefined && req.query.service !== "YouTube")) throw new Error("Unsupported query");
}

/** Standalone public API: never forwards credentials or writes to a different server. */
export function createReplicaApp(store: ReplicaStore, nodeId: string, directory?: DirectorySource) {
    const app = express();
    app.disable("x-powered-by");
    app.use((req, res, next) => {
        res.set("Access-Control-Allow-Origin", "*");
        res.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
        res.set("Access-Control-Allow-Headers", "Content-Type, X-EXT-VERSION, X-SKIP-CACHE, Cache-Control, If-None-Match");
        res.set("Access-Control-Expose-Headers", "ETag, X-Snapshot-Version");
        res.set("Cache-Control", "no-store");
        if (req.method === "OPTIONS") { res.sendStatus(204); return; }
        if (!["GET", "HEAD"].includes(req.method)) {
            res.set("Allow", "GET, HEAD, OPTIONS").status(405).json({ error: "read_only", message: "This node accepts public reads only." });
            return;
        }
        next();
    });
    app.get("/api/ready", (_req, res) => res.sendStatus(store.current ? 200 : 503));
    app.get("/api/capabilities", (_req, res) => res.json({
        apiVersion: 1, nodeId, role: "replica", readOnly: true, writePolicy: "disabled", dataSource: "signed-snapshot",
        datasetId: store.settings.datasetId, dataReady: !!store.current,
        snapshotVersion: store.current?.manifest.version ?? null,
        snapshotCreatedAt: store.current?.manifest.createdAt ?? null,
        syncHealthy: !store.lastError,
        endpoints: ["/api/skipSegments", "/api/skipSegments/:prefix", "/api/videoLabels/:prefix", "/api/peers"],
        cidReplacement: { reporting: false },
    }));
    app.get("/api/peers", (_req, res) => {
        if (!directory) { res.sendStatus(404); return; }
        try {
            parseDirectory(verifyDocument(directory.document, directory.publicKey));
            res.json(directory.document);
        } catch { res.status(503).json({ error: "directory_unavailable" }); }
    });
    app.get(["/api/skipSegments", "/api/skipSegments/:prefix"], (req, res) => {
        const snapshot = store.current;
        if (!snapshot) { res.status(503).json({ error: "snapshot_unavailable" }); return; }
        try {
            const direct = req.params.prefix === undefined;
            validateQuery(req, direct);
            const categories = filterValues(req, "category", "categories", Object.keys(CATEGORY_DEFINITIONS));
            const actions = filterValues(req, "actionType", "actionTypes", supportedActions);
            if (direct && (typeof req.query.videoID !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(req.query.videoID))) {
                throw new Error("Invalid videoID");
            }
            const cid = req.query.cid;
            if (cid !== undefined && (typeof cid !== "string" || !/^\d{1,32}$/.test(cid))) throw new Error("Invalid CID");
            const prefix = direct ? sha256(req.query.videoID as string).slice(0, 4) : req.params.prefix.toLowerCase();
            if (!/^[a-f0-9]{4,32}$/.test(prefix)) throw new Error("Invalid hash prefix");
            const result = snapshot.query(prefix, categories, actions, cid as string | undefined);
            res.set("X-Snapshot-Version", String(snapshot.manifest.version));
            res.set("Cache-Control", "public, max-age=60");
            res.json(direct ? result.find(video => video.videoID === req.query.videoID)?.segments ?? [] : result);
        } catch { res.status(400).json({ error: "invalid_query" }); }
    });
    app.get("/api/videoLabels/:prefix", (req, res) => {
        const snapshot = store.current;
        if (!snapshot) { res.status(503).json({ error: "snapshot_unavailable" }); return; }
        const prefix = req.params.prefix.toLowerCase();
        if (!/^[a-f0-9]{4,32}$/.test(prefix) || Object.keys(req.query).some(key => key !== "service")
            || (req.query.service !== undefined && req.query.service !== "YouTube")) { res.sendStatus(400); return; }
        const result = [];
        for (const [videoID, segments] of snapshot.byHash.get(prefix.slice(0, 4)) ?? []) {
            if (!sha256(videoID).startsWith(prefix)) continue;
            const pages = new Map<string, typeof segments>();
            for (const segment of segments.filter(item => item.actionType === "full")) {
                const page = pages.get(segment.cid) ?? [];
                page.push(segment);
                pages.set(segment.cid, page);
            }
            const labels = [...pages.values()].map(page => {
                page.sort((a, b) => Number(b.locked) - Number(a.locked) ||
                    labelPriority(a.category) - labelPriority(b.category));
                return { cid: page[0].cid, category: page[0].category };
            });
            if (labels.length) result.push({ videoID, segments: labels });
        }
        res.set("Cache-Control", "public, max-age=60");
        res.set("X-Snapshot-Version", String(snapshot.manifest.version));
        res.json(result);
    });
    // Includes legacy GET mutation endpoints: they must never succeed on a replica.
    app.use((_req, res) => res.status(404).json({ error: "unsupported_endpoint" }));
    return app;
}

function labelPriority(category: string): number {
    const definition = CATEGORY_DEFINITIONS[category as keyof typeof CATEGORY_DEFINITIONS];
    return "fullVideoPriority" in definition ? definition.fullVideoPriority : Number.MAX_SAFE_INTEGER;
}
