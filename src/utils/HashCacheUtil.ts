import { hashInWorker } from "./cpuQueue";
import { LRUCache } from "lru-cache";
import crypto from "crypto";
import { config } from "../config";
import redis from "../service/redis/redis";
import { shaHashKey } from "../service/redis/redisKeys";
import { HashedValue } from "../types/hash.model";
import { HashedIP, IPAddress } from "../types/segments.model";
import { Logger } from "./logger";

const defaultedHashTimes = 5000;
const cachedHashTimes = defaultedHashTimes - 1;
const localHashes = new LRUCache<string, HashedValue>({ max: 10000, ttl: 600000 });
const pendingHashes = new Map<string, Promise<HashedValue>>();

export async function getHashCache<T extends string>(value: T, times = defaultedHashTimes): Promise<T & HashedValue> {
    if (times === defaultedHashTimes) {
        const hashKey = getHash(value, 1);
        const hit = !config.redis?.disableHashCache && localHashes.get(hashKey);
        if (hit) return hit as T & HashedValue;
        let pending = pendingHashes.get(hashKey);
        if (pending === undefined) {
            pending = Promise.resolve().then(() => getFromRedis(hashKey)).then(result => {
                if (!config.redis?.disableHashCache) localHashes.set(hashKey, result);
                return result;
            }).finally(() => {
                if (pendingHashes.get(hashKey) === pending) pendingHashes.delete(hashKey);
            });
            pendingHashes.set(hashKey, pending);
        }
        return await pending as T & HashedValue;
    }
    return getHash(value, times);
}

async function getFromRedis<T extends string>(key: HashedValue): Promise<T & HashedValue> {
    const redisKey = shaHashKey(key);

    if (!config.redis?.disableHashCache) {
        try {
            const reply = await redis.get(redisKey);

            if (reply) {
                Logger.debug(() => `Hash cache hit: ${redisKey}`);
                return reply as T & HashedValue;
            }
        } catch (err) /* istanbul ignore next */ {
            Logger.error(err as string);
        }
    }

    // Otherwise, calculate it
    const data = await hashInWorker({ hash: key, rounds: cachedHashTimes });

    if (!config.redis?.disableHashCache) {
        redis.set(redisKey, data).catch(/* istanbul ignore next */ (err) => Logger.error(err));
    }

    return data as T & HashedValue;
}

export function getHash<T extends string>(value: T, times = 5000): T & HashedValue {
    if (times <= 0) return "" as T & HashedValue;

    for (let i = 0; i < times; i++) {
        const hashCreator = crypto.createHash("sha256");
        value = hashCreator.update(value).digest("hex") as T;
    }

    return value as T & HashedValue;
}

export async function getHashedIP(ip: IPAddress): Promise<HashedIP> {
    return (await getHashCache(ip + config.globalSalt)) as HashedIP;
}
