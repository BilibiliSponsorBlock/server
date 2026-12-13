import { db } from "../databases/databases";
import { QueryExecutor } from "../databases/transaction";
import type { SegmentSearchSpec, SegmentSearchResult } from "../service/segment/segmentSearch";
import { SortableFields, DBSegment, SegmentUUID, Service, VideoDuration, VideoID, VideoIDHash } from "../types/segments.model";

export function findSegmentsByHashPrefix(hashedVideoIDPrefix: VideoIDHash, service: Service): Promise<DBSegment[]> {
    return db.prepare(
        "all",
        `SELECT "videoID", "cid", "startTime", "endTime", "votes", "locked", "UUID", "userID", "category", "actionType",
        "videoDuration", "hidden", "reputation", "shadowHidden", "hashedVideoID", "timeSubmitted", "description",
        "ytbID", "ytbSegmentUUID", "portUUID" FROM "sponsorTimes"
        WHERE "hashedVideoID" LIKE ? AND "service" = ? ORDER BY "startTime"`,
        [`${hashedVideoIDPrefix}%`, service],
        { useReplica: true }
    ) as Promise<DBSegment[]>;
}

export function findSegmentsByVideoID(videoID: VideoID, service: Service): Promise<DBSegment[]> {
    return db.prepare(
        "all",
        `SELECT "cid", "startTime", "endTime", "votes", "locked", "UUID", "userID", "category", "actionType",
        "videoDuration", "hidden", "reputation", "shadowHidden", "timeSubmitted", "description",
        "ytbID", "ytbSegmentUUID", "portUUID" FROM "sponsorTimes"
        WHERE "videoID" = ? AND "service" = ? ORDER BY "startTime"`,
        [videoID, service],
        { useReplica: true }
    ) as Promise<DBSegment[]>;
}

export async function findSegmentsForSearch(spec: SegmentSearchSpec): Promise<SegmentSearchResult | null> {
    const filter = [`"actionType" = ANY(?::text[])`];
    const params: unknown[] = [spec.videoID, spec.service, spec.actionTypes];
    for (const [condition, value] of [["votes >=",spec.minVotes],["votes <=",spec.maxVotes],
        ["views >=",spec.minViews],["views <=",spec.maxViews]] as const) {
        if (Number.isFinite(Number(value))) { filter.push(`${condition} ?`); params.push(Number(value)); }
    }
    if (!spec.locked) filter.push("locked=0");
    if (!spec.hidden) filter.push("hidden=0");
    if (!spec.ignored) filter.push('votes > -2 AND hidden=0 AND "shadowHidden"=0');
    if (spec.categories.length) { filter.push("category = ANY(?::text[])"); params.push(spec.categories); }
    // Preserve the legacy default timestamp order and use it to break ties on other fields.
    const sort = Object.values(SortableFields).includes(spec.sortBy) && spec.sortBy !== SortableFields.timeSubmitted
        ? `"${spec.sortBy}" ${spec.sortDir === "desc" ? "DESC" : "ASC"},` : "";
    const offset = Math.min(spec.page * spec.limit, Number.MAX_SAFE_INTEGER);
    const result = await db.prepare("get", `WITH source AS MATERIALIZED (
        SELECT "cid","UUID","timeSubmitted","startTime","endTime",category,"actionType",votes,views,locked,hidden,"shadowHidden","userID",description
        FROM "sponsorTimes" WHERE "videoID"=? AND service=?
    ), matches AS (SELECT * FROM source WHERE ${filter.join(" AND ")}),
    page AS (SELECT * FROM matches ORDER BY ${sort}"timeSubmitted","UUID" LIMIT ? OFFSET ?)
    SELECT EXISTS(SELECT 1 FROM source) AS present,(SELECT count(*) FROM matches) AS total,
        COALESCE((SELECT json_agg(page) FROM page),'[]'::json) AS segments`, [...params,spec.limit,offset]);
    return result.present ? { segments: result.segments, page: spec.page, segmentCount: result.total } : null;
}

export function isSegmentDatabaseUnderHighLoad(): boolean {
    return db.highLoad();
}

export function findSegmentDurationContext(UUID: SegmentUUID): Promise<{
    videoDuration: VideoDuration;
    videoID: VideoID;
    cid: string;
    service: Service;
}> {
    return db.prepare(
        "get",
        `SELECT "videoDuration", "videoID", "cid", "service" FROM "sponsorTimes" WHERE "UUID" = ?`,
        [UUID]
    ) as Promise<{ videoDuration: VideoDuration; videoID: VideoID; cid: string; service: Service }>;
}

export function findPreviousVisibleSubmissions(
    videoID: VideoID,
    cid: string,
    service: Service
): Promise<{ videoDuration: VideoDuration; UUID: SegmentUUID; cid: string }[]> {
    return db.prepare(
        "all",
        `SELECT "videoDuration", "UUID", "cid" FROM "sponsorTimes"
        WHERE "videoID" = ? AND "service" = ? AND "cid" = ? AND
            "hidden" = 0 AND "shadowHidden" = 0 AND
            "actionType" != 'full' AND "votes" > -2 AND "videoDuration" != 0`,
        [videoID, service, cid]
    ) as Promise<{ videoDuration: VideoDuration; UUID: SegmentUUID; cid: string }[]>;
}

export function findLatestVisibleSubmission(videoID: VideoID, cid: string, service: Service): Promise<{
    videoDuration: VideoDuration;
    UUID: SegmentUUID;
    timeSubmitted: number;
}> {
    return db.prepare(
        "get",
        `SELECT "videoDuration", "UUID", "timeSubmitted" FROM "sponsorTimes"
        WHERE "videoID" = ? AND "service" = ? AND "cid" = ? AND
            "hidden" = 0 AND "shadowHidden" = 0 AND
            "actionType" != 'full' AND "votes" > -2 AND "videoDuration" != 0
        ORDER BY "timeSubmitted" DESC LIMIT 1`,
        [videoID, service, cid]
    ) as Promise<{ videoDuration: VideoDuration; UUID: SegmentUUID; timeSubmitted: number }>;
}

export function updateSegmentVideoDuration(UUID: SegmentUUID, videoDuration: VideoDuration, connection: QueryExecutor = db): Promise<void> {
    return connection.prepare("run", `UPDATE public."sponsorTimes" SET "videoDuration" = ? WHERE "UUID" = ?`, [videoDuration, UUID]) as Promise<void>;
}

export function hideStaleDurationSegments(
    videoID: VideoID,
    cid: string,
    service: Service,
    videoDuration: VideoDuration
): Promise<void> {
    return db.prepare(
        "run",
        `UPDATE "sponsorTimes" SET "hidden" = 1
        WHERE "videoID" = ? AND "cid" = ? AND "service" = ? AND "videoDuration" != ?
        AND "hidden" = 0 AND "shadowHidden" = 0 AND
        "actionType" != 'full' AND "votes" > -2`,
        [videoID, cid, service, videoDuration]
    ) as Promise<void>;
}

export function hideSegmentsSubmittedThrough(videoID: VideoID, cid: string, service: Service, timeSubmitted: number): Promise<void> {
    return db.prepare(
        "run",
        `UPDATE "sponsorTimes" SET "hidden" = 1
        WHERE "videoID" = ? AND "service" = ? AND "cid" = ? AND "timeSubmitted" <= ?
        AND "hidden" = 0 AND "shadowHidden" = 0 AND
        "actionType" != 'full' AND "votes" > -2`,
        [videoID, service, cid, timeSubmitted]
    ) as Promise<void>;
}
