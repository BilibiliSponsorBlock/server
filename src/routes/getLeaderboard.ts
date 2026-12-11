import { Request, Response } from "express";
import { config } from "../config";
import { getWebStatistics, LeaderboardSort, WebStatisticsUnavailable } from "../service/webStatistics";
import { setContributionCacheHeaders } from "../utils/cacheHeaders";
import { Logger } from "../utils/logger";

function positiveInteger(value: unknown, fallback: number, maximum: number): number | null {
    if (value === undefined) return fallback;
    if (typeof value !== "string" || !/^[1-9]\d*$/.test(value)) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed <= maximum ? parsed : null;
}

export async function getLeaderboard(req: Request, res: Response): Promise<Response> {
    setContributionCacheHeaders(res);
    const sort = req.query.sort ?? "submissions";
    const page = positiveInteger(req.query.page, 1, 10000);
    const limit = positiveInteger(req.query.limit, 20, 50);
    const category = req.query.category ?? null;
    if ((sort !== "submissions" && sort !== "saved" && sort !== "skips") || page === null || limit === null
        || (category !== null && (typeof category !== "string" || !config.categoryList.includes(category)))) {
        return res.status(400).send({ error: "invalid_leaderboard_query" });
    }
    try {
        const result = await getWebStatistics();
        const rankings = category === null ? result.rankings : result.categoryRankings[category as string];
        const ranking = rankings?.[sort as LeaderboardSort] ?? [];
        const offset = (page - 1) * limit;
        const rows = ranking.slice(offset, offset + limit).map((row, index) => ({ rank: offset + index + 1, ...row }));
        setContributionCacheHeaders(res, (result.expiresAt - Date.now()) / 1000);
        return res.send({
            apiVersion: 1, generatedAt: result.snapshot.overview.generatedAt, sort, category, rows,
            pagination: { page, limit, total: ranking.length, totalPages: Math.ceil(ranking.length / limit) },
        });
    } catch (error) {
        if (!(error instanceof WebStatisticsUnavailable)) Logger.warn("Web leaderboard statistics unavailable");
        const retryAfter = error instanceof WebStatisticsUnavailable ? error.retryAfter : "60";
        return res.status(503).set("Retry-After", retryAfter).send({ error: "web_stats_temporarily_unavailable" });
    }
}
