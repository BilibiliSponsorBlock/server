import { config } from "../../config";
import { randomUUID } from "crypto";
import redis from "../redis/redis";
import type { LeaderboardSort, WebContributor } from "../webStatistics";

// Immutable, expiring keys keep pagination consistent across a five-minute snapshot.
// Negative scores allow ZRANGE to break ties by ascending public ID.
const pending = new Map<string, Promise<void>>();
export async function rankedPage(key: string, sort: LeaderboardSort, list: WebContributor[], start: number, limit: number) {
    if (start >= list.length) return [];
    if (!config.redis.enabled || !config.statistics.redisLeaderboardEnabled) return;
    const metric = sort === "saved" ? "savedMs" : sort;
    const name = `stats:rank:v3:${key}:${sort}`;
    const read = async () => {
        const ids = await redis.sendCommand(["ZRANGE", name, String(start), String(start + limit - 1)]) as unknown as string[];
        if (!Array.isArray(ids) || ids.length !== Math.min(limit, list.length - start)) return;
        const page = ids.map(id => list[Number(id.slice(65))]);
        if (page.every((row, i) => row?.publicUserID === ids[i].slice(0, 64))) return page;
    };
    try {
        const hit = await read();
        if (hit) return hit;
        if (!pending.has(name)) {
            if (pending.size >= 4) return;
            const build = async () => {
                const temp = `${name}:${randomUUID()}`;
                for (let i = 0; i < list.length; i += 500) {
                    const entries = list.slice(i, i + 500).flatMap((row,j) => [String(-row[metric]),`${row.publicUserID}:${i+j}`]);
                    await redis.sendCommand(["EVAL", `redis.call('ZADD',KEYS[1],unpack(ARGV)); return redis.call('EXPIRE',KEYS[1],1800)`, "1",temp,...entries]);
                }
                if (Number(await redis.sendCommand(["ZCARD",temp])) === list.length) await redis.sendCommand(["RENAME",temp,name]);
            };
            pending.set(name, build().finally(() => pending.delete(name)));
        }
        await pending.get(name);
        return await read();
    } catch { return; } // The immutable SQL snapshot remains available when Redis is unavailable.
}
