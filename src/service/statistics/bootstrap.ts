import { QueryExecutor } from "../../databases/transaction";

export type Phase = "owners" | "videos" | "drain" | "days" | "active";
export interface Checkpoint {
    identity: string;
    phase: Phase;
    page_cursor: string | null;
    seed_until: string | null;
}

// Keep source facts and pending writes. Any owner seen by either scan receives a full rebuild
// marker, so pending deltas for that owner are consumed together with the authoritative read.
export async function beginBootstrap(c: QueryExecutor, identity: string): Promise<void> {
    await c.prepare("run", `TRUNCATE private.dashboard_daily_stats,private.dashboard_category_stats,
        private.contributor_daily_stats,private.contributor_daily_category_stats,private.contributor_totals,
        private.contributor_lifetime,private.dashboard_video_refs`);
    await c.prepare("run", `INSERT INTO private.statistics_rollup_state(id,identity,ready,phase) VALUES(true,?,false,'owners')
        ON CONFLICT(id) DO UPDATE SET identity=excluded.identity,ready=false,refreshed_at=0,
            phase='owners',page_cursor=NULL,seed_until=NULL`, [identity]);
}

// Each source has an index starting with the owner. Limit each ordered stream before merging
// them so that neither a global UNION nor an offset scan is needed for later pages.
export async function seedOwners(c: QueryExecutor, cursor: string | null, limit: number) {
    const first = cursor === null;
    const row = await c.prepare("get", `WITH page AS MATERIALIZED (
        (SELECT DISTINCT "userID" AS owner FROM public."sponsorTimes"
            ${first ? "" : 'WHERE "userID">?'} ORDER BY "userID" LIMIT ?)
        UNION
        (SELECT DISTINCT contributor_public_id FROM private.segment_daily_stats
            ${first ? "" : "WHERE contributor_public_id>?"} ORDER BY contributor_public_id LIMIT ?)
        ORDER BY owner LIMIT ?
    ), queued AS (
        INSERT INTO private.statistics_dirty_targets(owner_id) SELECT owner FROM page RETURNING owner_id
    ) SELECT max(owner_id) AS cursor,count(*) AS n FROM queued`, first ? [limit,limit,limit] : [cursor,limit,cursor,limit,limit]);
    return { phase: row.n < limit ? "videos" : "owners", cursor: row.n < limit ? null : row.cursor, count: row.n } as const;
}

// Page by the immutable ordering of the UUID primary key, including filtered rows. Repeated
// videos across pages are deduplicated by the target PK. Concurrent edits remain in the queue.
export async function seedVideos(c: QueryExecutor, cursor: string | null, limit: number, now: number) {
    const row = await c.prepare("get", `WITH page AS MATERIALIZED (
        SELECT "UUID","videoID","userID","timeSubmitted",service,hidden,"shadowHidden",votes
        FROM public."sponsorTimes" ${cursor === null ? "" : 'WHERE "UUID">?'} ORDER BY "UUID" LIMIT ?
    ), videos AS (
        INSERT INTO private.dashboard_video_refs(video_id) SELECT "videoID" FROM page
        WHERE service='YouTube' AND hidden=0 AND "shadowHidden"=0 AND votes > -2 AND "timeSubmitted"<=?
        ON CONFLICT(video_id) DO NOTHING
    ), scheduled AS (
        INSERT INTO private.statistics_dirty_targets(owner_id,video_id,due_at)
        SELECT "userID","videoID","timeSubmitted" FROM page WHERE "timeSubmitted">?
    ) SELECT max("UUID") AS cursor,count(*) AS n FROM page`, cursor === null ? [limit,now,now] : [cursor,limit,now,now]);
    return { phase: row.n < limit ? "drain" : "videos", cursor: row.n < limit ? null : row.cursor, count: row.n } as const;
}

export async function checkpoint(c: QueryExecutor, phase: Phase, cursor: string | null, now: number): Promise<void> {
    // Freeze the initial backlog once. New reports cannot keep the public dashboard offline
    // indefinitely. All changes for claimed owners are drained in the same repeatable-read view.
    await c.prepare("run", `UPDATE private.statistics_rollup_state SET phase=?,page_cursor=?,ready=?,
        seed_until=CASE WHEN ? THEN coalesce(seed_until,(SELECT coalesce(max(id),0) FROM private.statistics_dirty_targets)) ELSE NULL END,
        refreshed_at=?,generation=generation+1 WHERE id`, [phase,cursor,phase === "active",phase === "drain",now]);
}
