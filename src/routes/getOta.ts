import { Request, Response } from "express";
import { config } from "../config";
import { OtaCache } from "../service/ota";

const cache = new OtaCache();

export function warmOtaConfig(): void {
    if (config.ota.enabled) void cache.get();
}

export async function getOta(_req: Request, res: Response): Promise<Response> {
    if (!config.ota.enabled) return res.status(503).set("Cache-Control", "no-store").send({ error: "ota_disabled" });
    const body = await cache.get();
    if (!body) return res.status(503).set("Cache-Control", "no-store").send({ error: "ota_unavailable" });
    return res.status(200).set("Cache-Control", "public, max-age=300").type("application/json").send(body);
}
