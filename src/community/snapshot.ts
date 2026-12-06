import { gunzipSync, gzipSync } from "zlib";
import { CATEGORY_DEFINITIONS } from "../config/categoryDefinitions";
import { ActionType, DBSegment } from "../types/segments.model";
import { buildSegmentGroups, chooseSegmentsFromGroups } from "../service/segment/segmentSelection";
import { isRecord, sha256, SignedDocument, signDocument, validDate, validId, validVersion, verifyDocument } from "./signing";

// Deliberately bounded, in-memory proof of concept. Larger installations need streaming/indexed storage.
export const MAX_SNAPSHOT_BYTES = 64 * 1024 * 1024;
export const MAX_EXPANDED_BYTES = 128 * 1024 * 1024;
export const MAX_SEGMENTS = 250_000;
export const PUBLIC_FIELDS = ["videoID", "cid", "UUID", "startTime", "endTime", "category", "actionType",
    "videoDuration", "votes", "locked", "reputation", "description", "service"] as const;
export type PublicSegment = Pick<DBSegment, typeof PUBLIC_FIELDS[number]>;

export interface SnapshotManifest {
    schemaVersion: 1;
    datasetId: string;
    version: number;
    createdAt: string;
    complete: true;
    file: string;
    sha256: string;
    bytes: number;
    recordCount: number;
}

export function parseManifest(value: unknown, datasetId: string): SnapshotManifest {
    if (!isRecord(value) || value.schemaVersion !== 1 || value.datasetId !== datasetId || !validId(value.datasetId)
        || !validVersion(value.version) || !validDate(value.createdAt) || Date.parse(value.createdAt) > Date.now() + 300_000
        || value.complete !== true || typeof value.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.sha256)
        || value.file !== `segments-${value.sha256}.jsonl.gz`
        || !Number.isSafeInteger(value.bytes) || Number(value.bytes) <= 0 || Number(value.bytes) > MAX_SNAPSHOT_BYTES
        || !Number.isSafeInteger(value.recordCount) || Number(value.recordCount) < 0 || Number(value.recordCount) > MAX_SEGMENTS) {
        throw new Error("Invalid snapshot manifest or dataset");
    }
    return value as unknown as SnapshotManifest;
}

export function parsePublicSegment(value: unknown): PublicSegment {
    if (!isRecord(value) || Object.keys(value).length !== PUBLIC_FIELDS.length
        || Object.keys(value).some(key => !(PUBLIC_FIELDS as readonly string[]).includes(key))) throw new Error("Unexpected snapshot fields");
    for (const key of ["startTime", "endTime", "videoDuration", "votes", "reputation"]) {
        if (typeof value[key] !== "number" || !Number.isFinite(value[key])) throw new Error(`Invalid ${key}`);
    }
    const category = CATEGORY_DEFINITIONS[value.category as keyof typeof CATEGORY_DEFINITIONS];
    if (typeof value.category !== "string" || !Object.prototype.hasOwnProperty.call(CATEGORY_DEFINITIONS, value.category) || !category
        || !(category.actions as readonly string[]).includes(String(value.actionType))
        || typeof value.videoID !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(value.videoID)
        || typeof value.cid !== "string" || !/^\d{1,32}$/.test(value.cid)
        || typeof value.UUID !== "string" || !/^[a-f0-9]{64,65}$/.test(value.UUID)
        || value.service !== "YouTube" || typeof value.locked !== "boolean"
        || typeof value.description !== "string" || value.description.length > 10_000
        || !Number.isSafeInteger(value.votes) || Number(value.votes) <= -2
        || Number(value.startTime) < 0 || Number(value.endTime) < Number(value.startTime)
        || Number(value.videoDuration) < 0
        || (["skip", "mute"].includes(String(value.actionType)) && value.endTime === value.startTime)) {
        throw new Error("Invalid public segment");
    }
    return value as unknown as PublicSegment;
}

