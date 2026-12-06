import { createHash } from "crypto";
import { Request, Response } from "express";
import { config } from "../config";
import { ContentLabelCategory, ContentLabelTargetType, isContentLabelCategory, supportsContentLabelTarget } from "../config/contentLabelDefinitions";
import { ContentLabelError, getActiveContentLabelPage, getActiveContentLabels, getContentLabelCategories, getContentLabelFeedSnapshot, isValidContentLabelUid, parseContentLabelSubmission, submitLabels, voteForContentLabel } from "../service/contentLabels/contentLabelService";
import { IPAddress } from "../types/segments.model";
import { getIP } from "../utils/getIP";
import { hasUnknownFields } from "../utils/validateRequestFields";
import { validate as isBilibiliVideoID } from "../service/validate/bilibiliID";

const MAX_BATCH_SIZE = 100;
const MAX_PAGE_SIZE = 250;

function sendError(res: Response, error: unknown): Response {
    if (error instanceof ContentLabelError) return res.status(error.statusCode).json({ error: error.message });
    return res.sendStatus(500);
}

function etagFor(value: unknown): string {
    return `"content-labels-${createHash("sha256").update(JSON.stringify(value)).digest("hex")}"`;
}

function sendCacheableJson(req: Request, res: Response, value: unknown): Response {
    const etag = etagFor(value);
    res.set("ETag", etag).set("Cache-Control", "public, max-age=0, s-maxage=60, must-revalidate");
    const requestedEtags = (req.get("If-None-Match") ?? "").split(",").map((tag) => tag.trim());
    if (requestedEtags.includes(etag) || requestedEtags.includes("*")) return res.status(304).end();
    return res.json(value);
}

function parseTargetType(value: unknown): ContentLabelTargetType | null {
    return value === "video" || value === "uploader" ? value : null;
}

function parseTargetID(targetType: ContentLabelTargetType, id: string): string | null {
    if (targetType === "video") return isBilibiliVideoID(id) ? id : null;
    return isValidContentLabelUid(id) ? id : null;
}

function parseVote(value: unknown): -1 | 0 | 1 | null {
    const normalized = typeof value === "string" && /^-?\d+$/.test(value) ? Number(value) : value;
    return normalized === -1 || normalized === 0 || normalized === 1 ? normalized : null;
}

interface FeedCursor {
    v: 1;
    targetType: ContentLabelTargetType;
    category: ContentLabelCategory;
    snapshot: number;
    after: string;
}

function decodeCursor(cursor: string, targetType: ContentLabelTargetType, category: ContentLabelCategory): FeedCursor | null {
    try {
        const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as Partial<FeedCursor>;
        if (value.v !== 1 || value.targetType !== targetType || value.category !== category
            || !Number.isSafeInteger(value.snapshot) || typeof value.after !== "string") return null;
        return value as FeedCursor;
    } catch {
        return null;
    }
}

export function getContentLabelCategoryList(req: Request, res: Response): Response {
    return sendCacheableJson(req, res, {
        apiVersion: 1,
        enabled: config.contentLabels.enabled,
        categories: getContentLabelCategories(),
    });
}

export async function getContentLabels(req: Request, res: Response): Promise<Response> {
    if (hasUnknownFields(req.query, ["targetType", "ids"])) return res.status(400).json({ error: "Unknown query parameter." });
    if (!config.contentLabels.enabled) return res.sendStatus(503);

    const targetType = parseTargetType(req.query.targetType);
    if (!targetType || typeof req.query.ids !== "string") return res.status(400).json({ error: "targetType and comma-separated ids are required." });
    const ids = [...new Set(req.query.ids.split(",").map((id) => id.trim()))];
    if (ids.length === 0 || ids.length > MAX_BATCH_SIZE || ids.some((id) => !parseTargetID(targetType, id))) {
        return res.status(400).json({ error: `ids must contain 1 to ${MAX_BATCH_SIZE} valid identifiers.` });
    }
    try {
        const labels = await getActiveContentLabels(targetType, ids);
        return sendCacheableJson(req, res, { apiVersion: 1, labels: labels.map(toPublicLabel) });
    } catch (error) {
        return sendError(res, error);
    }
}

