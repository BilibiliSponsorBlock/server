import { applyUsage } from "./usageRollup";
import { config } from "../../config";
import { withTransaction, QueryExecutor } from "../../databases/transaction";
import { Logger } from "../../utils/logger";
import { availableParallelism, loadavg } from "os";
import { db } from "../../databases/databases";
import { beginBootstrap, checkpoint, Checkpoint, Phase, seedOwners, seedVideos } from "./bootstrap";

const sources = ['public."sponsorTimes"', 'public."archivedSponsorTimes"', 'public."shadowBannedUsers"', "private.segment_daily_stats"];
export const rollupsEnabled = () => config.mode === "production" && !config.readOnly && config.statistics.rollupEnabled;
const cap = () => Number.isFinite(config.maxRewardTimePerSegmentInSeconds) ? Math.max(0, config.maxRewardTimePerSegmentInSeconds) : 600;
const coverage = () => config.contributionStats?.enabled ? Date.parse(config.contributionStats.collectionStartedAt) : NaN;
const identity = () => JSON.stringify([cap(), coverage()]);
const eligible = `s.service='YouTube' AND s.hidden=0 AND s."shadowHidden"=0 AND s.votes > -2`;
const date = `CAST(to_timestamp(s."timeSubmitted" / 1000.0) AT TIME ZONE 'Asia/Shanghai' AS date)`;
export const rollupMetrics = { ready: false, phase: "idle" as Phase | "idle", lastSuccess: 0, lastRows: 0, errors: 0,
    consecutiveErrors: 0, paused: false, nextAttempt: 0 };

export class RollupPending extends Error {
    constructor() { super("statistics_rollup_pending"); }
}

export async function useRollups(connection: QueryExecutor, now: number): Promise<boolean> {
    if (!rollupsEnabled()) return false;
    const row = await connection.prepare("get", `SELECT ready FROM private.statistics_rollup_state
        WHERE id AND identity=? AND refreshed_at BETWEEN ? AND ?`, [identity(), now - 300000, now]);
    // A cold cache must not start another source-table aggregation alongside the worker.
    if (!row?.ready) throw new RollupPending();
    return true;
}

