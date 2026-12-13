import { applyUsage } from "./usageRollup";
import { config } from "../../config";
import { withTransaction, QueryExecutor } from "../../databases/transaction";
import { Logger } from "../../utils/logger";
import { dailyImpactVisibility } from "../segment/dailyImpactVisibility";

const sources = ['public."sponsorTimes"', 'public."archivedSponsorTimes"', 'public."shadowBannedUsers"', "private.segment_daily_stats"];
const enabled = () => config.mode === "production" && !config.readOnly && config.statistics.rollupEnabled;
const cap = () => Number.isFinite(config.maxRewardTimePerSegmentInSeconds) ? Math.max(0, config.maxRewardTimePerSegmentInSeconds) : 600;
const coverage = () => config.contributionStats?.enabled ? Date.parse(config.contributionStats.collectionStartedAt) : NaN;
const identity = () => JSON.stringify([cap(), coverage()]);
const eligible = `s.service='YouTube' AND s.hidden=0 AND s."shadowHidden"=0 AND s.votes > -2`;
const date = `CAST(to_timestamp(s."timeSubmitted" / 1000.0) AT TIME ZONE 'Asia/Shanghai' AS date)`;
export const rollupMetrics = { ready: false, lastSuccess: 0, lastRows: 0, errors: 0 };

export async function useRollups(connection: QueryExecutor, now: number): Promise<boolean> {
    if (!enabled()) return false;
    const row = await connection.prepare("get", `SELECT ready FROM private.statistics_rollup_state
        WHERE id AND identity=? AND refreshed_at BETWEEN ? AND ?`, [identity(), now - 300000, now]);
    return row?.ready === true;
}

// Install on the writer only. A disabled worker forces a fresh backfill on the next activation.
export async function configureRollups(): Promise<void> {
    if (config.readOnly || !["production", "mirror"].includes(config.mode)) return;
    await withTransaction(async c => {
        await c.prepare("run", "SELECT pg_advisory_xact_lock(76143008)");
        for (const table of sources) {
            await c.prepare("run", `DROP TRIGGER IF EXISTS stats_dirty ON ${table}; DROP TRIGGER IF EXISTS stats_reset ON ${table}`);
            if (enabled()) await c.prepare("run", `CREATE TRIGGER stats_dirty AFTER INSERT OR UPDATE OR DELETE ON ${table}
                FOR EACH ROW EXECUTE FUNCTION private.mark_statistics_dirty();
                CREATE TRIGGER stats_reset AFTER TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION private.mark_statistics_dirty()`);
        }
        if (!enabled()) await c.prepare("run", "UPDATE private.statistics_rollup_state SET ready=false,identity=''");
    });
}

async function seed(c: QueryExecutor, now: number) {
    // The source data stays intact. A changed cap/coverage or a promotion invalidates prior derived values.
    await c.prepare("run", `TRUNCATE private.dashboard_daily_stats,private.dashboard_category_stats,
        private.contributor_daily_stats,private.contributor_daily_category_stats,private.contributor_totals,
        private.contributor_lifetime,private.dashboard_video_refs`);
    await c.prepare("run", `INSERT INTO private.statistics_dirty_targets(owner_id)
        SELECT "userID" FROM public."sponsorTimes" UNION SELECT contributor_public_id FROM private.segment_daily_stats`);
    await c.prepare("run", `INSERT INTO private.dashboard_video_refs SELECT DISTINCT s."videoID" FROM public."sponsorTimes" s
        WHERE ${eligible} AND s."timeSubmitted"<=?`, [now]);
    await c.prepare("run", `INSERT INTO private.statistics_dirty_targets(owner_id,video_id,due_at)
        SELECT "userID","videoID","timeSubmitted" FROM public."sponsorTimes" WHERE "timeSubmitted">?`, [now]);
    await c.prepare("run", `INSERT INTO private.statistics_rollup_state(id,identity,ready) VALUES(true,?,false)
        ON CONFLICT(id) DO UPDATE SET identity=excluded.identity,ready=false,refreshed_at=0`, [identity()]);
}

