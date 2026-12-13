import { rankedPage } from "../service/statistics/rankings";
import { proxyPanel } from "../service/statistics/proxy";
import { isMirror } from "../service/mirror/status";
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
    if (isMirror()) return proxyPanel(res, "leaderboard", { sort, page: String(page), limit: String(limit),
        ...(category ? { category: String(category) } : {}) });
    try {
        const result = await getWebStatistics();
        const rankings = category === null ? result.rankings : result.categoryRankings[category as string];
        const list = category === null ? result.snapshot.contributors : result.snapshot.categoryContributors[category as string] ?? [];
        const offset = (page - 1) * limit;
        const pageRows = await rankedPage(`${result.snapshot.overview.generatedAt}:${category ?? "all"}`,
            sort as LeaderboardSort, list, offset, limit) ?? rankings?.[sort as LeaderboardSort]?.slice(offset, offset + limit) ?? [];
        const rows = pageRows.map((row, index) => ({ rank: offset + index + 1, ...row }));
        setContributionCacheHeaders(res, (result.expiresAt - Date.now()) / 1000);
        return res.send({
            apiVersion: 1, generatedAt: result.snapshot.overview.generatedAt, sort, category, rows,
            pagination: { page, limit, total: list.length, totalPages: Math.ceil(list.length / limit) },
        });
    } catch (error) {
        if (!(error instanceof WebStatisticsUnavailable)) Logger.warn("Web leaderboard statistics unavailable");
        const retryAfter = error instanceof WebStatisticsUnavailable ? error.retryAfter : "60";
        return res.status(503).set("Retry-After", retryAfter).send({ error: "web_stats_temporarily_unavailable" });
    }
}