// Install on the writer only. A disabled worker forces a fresh backfill on the next activation.
export async function configureRollups(): Promise<void> {
    if (config.readOnly || !["production", "mirror"].includes(config.mode)) return;
    await withTransaction(async c => {
        await c.prepare("run", "SELECT pg_advisory_xact_lock(76143008)");
        for (const table of sources) {
            await c.prepare("run", `DROP TRIGGER IF EXISTS stats_dirty ON ${table}; DROP TRIGGER IF EXISTS stats_reset ON ${table}`);
            if (rollupsEnabled()) await c.prepare("run", `CREATE TRIGGER stats_dirty AFTER INSERT OR UPDATE OR DELETE ON ${table}
                FOR EACH ROW EXECUTE FUNCTION private.mark_statistics_dirty();
                CREATE TRIGGER stats_reset AFTER TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION private.mark_statistics_dirty()`);
        }
        if (!rollupsEnabled()) await c.prepare("run", "UPDATE private.statistics_rollup_state SET ready=false,identity=''");
    });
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
        SELECT contributor_public_id,stat_date,category,sum(skip_count),sum(saved_ms) FROM private.segment_daily_stats d
        WHERE contributor_public_id=ANY(?::text[]) AND service='YouTube' AND action_type='skip'
            AND NOT EXISTS (SELECT 1 FROM public."sponsorTimes" s WHERE s."UUID"=d.segment_uuid AND s."shadowHidden"=1)
            AND NOT EXISTS (SELECT 1 FROM public."archivedSponsorTimes" a WHERE a."UUID"=d.segment_uuid AND a."shadowHidden"=1)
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

async function refreshDays(c: QueryExecutor, dates: Set<string>) {
    if (dates.size) {
        const filter = "stat_date=ANY(?::date[])";
        const params = [[...dates]];
        await c.prepare("run", `DELETE FROM private.dashboard_daily_stats WHERE ${filter}`, params);
        await c.prepare("run", `INSERT INTO private.dashboard_daily_stats
            SELECT stat_date,sum(submissions),sum(public_skips),sum(public_saved_ms),sum(skips),sum(saved_ms),
            count(*) FILTER(WHERE skips>0 AND user_id ~ '^[a-f0-9]{64}$') FROM private.contributor_daily_stats
            WHERE ${filter} GROUP BY stat_date`, params);
    }
}

async function refreshCategories(c: QueryExecutor) {
    await c.prepare("run", "DELETE FROM private.dashboard_category_stats");
    await c.prepare("run", `INSERT INTO private.dashboard_category_stats SELECT category,sum(submissions),sum(skips),sum(saved_ms)
        FROM private.contributor_totals GROUP BY 1`);
}

export function refreshRollups(now = Date.now()): Promise<boolean> {
    if (!rollupsEnabled()) return Promise.resolve(false);
    return withTransaction(async c => {
        await c.prepare("run", "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        await c.prepare("run", "SET LOCAL statement_timeout='30s'; SET LOCAL lock_timeout='2s'");
        if (!(await c.prepare("get", "SELECT pg_try_advisory_xact_lock(76143008) AS locked")).locked) return null;
        const state: Checkpoint = await c.prepare("get", `SELECT identity,phase,page_cursor,seed_until::text
            FROM private.statistics_rollup_state WHERE id`);
        if (state?.identity !== identity()) {
            await beginBootstrap(c, identity());
            return { phase: "owners" as const, backlog: true, count: 0 };
        }
        const { phase, page_cursor: cursor } = state;
        if (phase === "owners" || phase === "videos") {
            const limit = config.statistics.rollupSeedBatchSize;
            const page = phase === "owners" ? await seedOwners(c, cursor, limit) : await seedVideos(c, cursor, limit, now);
            await checkpoint(c, page.phase, page.cursor, now);
            return { phase: page.phase, backlog: true, count: Number(page.count) };
        }
        if (phase === "days") {
            // Contributor tables stay fixed until the last day is published. New writes queue normally.
            const days: { date: string }[] = await c.prepare("all", `SELECT stat_date::text AS date FROM (SELECT DISTINCT stat_date
                FROM private.contributor_daily_stats ${cursor === null ? "" : "WHERE stat_date>?"}
                ORDER BY stat_date LIMIT 31) page ORDER BY stat_date`, cursor === null ? [] : [cursor]);
            await refreshDays(c, new Set(days.map(row => row.date)));
            const more = days.length === 31;
            if (!more) await refreshCategories(c);
            const next = more ? "days" : "active";
            await checkpoint(c, next, more ? days[days.length-1].date : null, now);
            return { phase: next as Phase, backlog: more, count: days.length };
        }
        const initial = phase === "drain";
        const limit = initial ? config.statistics.rollupBatchSize : 2000;
        const bound = state.seed_until === null ? "" : "AND id<=?::bigint";
        const scope = state.seed_until === null ? [now] : [now,state.seed_until];
        await c.prepare("run", `CREATE TEMP TABLE stats_work(owner_id text,video_id text,usage_day date,
            view_uuid text,amount bigint,first_use boolean) ON COMMIT DROP`);
        // The cutoff selects owners, never individual events within an owner's rebuild.
        await c.prepare("run", `WITH owners AS (SELECT owner_id FROM private.statistics_dirty_targets WHERE due_at<=? ${bound}
                ORDER BY due_at,id LIMIT ?),
            claimed AS (DELETE FROM private.statistics_dirty_targets WHERE due_at<=? AND owner_id IN (SELECT owner_id FROM owners)
                RETURNING owner_id,video_id,usage_day,view_uuid,amount,first_use)
            INSERT INTO stats_work SELECT * FROM claimed`, [...scope,limit,now]);
        const work = await c.prepare("get", `SELECT count(*) AS n,
            array_agg(DISTINCT usage_day::text) FILTER(WHERE usage_day IS NOT NULL) AS days,
            array_agg(DISTINCT owner_id) FILTER(WHERE usage_day IS NULL AND view_uuid IS NULL) AS owners,
            array_agg(DISTINCT video_id) FILTER(WHERE video_id IS NOT NULL) AS videos FROM stats_work`);
        const owners: string[] = work.owners ?? [];
        const videos: string[] = work.videos ?? [];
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
        const backlog = work.n >= limit && (await c.prepare("get",
            `SELECT EXISTS(SELECT 1 FROM private.statistics_dirty_targets WHERE due_at<=? ${bound}) AS pending`, scope)).pending;
        const next = initial && !backlog ? "days" : phase;
        if (!initial && work.n) {
            await refreshDays(c, dates);
            await refreshCategories(c);
        }
        await checkpoint(c, next, null, now);
        return { phase: next, backlog: initial || backlog, count: Number(work.n) };
    }).then(result => {
        if (!result) return false;
        Object.assign(rollupMetrics, { phase: result.phase, ready: result.phase === "active", lastSuccess: now,
            lastRows: result.count, consecutiveErrors: 0 });
        return Boolean(result.backlog);
    });
}

export function retryDelay(failures: number): number {
    return Math.min(15 * 60000, Math.max(config.statistics.rollupIntervalMs, 30000) * 2 ** Math.min(5, failures - 1));
}

let timer: NodeJS.Timeout;
let running: Promise<void>;
let stopped = false;
export function startRollups(): void {
    if (!rollupsEnabled()) return;
    const schedule = (delay: number) => {
        if (stopped) return;
        rollupMetrics.nextAttempt = Date.now() + delay;
        timer = setTimeout(() => { running = tick(); }, delay);
    };
    const tick = async () => {
        try {
            const pool = db.getStats().pool;
            rollupMetrics.paused = db.highLoad() || pool.waiting > 0 || (pool.idle === 0 && pool.total >= config.postgres.max)
                || loadavg()[0] > availableParallelism() * 1.5;
            if (rollupMetrics.paused) return schedule(10000);
            const more = await refreshRollups();
            schedule(more ? config.statistics.rollupBatchDelayMs : config.statistics.rollupIntervalMs);
        } catch (error) {
            rollupMetrics.errors++;
            const delay = retryDelay(++rollupMetrics.consecutiveErrors);
            Logger.warn("Statistics refresh failed", { phase: rollupMetrics.phase, delay, reason: (error as Error).message });
            schedule(delay);
        }
    };
    schedule(3000);
}
export async function stopRollups(): Promise<void> {
    stopped = true;
    clearTimeout(timer);
    await running;
}