async function refreshOwners(c: QueryExecutor, users: string[], now: number) {
    for (const table of ["contributor_totals", "contributor_daily_stats", "contributor_daily_category_stats", "contributor_lifetime"]) {
        await c.prepare("run", `DELETE FROM private.${table} WHERE user_id=ANY(?::text[])`, [users]);
    }
    await c.prepare("run", `INSERT INTO private.contributor_totals
        SELECT s."userID",category,count(*),sum(CASE WHEN "actionType"='skip' THEN greatest(0,views) ELSE 0 END),
        sum(CASE WHEN "actionType"='skip' THEN greatest(0,views)::numeric * round((least(?,greatest(0,"endTime"-"startTime"))*1000)::numeric) ELSE 0 END)
        FROM public."sponsorTimes" s WHERE ${eligible} AND s."timeSubmitted"<=? AND s."userID"=ANY(?::text[]) GROUP BY 1,2`, [cap(), now, users]);
    // Personal popup eligibility intentionally differs from public rankings.
    const personal = `s.votes > -2 AND s."shadowHidden" <> CASE WHEN b."userID" IS NULL THEN 1 ELSE 2 END`;
    await c.prepare("run", `INSERT INTO private.contributor_lifetime SELECT s."userID",jsonb_build_object(
        'submissions',count(*),'skipSegments',count(*) FILTER(WHERE "actionType"='skip' AND "shadowHidden"!=1),
        'usedSegments',count(*) FILTER(WHERE "actionType"='skip' AND "shadowHidden"!=1 AND views>0),
        'skips',sum(CASE WHEN "shadowHidden"!=1 THEN views ELSE 0 END),
        'savedMs',sum(CASE WHEN "shadowHidden"!=1 THEN views*least(?,greatest(0,"endTime"-"startTime"))*1000 ELSE 0 END)::numeric,
        'positiveSegments',count(*) FILTER(WHERE votes>0 AND hidden=0)) FROM public."sponsorTimes" s
        LEFT JOIN public."shadowBannedUsers" b USING("userID") WHERE s."userID"=ANY(?::text[]) AND ${personal} GROUP BY 1`, [cap(),users]);
    await c.prepare("run", `INSERT INTO private.contributor_daily_category_stats
        SELECT contributor_public_id,stat_date,category,sum(skip_count),sum(saved_ms) FROM private.segment_daily_stats
        WHERE contributor_public_id=ANY(?::text[]) AND service='YouTube' AND action_type='skip' AND ${dailyImpactVisibility().predicate}
        GROUP BY 1,2,3`, [users]);
    await c.prepare("run", `INSERT INTO private.contributor_daily_stats
        WITH submissions AS (SELECT s."userID" AS user_id,${date} AS stat_date,
            count(*) FILTER(WHERE ${eligible}) AS submitted,count(*) FILTER(WHERE ${personal}) AS personal
            FROM public."sponsorTimes" s LEFT JOIN public."shadowBannedUsers" b USING("userID")
            WHERE s."userID"=ANY(?::text[]) AND s."timeSubmitted"<=? GROUP BY 1,2),
        impact AS (SELECT user_id,stat_date,sum(skips) AS skips,sum(saved_ms) AS ms FROM private.contributor_daily_category_stats
            WHERE user_id=ANY(?::text[]) GROUP BY 1,2),
        visible AS (SELECT d.contributor_public_id AS user_id,d.stat_date,
            sum(CASE WHEN s."UUID" IS NULL THEN 0 ELSE d.skip_count END) AS pub,
            sum(CASE WHEN s."UUID" IS NULL THEN 0 ELSE d.saved_ms END) AS pub_ms
            FROM private.segment_daily_stats d LEFT JOIN public."sponsorTimes" s ON s."UUID"=d.segment_uuid
                AND s."userID"=d.contributor_public_id AND ${eligible} AND s."actionType"='skip' AND s."timeSubmitted"<=?
            WHERE d.contributor_public_id=ANY(?::text[]) AND d.service='YouTube' AND d.action_type='skip'
                AND d.updated_at BETWEEN ? AND ? GROUP BY 1,2)
        SELECT user_id,stat_date,coalesce(submitted,0),coalesce(personal,0),coalesce(skips,0),coalesce(ms,0),pub,pub_ms
            FROM submissions FULL JOIN impact USING(user_id,stat_date) FULL JOIN visible USING(user_id,stat_date)`,
    [users,now,users,now,users,Number.isFinite(coverage()) ? coverage() : 0,now]);
}

async function ownerDates(c: QueryExecutor, owners: string[]): Promise<string[]> {
    const rows: { date: string }[] = await c.prepare("all", `SELECT DISTINCT stat_date::text AS date
        FROM private.contributor_daily_stats WHERE user_id=ANY(?::text[])`, [owners]);
    return rows.map(row => row.date);
}

async function refreshDashboard(c: QueryExecutor, dates: Set<string> | null) {
    // Only the first backfill needs all days. Keep late reports and removed dates in scope.
    if (!dates || dates.size) {
        const filter = dates ? "stat_date=ANY(?::date[])" : "true";
        const params = dates ? [[...dates]] : [];
        await c.prepare("run", `DELETE FROM private.dashboard_daily_stats WHERE ${filter}`, params);
        await c.prepare("run", `INSERT INTO private.dashboard_daily_stats
            SELECT stat_date,sum(submissions),sum(public_skips),sum(public_saved_ms),sum(skips),sum(saved_ms),
            count(*) FILTER(WHERE skips>0 AND user_id ~ '^[a-f0-9]{64}$') FROM private.contributor_daily_stats
            WHERE ${filter} GROUP BY stat_date`, params);
    }
    await c.prepare("run", "DELETE FROM private.dashboard_category_stats");
    await c.prepare("run", `INSERT INTO private.dashboard_category_stats SELECT category,sum(submissions),sum(skips),sum(saved_ms)
        FROM private.contributor_totals GROUP BY 1`);
}

