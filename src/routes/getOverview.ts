import { Request, Response } from "express";
import { getWebStatistics } from "../service/webStatistics";
import { setContributionCacheHeaders } from "../utils/cacheHeaders";
import { Logger } from "../utils/logger";

export async function getOverview(_req: Request, res: Response): Promise<Response> {
    setContributionCacheHeaders(res);
    try {
        const result = await getWebStatistics();
        setContributionCacheHeaders(res, (result.expiresAt - Date.now()) / 1000);
        return res.send(result.snapshot.overview);
    } catch {
        Logger.warn("Web overview statistics unavailable");
        return res.status(503).set("Retry-After", "5").send({ error: "web_stats_temporarily_unavailable" });
    }
}
