import { Request, Response } from "express";
import { config } from "../config";
import { db } from "../databases/databases";
import { HashedUserID, UserID } from "../types/user.model";
import { getHashCache } from "../utils/HashCacheUtil";
import { Logger } from "../utils/logger";

const FIRST_YEAR = 2020;
const TAIPEI_OFFSET_MS = 8 * 3600 * 1000;
const TOP_VIDEOS = 3;

export interface WrappedVideo {
    videoID: string;
    title: string | null;
    skips: number;
}

export interface Wrapped {
    apiVersion: 1;
    year: number;
    userName: string | null;
    submissions: number;
    videos: number;
    skips: number;
    savedMs: number;
    categories: { category: string; segments: number }[];
    /** Submissions per month, January first (Taipei time). */
    months: number[];
    busiestDay: { date: string; submissions: number } | null;
    firstSubmission: string | null;
    topVideos: WrappedVideo[];
    /** The submission made soonest after its video was published. */
    fastest: { videoID: string; title: string | null; afterPublishMs: number } | null;
}

/** Current calendar year in Taipei time (UTC+8, no DST). */
export function taipeiYear(now = Date.now()): number {
    return new Date(now + TAIPEI_OFFSET_MS).getUTCFullYear();
}

function yearRange(year: number): [number, number] {
    return [Date.UTC(year, 0, 1) - TAIPEI_OFFSET_MS, Date.UTC(year + 1, 0, 1) - TAIPEI_OFFSET_MS];
}

const toNumber = (value: unknown): number => {
    const result = Number(value ?? 0);
    return Number.isFinite(result) && result > 0 ? result : 0;
};

// Shadow-hidden segments stay counted so the summary never reveals a shadow ban;
// removed (hidden) and downvoted segments do not count, matching public statistics.
const OWN_SEGMENTS = `FROM "sponsorTimes" s WHERE s."userID" = ? AND s."service" = 'YouTube'
    AND s."hidden" = 0 AND s."votes" > -2 AND s."timeSubmitted" >= ? AND s."timeSubmitted" < ?`;
const TAIPEI_DATE = `to_char(to_timestamp(s."timeSubmitted" / 1000.0) AT TIME ZONE 'Asia/Taipei', 'YYYY-MM-DD')`;

