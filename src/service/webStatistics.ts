import { RollupPending, rollupsEnabled, useRollups } from "./statistics/rollups";
import { config } from "../config";
import { db } from "../databases/databases";
import { QueryExecutor, withTransaction } from "../databases/transaction";
import { contributionDate, contributionStatsAvailable } from "../routes/getContributionStats";
import { QueryCacher } from "../utils/queryCacher";
import { Logger } from "../utils/logger";

const DAY = 86400000;
const WINDOW = 300000;
const FAILURE_COOLDOWN = 60000;
const MAX_SNAPSHOT_AGE = 30 * 60000;
export type LeaderboardSort = "submissions" | "saved" | "skips";

export interface WebContributor {
    publicUserID: string;
    userName: string;
    submissions: number;
    skips: number;
    savedMs: number;
}

export interface WebOverview {
    apiVersion: 1;
    generatedAt: string;
    totals: { contributors: number; segments: number; videos: number; skips: number; savedMs: number };
    collection: { enabled: boolean; startedAt: string | null };
    history: { date: string; submissions: number; skips: number | null; savedMs: number | null }[];
    categories: { category: string; segments: number }[];
}

interface Snapshot {
    overview: WebOverview;
    contributors: WebContributor[];
    /** The same per-contributor totals, restricted to one category. */
    categoryContributors: Record<string, WebContributor[]>;
}
type Rankings = Record<LeaderboardSort, WebContributor[]>;
interface CachedSnapshot {
    identity: string;
    expiresAt: number;
    staleUntil: number;
    snapshot: Snapshot;
    rankings: Rankings;
    categoryRankings: Record<string, Rankings>;
}
interface AggregateRow {
    kind: number;
    contributors?: number;
    userID: string;
    userName: string | null;
    category: string;
    date: string;
    segments: string | number;
    videos: string | number;
    skips: string | number;
    savedMs: string | number;
}

// The small public overview must not wait on a cold full leaderboard or share its failure cooldown.
interface SnapshotCache {
    completed?: CachedSnapshot;
    pending?: { identity: string; generation: number; promise: Promise<CachedSnapshot> };
    retryAt: number;
}
const fullCache: SnapshotCache = { retryAt: 0 };
const overviewCache: SnapshotCache = { retryAt: 0 };
let generation = 0;

export class WebStatisticsUnavailable extends Error {
    constructor(private readonly retryAt: number) {
        super("web_stats_temporarily_unavailable");
    }

    get retryAfter(): string {
        return String(Math.max(1, Math.ceil((this.retryAt - Date.now()) / 1000)));
    }
}

export function invalidateWebStatistics(): void {
    generation++;
    fullCache.completed = overviewCache.completed = undefined;
    // Keep admission occupied until the actual query settles. Invalidation is not cancellation.
}

function number(value: string | number): number {
    const result = Number(value);
    if (!Number.isFinite(result) || result < 0) throw new Error("invalid_statistics_value");
    return result;
}

