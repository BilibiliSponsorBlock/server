import { Request, Response } from "express";
import { BatchFull } from "../service/statistics/batch";
import { recordSegmentView } from "../service/segment/segmentDailyStats";

export async function viewedVideoSponsorTime(req: Request, res: Response): Promise<Response> {
    const UUID = req.query?.UUID ?? req.body?.UUID;
    if (typeof UUID !== "string" || !UUID) return res.sendStatus(400);

    try { await recordSegmentView(UUID); }
    catch (error) {
        if (error instanceof BatchFull) return res.set("Retry-After", "1").sendStatus(503);
        throw error;
    }
    return res.sendStatus(200);
}
