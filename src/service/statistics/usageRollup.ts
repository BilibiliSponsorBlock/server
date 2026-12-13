import { QueryExecutor } from "../../databases/transaction";

/** Only called for owners with no structural edits in the same snapshot. A changed owner
 * is rebuilt from source instead, so applying a count twice is impossible on retries. */
export async function applyUsage(c: QueryExecutor, cap: number, now: number, coverage: number) {
    await c.prepare("run", `WITH increments AS (
        SELECT t.owner_id,s.category,sum(t.amount) AS n,
            sum(t.amount*round((least(?,greatest(0,s."endTime"-s."startTime"))*1000)::numeric)) AS ms
        FROM stats_work t JOIN public."sponsorTimes" s ON s."UUID"=t.view_uuid
        WHERE s.service='YouTube' AND s."actionType"='skip' AND s.hidden=0 AND s."shadowHidden"=0
            AND s.votes > -2 AND s."timeSubmitted"<=? GROUP BY 1,2)
        UPDATE private.contributor_totals a SET skips=a.skips+i.n,saved_ms=a.saved_ms+i.ms FROM increments i
        WHERE a.user_id=i.owner_id AND a.category=i.category`, [cap,now]);
    await c.prepare("run", `WITH increments AS (
        SELECT t.owner_id,sum(t.amount) AS n,count(*) FILTER(WHERE t.first_use AND s."actionType"='skip') AS used,
            sum(t.amount*least(?,greatest(0,s."endTime"-s."startTime"))*1000) AS ms
        FROM stats_work t JOIN public."sponsorTimes" s ON s."UUID"=t.view_uuid
        WHERE s.votes > -2 AND s."shadowHidden"<>1 GROUP BY 1)
        UPDATE private.contributor_lifetime a SET metrics=a.metrics || jsonb_build_object(
            'skips',(metrics->>'skips')::numeric+i.n,'savedMs',(metrics->>'savedMs')::numeric+i.ms,
            'usedSegments',(metrics->>'usedSegments')::bigint+i.used) FROM increments i WHERE a.user_id=i.owner_id`, [cap]);
    // Recompute only touched owner/date pairs, retaining submission history and collection-time rewards.
    await c.prepare("run", `CREATE TEMP TABLE stats_days ON COMMIT DROP AS
        SELECT DISTINCT owner_id,usage_day FROM stats_work WHERE usage_day IS NOT NULL`);
    await c.prepare("run", `DELETE FROM private.contributor_daily_category_stats t USING stats_days k
        WHERE t.user_id=k.owner_id AND t.stat_date=k.usage_day`);
    await c.prepare("run", `WITH daily AS MATERIALIZED (
        SELECT d.*,s."UUID" IS NOT NULL AND s."userID"=d.contributor_public_id AND s.service=d.service
            AND s."actionType"='skip' AND s.hidden=0 AND s."shadowHidden"=0 AND s.votes > -2 AND s."timeSubmitted"<=? AS visible,
            NOT EXISTS(SELECT 1 FROM public."archivedSponsorTimes" a WHERE a."UUID"=d.segment_uuid AND a."shadowHidden"=1)
            AND coalesce(s."shadowHidden",0)<>1 AS attributed, d.updated_at BETWEEN ? AND ? AS covered
        FROM stats_days k JOIN private.segment_daily_stats d ON k.owner_id=d.contributor_public_id AND k.usage_day=d.stat_date
        LEFT JOIN public."sponsorTimes" s ON s."UUID"=d.segment_uuid WHERE d.service='YouTube' AND d.action_type='skip'
    ), categories AS (
        INSERT INTO private.contributor_daily_category_stats
        SELECT contributor_public_id,stat_date,category,sum(skip_count),sum(saved_ms) FROM daily WHERE attributed
        GROUP BY contributor_public_id,stat_date,category
    ) INSERT INTO private.contributor_daily_stats
        SELECT k.owner_id,k.usage_day,0,0,coalesce(sum(skip_count) FILTER(WHERE attributed),0),
            coalesce(sum(saved_ms) FILTER(WHERE attributed),0),
            sum(CASE WHEN visible THEN skip_count ELSE 0 END) FILTER(WHERE covered),
            sum(CASE WHEN visible THEN saved_ms ELSE 0 END) FILTER(WHERE covered)
        FROM stats_days k LEFT JOIN daily d ON k.owner_id=d.contributor_public_id AND k.usage_day=d.stat_date
        GROUP BY 1,2 ON CONFLICT(user_id,stat_date) DO UPDATE SET skips=excluded.skips,saved_ms=excluded.saved_ms,
            public_skips=excluded.public_skips,public_saved_ms=excluded.public_saved_ms`, [now,coverage,now]);
}
