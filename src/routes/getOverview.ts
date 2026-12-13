import { proxyPanel } from "../service/statistics/proxy";
import { isMirror } from "../service/mirror/status";
import { Request, Response } from "express";
import { getWebStatistics, WebStatisticsUnavailable } from "../service/webStatistics";
import { setContributionCacheHeaders } from "../utils/cacheHeaders";
import { Logger } from "../utils/logger";

export async function getOverview(_req: Request, res: Response): Promise<Response> {
    setContributionCacheHeaders(res);
    if (isMirror()) return proxyPanel(res, "overview");
    try {
        const result = await getWebStatistics(true);
        setContributionCacheHeaders(res, (result.expiresAt - Date.now()) / 1000);
        return res.send(result.snapshot.overview);
    } catch (error) {
        if (!(error instanceof WebStatisticsUnavailable)) Logger.warn("Web overview statistics unavailable");
        const retryAfter = error instanceof WebStatisticsUnavailable ? error.retryAfter : "60";
        return res.status(503).set("Retry-After", retryAfter).send({ error: "web_stats_temporarily_unavailable" });
    }
}