function readSnapshot(now: number, startedAt: string | null, cap: number, overviewOnly: boolean): Promise<Snapshot> {
    const today = contributionDate(now);
    const todayStart = Date.parse(`${today}T00:00:00+08:00`);
    const first = todayStart - 13 * DAY;
    const read = async (connection: QueryExecutor): Promise<Snapshot> => {
        if (!config.readOnly) {
            await connection.prepare("run", "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
            await connection.prepare("run", "SET LOCAL statement_timeout = '10s'");
        }
        // DISTINCT is needed only for the global video count. Keeping it out of the
        // contributor aggregates permits hashing instead of sorting every grouping set.
        // Reuse user/category totals for the other lifetime summaries; only recent dates
        // need another pass over eligible rows. Internal IDs still count toward totals.
        // kind: 7 = total, 6 = per date, 5 = per category, 3 = per contributor,
        // 1 = per contributor and category.
        const rolled = await useRollups(connection, now);
        const compact = rolled && overviewOnly;
        const rows: AggregateRow[] = compact ? await connection.prepare("all", `
            SELECT 7 AS kind,NULL::text AS category,NULL::text AS date,coalesce(sum(submissions),0) AS segments,
                (SELECT count(*) FROM private.dashboard_video_refs) AS videos,
                coalesce(sum(skips),0) AS skips,coalesce(sum(saved_ms),0) AS "savedMs",
                (SELECT count(*) FROM (SELECT DISTINCT user_id FROM private.contributor_totals) AS owners
                    WHERE length(user_id)=64 AND user_id COLLATE "C" !~ '[^a-f0-9]') AS contributors
            FROM private.dashboard_category_stats
            UNION ALL SELECT 5,category,NULL,submissions,0,0,0,NULL FROM private.dashboard_category_stats
            UNION ALL SELECT 6,NULL,stat_date::text,submissions,0,0,0,NULL FROM private.dashboard_daily_stats
                WHERE stat_date BETWEEN ? AND ?`, [contributionDate(first),today]) : rolled ? await connection.prepare("all", `WITH aggregates AS (
            SELECT 7 AS kind,NULL::text AS "userID",NULL::text AS category,NULL::text AS date,
                coalesce(sum(submissions),0) AS segments,(SELECT count(*) FROM private.dashboard_video_refs) AS videos,
                coalesce(sum(skips),0) AS skips,coalesce(sum(saved_ms),0) AS "savedMs" FROM private.dashboard_category_stats
            UNION ALL SELECT 5,NULL,category,NULL,submissions,0,0,0 FROM private.dashboard_category_stats
            UNION ALL SELECT 6,NULL,NULL,stat_date::text,submissions,0,0,0 FROM private.dashboard_daily_stats WHERE stat_date BETWEEN ? AND ?
            UNION ALL SELECT CASE WHEN grouping(category)=1 THEN 3 ELSE 1 END,user_id,category,NULL,
                sum(submissions),0,sum(skips),sum(saved_ms) FROM private.contributor_totals
                WHERE user_id ~ '^[a-f0-9]{64}$' GROUP BY GROUPING SETS ((user_id),(user_id,category))
        ) SELECT a.*,n."userName" FROM aggregates a LEFT JOIN public."userNames" n USING("userID")
            ORDER BY a.kind,a.category,a."userID"`, [contributionDate(first),today]) : await connection.prepare("all", `WITH eligible AS (
            SELECT "userID", "category", "videoID",
                CASE WHEN "timeSubmitted" >= ? THEN
                    to_char(to_timestamp("timeSubmitted" / 1000.0) AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD')
                END AS "date",
                CASE WHEN "actionType" = 'skip' THEN GREATEST(0, "views") ELSE 0 END AS "skips",
                CASE WHEN "actionType" = 'skip' THEN GREATEST(0, "views")::numeric *
                    ROUND((LEAST(?, GREATEST(0, "endTime" - "startTime")) * 1000)::numeric)
                    ELSE 0 END AS "savedMs"
            FROM public."sponsorTimes"
            WHERE "service" = 'YouTube' AND "hidden" = 0 AND "shadowHidden" = 0
                AND "votes" > -2 AND "timeSubmitted" <= ?
        ), by_user_category AS (
            SELECT "userID", "category", COUNT(*) AS "segments",
                SUM("skips") AS "skips", SUM("savedMs") AS "savedMs"
            FROM eligible GROUP BY "userID", "category"
        ), aggregates AS (
            SELECT 7 AS "kind", NULL::text AS "userID", NULL::text AS "category", NULL::text AS "date",
                COALESCE(SUM("segments"), 0) AS "segments",
                (SELECT COUNT(DISTINCT "videoID") FROM eligible) AS "videos",
                COALESCE(SUM("skips"), 0) AS "skips", COALESCE(SUM("savedMs"), 0) AS "savedMs"
            FROM by_user_category
            UNION ALL
            SELECT 3, "userID", NULL, NULL, SUM("segments"), 0, SUM("skips"), SUM("savedMs")
            FROM by_user_category WHERE "userID" ~ '^[a-f0-9]{64}$' GROUP BY "userID"
            UNION ALL
            SELECT 1, "userID", "category", NULL, "segments", 0, "skips", "savedMs"
            FROM by_user_category WHERE "userID" ~ '^[a-f0-9]{64}$'
            UNION ALL
            SELECT 5, NULL, "category", NULL, SUM("segments"), 0, 0, 0
            FROM by_user_category GROUP BY "category"
            UNION ALL
            SELECT 6, NULL, NULL, "date", COUNT(*), 0, 0, 0
            FROM eligible WHERE "date" IS NOT NULL GROUP BY "date"
        ) SELECT a.*, n."userName" FROM aggregates a LEFT JOIN public."userNames" n
            ON a."kind" IN (1, 3) AND n."userID" = a."userID"`, [first, cap, now]);
        const total = rows.find(row => Number(row.kind) === 7);
        if (!total) throw new Error("missing_statistics_total");
        const contributor = (row: AggregateRow): WebContributor => ({
            publicUserID: row.userID,
            userName: row.userName?.trim().slice(0, 512) || row.userID,
            submissions: number(row.segments), skips: number(row.skips), savedMs: number(row.savedMs),
        });
        const contributors = rows.filter(row => Number(row.kind) === 3).map(contributor);
        const categoryContributors: Record<string, WebContributor[]> = {};
        for (const row of rows) {
            if (Number(row.kind) !== 1) continue;
            (categoryContributors[row.category] ??= []).push(contributor(row));
        }
        const submissions = new Map(rows.filter(row => Number(row.kind) === 6 && row.date)
            .map(row => [row.date, number(row.segments)]));
        const impact = new Map<string, { skips: number; savedMs: number }>();
        if (startedAt !== null) {
            const started = Date.parse(startedAt);
            const startDate = contributionDate(started);
            const startMidnight = Date.parse(`${startDate}T00:00:00+08:00`);
            // Without a coverage ledger we cannot reconstruct the uncollected part of
            // the initial day, nor assert that an entirely absent day is a real zero.
            const firstCoveredDate = contributionDate(startMidnight + (started === startMidnight ? 0 : DAY));
            const daily = rolled ? await connection.prepare("all", `SELECT stat_date::text AS date,skips,saved_ms AS "savedMs"
                FROM private.dashboard_daily_stats WHERE stat_date BETWEEN ? AND ? AND stat_date>=? AND skips IS NOT NULL`,
            [contributionDate(first),today,firstCoveredDate]) : await connection.prepare("all", `SELECT CAST(d."stat_date" AS TEXT) AS "date",
                COALESCE(SUM(CASE WHEN s."UUID" IS NOT NULL THEN d."skip_count" ELSE 0 END), 0) AS "skips",
                COALESCE(SUM(CASE WHEN s."UUID" IS NOT NULL THEN d."saved_ms" ELSE 0 END), 0) AS "savedMs"
                FROM private."segment_daily_stats" d LEFT JOIN public."sponsorTimes" s
                    ON s."UUID" = d."segment_uuid" AND s."userID" = d."contributor_public_id"
                    AND s."service" = d."service" AND s."actionType" = 'skip'
                    AND s."hidden" = 0 AND s."shadowHidden" = 0 AND s."votes" > -2 AND s."timeSubmitted" <= ?
                WHERE d."service" = 'YouTube' AND d."action_type" = 'skip'
                    AND d."stat_date" >= ? AND d."stat_date" >= ? AND d."stat_date" <= ?
                    AND d."updated_at" >= ? AND d."updated_at" <= ?
                GROUP BY d."stat_date"`, [now, contributionDate(first), firstCoveredDate, today, started, now]);
            for (const row of daily) impact.set(row.date, { skips: number(row.skips), savedMs: number(row.savedMs) });
        }
        const history: WebOverview["history"] = [];
        for (let time = first; time <= todayStart; time += DAY) {
            const date = contributionDate(time);
            const daily = impact.get(date);
            history.push({ date, submissions: submissions.get(date) ?? 0,
                skips: daily?.skips ?? null, savedMs: daily?.savedMs ?? null });
        }
        return {
            overview: {
                apiVersion: 1, generatedAt: new Date(now).toISOString(),
                totals: { contributors: compact ? number(total.contributors) : contributors.length, segments: number(total.segments), videos: number(total.videos),
                    skips: number(total.skips), savedMs: number(total.savedMs) },
                collection: { enabled: startedAt !== null, startedAt },
                history,
                categories: rows.filter(row => Number(row.kind) === 5)
                    .map(row => ({ category: row.category, segments: number(row.segments) }))
                    .sort((a, b) => b.segments - a.segments || compareID(a.category, b.category)),
            },
            contributors,
            categoryContributors,
        };
    };
    // Postgres.transaction rejects read-only deployments before running work.
    // Their overview needs just one public aggregation statement (daily data is off),
    // which already has a single-statement consistent snapshot.
    return config.readOnly ? read(db) : withTransaction(read);
}

const compareID = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

function statisticsSettings() {
    const startedAt = contributionStatsAvailable() ? config.contributionStats.collectionStartedAt : null;
    const cap = Number.isFinite(config.maxRewardTimePerSegmentInSeconds)
        ? Math.max(0, config.maxRewardTimePerSegmentInSeconds) : 600;
    return { startedAt, cap, identity: `${startedAt === null ? "disabled" : Date.parse(startedAt)}.${cap}.${config.readOnly}` };
}

/** Reuse the legacy shared snapshot when explicit raw-source reads are enabled. */
export async function getWebStatistics(overview = false): Promise<CachedSnapshot> {
    const overviewOnly = overview && rollupsEnabled();
    const cache = overviewOnly ? overviewCache : fullCache;
    const readGeneration = generation;
    const now = Date.now();
    const { startedAt, cap, identity } = statisticsSettings();
    const isCurrent = () => readGeneration === generation && statisticsSettings().identity === identity;
    const lastGood = () => isCurrent() && cache.completed?.identity === identity && cache.completed.staleUntil > Date.now()
        ? cache.completed : undefined;
    const cached = lastGood();
    if (cached && cached.expiresAt > now) return cached;
    if (cache.retryAt > now) {
        if (cached) return cached;
        throw new WebStatisticsUnavailable(cache.retryAt);
    }
    if (cache.pending && (cache.pending.generation !== readGeneration || cache.pending.identity !== identity)) {
        if (cached) return cached;
        throw new WebStatisticsUnavailable(now + 1000);
    }
    if (!cache.pending) {
        const expiresAt = (Math.floor(now / WINDOW) + 1) * WINDOW;
        const key = `web.stats.${overviewOnly ? "overview.v1" : "v3"}.YouTube.${Math.floor(now / WINDOW)}.${identity}`;
        const task = { identity, generation: readGeneration, promise: undefined as Promise<CachedSnapshot> };
        // Register before any asynchronous work, and retain this slot through invalidation.
        cache.pending = task;
        task.promise = Promise.resolve().then(async () => {
            const snapshot = await QueryCacher.get(async () => {
                if (!isCurrent()) throw new WebStatisticsUnavailable(Date.now() + 1000);
                const pool = db.getStats().pool;
                if (pool.idle === 0 && pool.total >= (config.postgres.max || 10)) {
                    throw new Error("web_stats_busy");
                }
                const result = await readSnapshot(now, startedAt, cap, overviewOnly);
                // Do not return obsolete DB data to QueryCacher for a Redis write.
                if (!isCurrent()) throw new WebStatisticsUnavailable(Date.now() + 1000);
                return result;
            }, key, Math.max(1, Math.floor((expiresAt - now) / 1000)));
            if (!isCurrent()) throw new WebStatisticsUnavailable(Date.now() + 1000);
            const generatedAt = Date.parse(snapshot.overview.generatedAt);
            const staleUntil = generatedAt + MAX_SNAPSHOT_AGE;
            if (!Number.isFinite(generatedAt) || generatedAt > Date.now() || staleUntil <= Date.now()) {
                throw new Error("invalid_statistics_timestamp");
            }
            const rank = (list: WebContributor[]): Rankings => {
                const order = (metric: "submissions" | "skips" | "savedMs") => [...list]
                    .sort((a, b) => b[metric] - a[metric] || compareID(a.publicUserID, b.publicUserID));
                const sorted = new Map<string, WebContributor[]>();
                const lazy = (field: "submissions" | "skips" | "savedMs") => {
                    if (!sorted.has(field)) sorted.set(field, order(field));
                    return sorted.get(field);
                };
                return { get submissions() { return lazy("submissions"); }, get saved() { return lazy("savedMs"); },
                    get skips() { return lazy("skips"); } };
            };
            const categoryRankings: Record<string, Rankings> = {};
            for (const [category, list] of Object.entries(snapshot.categoryContributors ?? {})) {
                categoryRankings[category] = rank(list);
            }
            cache.completed = { identity, expiresAt: (Math.floor(generatedAt / WINDOW) + 1) * WINDOW, staleUntil,
                snapshot, rankings: rank(snapshot.contributors), categoryRankings };
            cache.retryAt = 0;
            return cache.completed;
        }).catch(error => {
            if (error instanceof WebStatisticsUnavailable) throw error;
            if (error instanceof RollupPending) {
                cache.retryAt = Date.now() + 5000;
                throw new WebStatisticsUnavailable(cache.retryAt);
            }
            cache.retryAt = Date.now() + FAILURE_COOLDOWN;
            Logger.warn("Web statistics refresh failed; retrying after cooldown", {
                reason: (error instanceof Error ? error.message : String(error)).slice(0, 200),
                retryAfterSeconds: FAILURE_COOLDOWN / 1000,
            });
            throw new WebStatisticsUnavailable(cache.retryAt);
        }).finally(() => {
            if (cache.pending === task) cache.pending = undefined;
        });
    }
    try {
        const result = await cache.pending.promise;
        if (!isCurrent() || result.staleUntil <= Date.now()) throw new WebStatisticsUnavailable(Date.now() + 1000);
        return result;
    } catch (error) {
        const fallback = lastGood();
        if (fallback) return fallback;
        throw error;
    }
}
