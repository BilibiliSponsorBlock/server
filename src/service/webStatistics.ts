import { config } from "../config";
import { db } from "../databases/databases";
import { QueryExecutor, withTransaction } from "../databases/transaction";
import { contributionDate, contributionStatsAvailable } from "../routes/getContributionStats";
import { QueryCacher } from "../utils/queryCacher";

const DAY = 86400000;
const WINDOW = 300000;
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
    key: string;
    expiresAt: number;
    snapshot: Snapshot;
    rankings: Rankings;
    categoryRankings: Record<string, Rankings>;
}
interface AggregateRow {
    kind: number;
    userID: string;
    userName: string | null;
    category: string;
    date: string;
    segments: string | number;
    videos: string | number;
    skips: string | number;
    savedMs: string | number;
}

// A single completed snapshot also works when Redis is disabled or unavailable.
// No per-page cache: arbitrary pagination cannot multiply full-table scans or cache entries.
let completed: CachedSnapshot | undefined;
const pending = new Map<string, Promise<CachedSnapshot>>();
let activeReads = 0;
let generation = 0;

export function invalidateWebStatistics(): void {
    generation++;
    completed = undefined;
    pending.clear();
}

function number(value: string | number): number {
    const result = Number(value);
    if (!Number.isFinite(result) || result < 0) throw new Error("invalid_statistics_value");
    return result;
}

function readSnapshot(now: number, startedAt: string | null, cap: number): Promise<Snapshot> {
    const today = contributionDate(now);
    const todayStart = Date.parse(`${today}T00:00:00+08:00`);
    const first = todayStart - 13 * DAY;
    const read = async (connection: QueryExecutor): Promise<Snapshot> => {
        if (!config.readOnly) {
            await connection.prepare("run", "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
            await connection.prepare("run", "SET LOCAL statement_timeout = '10s'");
        }
        // GROUPING SETS reads the public segment table once for all five summaries.
        // The historical bucket is collapsed to NULL, keeping the result bounded to
        // contributors x categories + categories + fourteen days, rather than returning segments.
        // kind: 7 = total, 6 = per date, 5 = per category, 3 = per contributor,
        // 1 = per contributor and category.
        const rows: AggregateRow[] = await connection.prepare("all", `WITH eligible AS (
            SELECT "userID", "category", "videoID", "actionType", "views", "startTime", "endTime",
                CASE WHEN "timeSubmitted" >= ? THEN
                    to_char(to_timestamp("timeSubmitted" / 1000.0) AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD')
                END AS "date"
            FROM public."sponsorTimes"
            WHERE "service" = 'YouTube' AND "hidden" = 0 AND "shadowHidden" = 0
                AND "votes" > -2 AND "timeSubmitted" <= ?
        ), aggregates AS (
            SELECT GROUPING("userID", "category", "date") AS "kind", "userID", "category", "date",
                COUNT(*) AS "segments", COUNT(DISTINCT "videoID") AS "videos",
                COALESCE(SUM(CASE WHEN "actionType" = 'skip' THEN GREATEST(0, "views") ELSE 0 END), 0) AS "skips",
                COALESCE(SUM(CASE WHEN "actionType" = 'skip' THEN GREATEST(0, "views")::numeric *
                    ROUND((LEAST(?, GREATEST(0, "endTime" - "startTime")) * 1000)::numeric)
                    ELSE 0 END), 0) AS "savedMs"
            FROM eligible GROUP BY GROUPING SETS ((), ("userID"), ("category"), ("date"), ("userID", "category"))
            HAVING GROUPING("userID", "category", "date") NOT IN (1, 3) OR "userID" ~ '^[a-f0-9]{64}$'
        ) SELECT a.*, n."userName" FROM aggregates a LEFT JOIN public."userNames" n
            ON a."kind" IN (1, 3) AND n."userID" = a."userID"`, [first, now, cap]);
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
            const daily = await connection.prepare("all", `SELECT CAST(d."stat_date" AS TEXT) AS "date",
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
                totals: { contributors: contributors.length, segments: number(total.segments), videos: number(total.videos),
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

/** One snapshot and stable orderings (overall and per category) shared by both routes for five minutes. */
export async function getWebStatistics(): Promise<CachedSnapshot> {
    const readGeneration = generation;
    const now = Date.now();
    const expiresAt = (Math.floor(now / WINDOW) + 1) * WINDOW;
    const startedAt = contributionStatsAvailable() ? config.contributionStats.collectionStartedAt : null;
    const cap = Number.isFinite(config.maxRewardTimePerSegmentInSeconds)
        ? Math.max(0, config.maxRewardTimePerSegmentInSeconds) : 600;
    const key = `web.stats.v2.YouTube.${Math.floor(now / WINDOW)}.${startedAt === null ? "disabled" : Date.parse(startedAt)}.${cap}`;
    if (completed?.key === key && completed.expiresAt > now) return completed;
    let task = pending.get(key);
    if (task === undefined) {
        if (pending.size >= 2) throw new Error("web_stats_busy");
        task = (async () => {
            const snapshot = await QueryCacher.get(async () => {
                const pool = db.getStats().pool;
                if (activeReads >= 1 || (pool.idle === 0 && pool.total >= (config.postgres.max || 10))) {
                    throw new Error("web_stats_busy");
                }
                activeReads++;
                try { return await readSnapshot(now, startedAt, cap); }
                finally { activeReads--; }
            }, key, Math.max(1, Math.floor((expiresAt - now) / 1000)));
            const rank = (list: WebContributor[]): Rankings => {
                const order = (metric: "submissions" | "skips" | "savedMs") => [...list]
                    .sort((a, b) => b[metric] - a[metric] || compareID(a.publicUserID, b.publicUserID));
                return { submissions: order("submissions"), saved: order("savedMs"), skips: order("skips") };
            };
            const categoryRankings: Record<string, Rankings> = {};
            for (const [category, list] of Object.entries(snapshot.categoryContributors ?? {})) {
                categoryRankings[category] = rank(list);
            }
            const result = { key, expiresAt, snapshot, rankings: rank(snapshot.contributors), categoryRankings };
            if (readGeneration === generation && expiresAt > Date.now()) completed = result;
            return result;
        })();
        pending.set(key, task);
    }
    try { return await task; }
    finally { if (pending.get(key) === task) pending.delete(key); }
}