export async function getContentLabelFeed(req: Request, res: Response): Promise<Response> {
    if (hasUnknownFields(req.query, ["targetType", "category", "limit", "cursor"])) {
        return res.status(400).json({ error: "Unknown query parameter." });
    }
    if (!config.contentLabels.enabled) return res.sendStatus(503);
    const targetType = parseTargetType(req.query.targetType);
    const category = typeof req.query.category === "string" && isContentLabelCategory(req.query.category)
        ? req.query.category : null;
    if (!targetType || !category || !supportsContentLabelTarget(category, targetType)) {
        return res.status(400).json({ error: "A supported targetType and category are required." });
    }

    const rawLimit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_PAGE_SIZE) {
        return res.status(400).json({ error: `limit must be between 1 and ${MAX_PAGE_SIZE}.` });
    }
    try {
        let cursor: FeedCursor;
        if (req.query.cursor !== undefined) {
            if (typeof req.query.cursor !== "string" || req.query.cursor.length > 2048
                || !(cursor = decodeCursor(req.query.cursor, targetType, category))) {
                return res.status(400).json({ error: "Invalid cursor." });
            }
        } else {
            cursor = { v: 1, targetType, category, snapshot: await getContentLabelFeedSnapshot(targetType, category), after: "" };
        }
        const rows = await getActiveContentLabelPage(targetType, category, cursor.snapshot, cursor.after, rawLimit + 1);
        const hasMore = rows.length > rawLimit;
        const page = rows.slice(0, rawLimit);
        const nextCursor = hasMore && page.length > 0
            ? Buffer.from(JSON.stringify({ ...cursor, after: page[page.length - 1].targetID })).toString("base64url")
            : null;
        return sendCacheableJson(req, res, {
            apiVersion: 1,
            targetType,
            category,
            snapshot: cursor.snapshot,
            labels: page.map(toPublicLabel),
            nextCursor,
        });
    } catch (error) {
        return sendError(res, error);
    }
}

export async function postContentLabels(req: Request, res: Response): Promise<Response> {
    res.set("Cache-Control", "no-store");
    if (hasUnknownFields(req.body, ["userID", "video", "uploader"])) return res.status(400).json({ error: "Unknown request field." });
    if (req.body?.video !== undefined && hasUnknownFields(req.body.video, ["videoID", "categories"])) {
        return res.status(400).json({ error: "Unknown video field." });
    }
    if (req.body?.uploader !== undefined && hasUnknownFields(req.body.uploader, ["uid", "categories", "evidenceVideoIDs"])) {
        return res.status(400).json({ error: "Unknown uploader field." });
    }
    try {
        const input = parseContentLabelSubmission(req.body);
        const labels = await submitLabels(input, getIP(req) as IPAddress);
        return res.status(200).json({ apiVersion: 1, labels: labels.map(toPublicLabel) });
    } catch (error) {
        return sendError(res, error);
    }
}

export async function postContentLabelVote(req: Request, res: Response): Promise<Response> {
    res.set("Cache-Control", "no-store");
    if (hasUnknownFields(req.body, ["targetType", "targetID", "category", "userID", "vote"])) {
        return res.status(400).json({ error: "Unknown request field." });
    }
    const targetType = parseTargetType(req.body?.targetType);
    const targetID = targetType && typeof req.body?.targetID === "string" ? parseTargetID(targetType, req.body.targetID) : null;
    const category = typeof req.body?.category === "string" && isContentLabelCategory(req.body.category)
        && targetType && supportsContentLabelTarget(req.body.category, targetType) ? req.body.category as ContentLabelCategory : null;
    const vote = parseVote(req.body?.vote);
    if (!targetType || !targetID || !category || vote === null || typeof req.body?.userID !== "string") {
        return res.status(400).json({ error: "targetType, targetID, category, userID, and vote (-1, 0, or 1) are required." });
    }
    try {
        const label = await voteForContentLabel(targetType, targetID, category, req.body.userID, getIP(req), vote);
        if (!label) return res.sendStatus(404);
        return res.status(200).json({ apiVersion: 1, label: toPublicLabel(label) });
    } catch (error) {
        return sendError(res, error);
    }
}

function toPublicLabel(label: {
    targetType: ContentLabelTargetType;
    targetID: string;
    category: ContentLabelCategory;
    positiveVotes: number;
    negativeVotes: number;
    state: string;
    source: string;
    sourceRef: string;
    createdAt: number;
    updatedAt: number;
    evidenceVideoIDs: string[];
    evidenceCount: number;
}) {
    return {
        targetType: label.targetType,
        targetID: label.targetID,
        category: label.category,
        positiveVotes: Number(label.positiveVotes),
        negativeVotes: Number(label.negativeVotes),
        score: Number(label.positiveVotes) - Number(label.negativeVotes),
        state: label.state,
        source: label.source,
        sourceRef: label.sourceRef || null,
        createdAt: Number(label.createdAt),
        updatedAt: Number(label.updatedAt),
        evidenceVideoIDs: label.evidenceVideoIDs,
        evidenceCount: Number(label.evidenceCount),
    };
}