export async function buildWrapped(userID: HashedUserID, year: number): Promise<Wrapped> {
    const [start, end] = yearRange(year);
    const range = [userID, start, end];
    const cap = Number.isFinite(config.maxRewardTimePerSegmentInSeconds)
        ? Math.max(0, config.maxRewardTimePerSegmentInSeconds) : 600;

    const totals: { category: string | null; segments: string; videos: string; skips: string; savedMs: string }[] =
        await db.prepare("all", `SELECT s."category", COUNT(*) AS "segments", COUNT(DISTINCT s."videoID") AS "videos",
            COALESCE(SUM(CASE WHEN s."actionType" = 'skip' THEN GREATEST(0, s."views") ELSE 0 END), 0) AS "skips",
            COALESCE(SUM(CASE WHEN s."actionType" = 'skip' THEN GREATEST(0, s."views")::numeric *
                ROUND((LEAST(?, GREATEST(0, s."endTime" - s."startTime")) * 1000)::numeric) ELSE 0 END), 0) AS "savedMs"
            ${OWN_SEGMENTS} GROUP BY GROUPING SETS ((), (s."category"))`, [cap, ...range], { useReplica: true });
    const total = totals.find(row => row.category === null);
    const submissions = toNumber(total?.segments);

    const userName = (await db.prepare("get", `SELECT "userName" FROM "userNames" WHERE "userID" = ?`,
        [userID], { useReplica: true }))?.userName?.trim().slice(0, 512) || null;
    const empty: Wrapped = {
        apiVersion: 1, year, userName, submissions: 0, videos: 0, skips: 0, savedMs: 0, categories: [],
        months: Array(12).fill(0), busiestDay: null, firstSubmission: null, topVideos: [], fastest: null,
    };
    if (submissions === 0) return empty;

    const days: { date: string; segments: string }[] = await db.prepare("all",
        `SELECT ${TAIPEI_DATE} AS "date", COUNT(*) AS "segments" ${OWN_SEGMENTS} GROUP BY 1`, range, { useReplica: true });
    const months = Array(12).fill(0);
    let busiestDay: Wrapped["busiestDay"] = null;
    for (const day of days) {
        const count = toNumber(day.segments);
        months[Number(day.date.slice(5, 7)) - 1] += count;
        if (!busiestDay || count > busiestDay.submissions || (count === busiestDay.submissions && day.date < busiestDay.date)) {
            busiestDay = { date: day.date, submissions: count };
        }
    }
    const firstSubmission = days.map(day => day.date).sort()[0] ?? null;

    const title = `(SELECT v."title" FROM "videoInfo" v WHERE v."videoID" = s."videoID" AND v."title" <> ''
        ORDER BY v."part" LIMIT 1)`;
    const topVideos: { videoID: string; title: string | null; skips: string }[] = await db.prepare("all",
        `SELECT s."videoID", MAX(${title}) AS "title",
            SUM(CASE WHEN s."actionType" = 'skip' THEN GREATEST(0, s."views") ELSE 0 END) AS "skips"
        ${OWN_SEGMENTS} GROUP BY s."videoID" HAVING SUM(CASE WHEN s."actionType" = 'skip' THEN GREATEST(0, s."views") ELSE 0 END) > 0
        ORDER BY "skips" DESC, s."videoID" LIMIT ${TOP_VIDEOS}`, range, { useReplica: true });

    const fastest: { videoID: string; title: string | null; diff: string } | undefined = await db.prepare("get",
        `SELECT s."videoID", ${title} AS "title", s."timeSubmitted" - p."published" * 1000 AS "diff"
        FROM "sponsorTimes" s JOIN LATERAL (SELECT MIN(v."published") AS "published" FROM "videoInfo" v
            WHERE v."videoID" = s."videoID" AND v."published" > 0) p ON p."published" IS NOT NULL
        WHERE s."userID" = ? AND s."service" = 'YouTube' AND s."hidden" = 0 AND s."votes" > -2
            AND s."timeSubmitted" >= ? AND s."timeSubmitted" < ? AND s."timeSubmitted" >= p."published" * 1000
        ORDER BY "diff", s."videoID" LIMIT 1`, range, { useReplica: true });

    return {
        ...empty,
        submissions,
        videos: toNumber(total?.videos),
        skips: toNumber(total?.skips),
        savedMs: toNumber(total?.savedMs),
        categories: totals.filter(row => row.category !== null)
            .map(row => ({ category: row.category as string, segments: toNumber(row.segments) }))
            .sort((a, b) => b.segments - a.segments || (a.category < b.category ? -1 : 1)),
        months,
        busiestDay,
        firstSubmission,
        topVideos: topVideos.map(row => ({ videoID: row.videoID, title: row.title || null, skips: toNumber(row.skips) })),
        fastest: fastest ? { videoID: fastest.videoID, title: fastest.title || null, afterPublishMs: toNumber(fastest.diff) } : null,
    };
}

export async function getWrapped(req: Request, res: Response): Promise<Response> {
    res.set("Cache-Control", "private, no-store");
    const userID = req.query.userID;
    const yearText = req.query.year ?? String(taipeiYear() - 1);
    const year = typeof yearText === "string" && /^\d{4}$/.test(yearText) ? Number(yearText) : NaN;
    // A private userID proves ownership; the summary is never available by public ID.
    if (typeof userID !== "string" || !userID.trim() || userID.length < config.minUserIDLength || userID.length > 256
        || !(year >= FIRST_YEAR && year <= taipeiYear())) {
        return res.status(400).send({ error: "invalid_wrapped_query" });
    }
    try {
        const hashed = await getHashCache(userID as UserID);
        return res.send(await buildWrapped(hashed, year));
    } catch (err) {
        Logger.error(`Wrapped unavailable: ${err}`);
        return res.status(503).set("Retry-After", "30").send({ error: "wrapped_temporarily_unavailable" });
    }
}
