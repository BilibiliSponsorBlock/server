import { Response } from "express";
import { createHash } from "crypto";
import axios from "axios";
import { config } from "../../config";
import { setContributionCacheHeaders } from "../../utils/cacheHeaders";
import redis from "../redis/redis";
import { httpsOrigin } from "../mirror/transport";

export type PublicPanel = "overview" | "leaderboard" | "contributionStats" | "communityStats";
interface Snapshot { body: any; expires: number; generated: number }
const pending = new Map<string, Promise<Snapshot>>();
const lastGood = new Map<string, Snapshot>();
const windowMs = 300000;

async function load(panel: PublicPanel, url: string, key: string): Promise<Snapshot> {
    try {
        const raw = await redis.get(key);
        if (raw) {
            const cached: Snapshot = JSON.parse(raw);
            if (cached.expires > Date.now()) return cached;
        }
    } catch { /* Redis is optional. */ }
    const start = Date.now();
    // Never forward browser headers, cookies, credentials, or unrecognized query fields.
    const result = await axios.get(url, { timeout: 4000, maxRedirects: 0, proxy: false, maxContentLength: 2 * 1024 * 1024,
        headers: { Accept: "application/json", "X-BSB-Statistics-Proxy": "1" } });
    const body = result.data;
    const control = String(result.headers["cache-control"] ?? "");
    const ttl = Number(control.match(/s-maxage=(\d+)/i)?.[1] ?? 0) - Number(result.headers.age ?? 0);
    const generated = Date.parse(body?.generatedAt);
    if (body?.apiVersion !== 1 || (panel === "overview" && !Array.isArray(body.history))
        || (panel === "leaderboard" && !Array.isArray(body.rows))) throw new Error("Invalid statistics response");
    // Calendar-only responses have no generatedAt. The origin's remaining TTL still applies.
    const expires = /no-store/i.test(control) ? 0 : Math.min(start + ttl * 1000,
        (Math.floor(start / windowMs) + 1) * windowMs,
        Number.isFinite(generated) ? (Math.floor(generated / windowMs) + 1) * windowMs : Infinity);
    const snapshot = { body, expires, generated };
    const remaining = Math.floor((expires - Date.now()) / 1000);
    if (remaining > 0) void redis.setEx(key, remaining, JSON.stringify(snapshot)).catch(() => undefined);
    return snapshot;
}

export async function proxyPanel(res: Response, panel: PublicPanel, params: Record<string, string> = {}) {
    const url = new URL(`/api/${panel}`, httpsOrigin(config.mirror.primaryURL));
    url.search = new URLSearchParams(params).toString();
    const key = `panel.v3.${createHash("sha256").update(url.href).digest("hex")}`;
    const fallback = panel === "overview" || panel === "leaderboard";
    try {
        if (!pending.has(key)) {
            if (pending.size >= 32) throw new Error("Statistics proxy busy");
            pending.set(key, load(panel, url.href, key).finally(() => pending.delete(key)));
        }
        const snapshot = await pending.get(key);
        if (fallback && snapshot.expires > Date.now() && Number.isFinite(snapshot.generated)) {
            if (lastGood.size >= 128) lastGood.delete(lastGood.keys().next().value);
            lastGood.set(key, snapshot);
        }
        setContributionCacheHeaders(res, (snapshot.expires - Date.now()) / 1000);
        return res.send(snapshot.body);
    } catch (error) {
        setContributionCacheHeaders(res);
        const response = axios.isAxiosError(error) ? error.response : undefined;
        if (response && [400, 429].includes(response.status)) {
            if (response.headers["retry-after"]) res.set("Retry-After", String(response.headers["retry-after"]));
            return res.status(response.status).send(response.data);
        }
        const stale = lastGood.get(key);
        if (fallback && stale && Date.now() - stale.generated <= 1800000) return res.send(stale.body);
        const code = fallback ? "web_stats_temporarily_unavailable" : panel === "communityStats"
            ? "community_stats_temporarily_unavailable" : "stats_temporarily_unavailable";
        return res.status(503).set("Retry-After", "5").send({ error: response?.data?.error ?? code });
    }
}