export function refreshRollups(now = Date.now()): Promise<boolean> {
    if (!enabled()) return Promise.resolve(false);
    return withTransaction(async c => {
        await c.prepare("run", "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        await c.prepare("run", "SET LOCAL statement_timeout='30s'; SET LOCAL lock_timeout='2s'");
        if (!(await c.prepare("get", "SELECT pg_try_advisory_xact_lock(76143008) AS locked")).locked) return false;
        const state = await c.prepare("get", "SELECT * FROM private.statistics_rollup_state WHERE id");
        if (state?.identity !== identity()) await seed(c, now);
        // Drain every pending change for each selected owner in a single consistent snapshot.
        // This also covers concurrent writes during the initial backfill without double counting.
        await c.prepare("run", `CREATE TEMP TABLE stats_work(owner_id text,video_id text,usage_day date,
            view_uuid text,amount bigint,first_use boolean) ON COMMIT DROP`);
        await c.prepare("run", `WITH owners AS (SELECT owner_id FROM private.statistics_dirty_targets WHERE due_at<=? ORDER BY due_at,id LIMIT 2000),
            claimed AS (DELETE FROM private.statistics_dirty_targets WHERE due_at<=? AND owner_id IN (SELECT owner_id FROM owners)
                RETURNING owner_id,video_id,usage_day,view_uuid,amount,first_use)
            INSERT INTO stats_work SELECT * FROM claimed`, [now,now]);
        const work = await c.prepare("get", `SELECT count(*) AS n,
            array_agg(DISTINCT usage_day::text) FILTER(WHERE usage_day IS NOT NULL) AS days,
            array_agg(DISTINCT owner_id) FILTER(WHERE usage_day IS NULL AND view_uuid IS NULL) AS owners,
            array_agg(DISTINCT video_id) FILTER(WHERE video_id IS NOT NULL) AS videos FROM stats_work`);
        const owners: string[] = work.owners ?? [];
        const videos: string[] = work.videos ?? [];
        const initial = !state?.ready || state.identity !== identity();
        const dates = initial ? null : new Set<string>(work.days ?? []);
        if (owners.length) {
            // A deleted submission can remove the owner's last row for a date.
            if (dates) for (const date of await ownerDates(c, owners)) dates.add(date);
            await refreshOwners(c, owners, now);
            if (dates) for (const date of await ownerDates(c, owners)) dates.add(date);
            await c.prepare("run", "DELETE FROM stats_work WHERE owner_id=ANY(?::text[])", [owners]);
        }
        if (work.n > owners.length) await applyUsage(c, cap(), now, Number.isFinite(coverage()) ? coverage() : 0);
        if (videos.length) {
            await c.prepare("run", "DELETE FROM private.dashboard_video_refs WHERE video_id=ANY(?::text[])", [videos]);
            await c.prepare("run", `INSERT INTO private.dashboard_video_refs SELECT DISTINCT s."videoID" FROM public."sponsorTimes" s
                WHERE ${eligible} AND s."timeSubmitted"<=? AND s."videoID"=ANY(?::text[])`, [now,videos]);
        }
        const backlog = work.n >= 2000 && (await c.prepare("get",
            "SELECT EXISTS(SELECT 1 FROM private.statistics_dirty_targets WHERE due_at<=?) AS pending", [now])).pending;
        const ready = !initial || !backlog;
        if (ready && (work.n || initial)) await refreshDashboard(c, dates);
        await c.prepare("run", `UPDATE private.statistics_rollup_state SET ready=?,refreshed_at=?,generation=generation+1 WHERE id`, [ready,now]);
        return { ready, backlog, count: Number(work.n) };
    }).then(result => {
        if (!result) return false;
        Object.assign(rollupMetrics, { ready: result.ready, lastSuccess: now, lastRows: result.count });
        return Boolean(result.backlog);
    });
}

let timer: NodeJS.Timeout;
let running: Promise<void>;
let stopped = false;
export function startRollups(): void {
    if (!enabled()) return;
    const tick = () => {
        running = refreshRollups().catch(error => { rollupMetrics.errors++; Logger.error(error); return false; }).then(more => {
            if (!stopped) timer = setTimeout(tick, more ? 100 : config.statistics.rollupIntervalMs);
        });
    };
    tick();
}
export async function stopRollups(): Promise<void> {
    stopped = true;
    clearTimeout(timer);
    await running;
}