/** Explicit projection prevents new database columns from silently becoming public exports. */
export function projectPublicSegment(row: DBSegment): PublicSegment {
    const result = Object.fromEntries(PUBLIC_FIELDS.map(key => [key, key === "locked" ? Boolean(row[key]) : row[key]]));
    return parsePublicSegment(result);
}

export function createSnapshot(segments: PublicSegment[], datasetId: string, version: number, privateKey: string) {
    const payload = Buffer.from(segments.map(segment => JSON.stringify(parsePublicSegment(segment))).join("\n"));
    if (payload.length > MAX_EXPANDED_BYTES) throw new Error("Snapshot exceeds proof-of-concept memory limit");
    const archive = gzipSync(payload);
    const digest = sha256(archive);
    const manifest = parseManifest({ schemaVersion: 1, datasetId, version, createdAt: new Date().toISOString(),
        complete: true, file: `segments-${digest}.jsonl.gz`, sha256: digest, bytes: archive.length,
        recordCount: segments.length }, datasetId);
    return { archive, manifest, signed: signDocument(manifest, privateKey) };
}

export class SnapshotIndex {
    readonly byHash = new Map<string, Map<string, PublicSegment[]>>();
    constructor(readonly manifest: SnapshotManifest, readonly signed: SignedDocument, archive: Buffer) {
        if (archive.length !== manifest.bytes || sha256(archive) !== manifest.sha256) throw new Error("Snapshot checksum mismatch");
        const text = gunzipSync(archive, { maxOutputLength: MAX_EXPANDED_BYTES }).toString("utf8");
        const lines = text === "" ? [] : text.split("\n");
        if (lines.length !== manifest.recordCount) throw new Error("Snapshot record count mismatch");
        const ids = new Set<string>();
        for (const line of lines) {
            const segment = parsePublicSegment(JSON.parse(line));
            if (ids.has(segment.UUID)) throw new Error("Duplicate snapshot UUID");
            ids.add(segment.UUID);
            const prefix = sha256(segment.videoID).slice(0, 4);
            const bucket = this.byHash.get(prefix) ?? new Map<string, PublicSegment[]>();
            const video = bucket.get(segment.videoID) ?? [];
            video.push(segment);
            bucket.set(segment.videoID, video);
            this.byHash.set(prefix, bucket);
        }
        for (const bucket of this.byHash.values()) for (const video of bucket.values()) video.sort((a, b) => a.startTime - b.startTime);
    }

    query(prefix: string, categories: string[], actions: string[], cid?: string) {
        const result = [];
        for (const [videoID, candidates] of this.byHash.get(prefix.slice(0, 4)) ?? []) {
            if (!sha256(videoID).startsWith(prefix)) continue;
            const pages = new Map<string, PublicSegment[]>();
            for (const segment of candidates) {
                if (cid && segment.cid !== cid) continue;
                const page = pages.get(segment.cid) ?? [];
                page.push(segment);
                pages.set(segment.cid, page);
            }
            const segments = [...pages.values()].flatMap(page => chooseSegmentsFromGroups(buildSegmentGroups(page)))
                .filter(segment => categories.includes(segment.category) && actions.includes(segment.actionType))
                .map(segment => ({ cid: segment.cid, category: segment.category, actionType: segment.actionType,
                    segment: [segment.startTime, segment.endTime], UUID: segment.UUID, videoDuration: segment.videoDuration,
                    locked: segment.locked, votes: segment.votes, description: segment.description }));
            if (segments.length) result.push({ videoID, segments });
        }
        return result;
    }
}

export function verifySnapshot(document: unknown, archive: Buffer, datasetId: string, publicKey: string): SnapshotIndex {
    const manifest = parseManifest(verifyDocument(document, publicKey), datasetId);
    return new SnapshotIndex(manifest, document as SignedDocument, archive);
}

export const supportedActions = Object.values(ActionType);
