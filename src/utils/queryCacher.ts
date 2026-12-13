import { LRUCache } from "lru-cache";
import { config } from "../config";
import { operationContext } from "../databases/operationContext";
import { Service, VideoID, VideoIDHash } from "../types/segments.model";
import { Feature, HashedUserID } from "../types/user.model";
import { Logger } from "../utils/logger";
import redis, { onCacheInvalidation, TooManyActiveConnectionsError } from "../service/redis/redis";
import {
    portVideoByHashCacheKey,
    portVideoCacheKey,
    ratingHashKey,
    userFeatureKey,
} from "../service/redis/redisKeys";
import { getHash } from "./HashCacheUtil";

interface ReadResult<T> {
    data: T;
    dbStartTime?: number;
}
interface PendingRead {
    ttl: number;
    callers: number;
    promise: Promise<ReadResult<unknown>>;
}

const versions = new LRUCache<string, Date>({ maxSize: 4 * 1024 * 1024, max: 4096,
    sizeCalculation: (_, value) => Math.max(1, Buffer.byteLength(value)) });
const pendingReads = new Map<string, PendingRead>();
let cacheGeneration = 0;
/** Prevent reads started before replication from repopulating invalidated caches. */
function invalidatePendingReads(): void {
    cacheGeneration++;
    pendingReads.clear();
}

onCacheInvalidation((key) => {
    if (key === undefined) invalidatePendingReads();
    else pendingReads.delete(key);
});

// Redis payloads are JSON records; avoid another parse/serialization for each waiter.
// Database results may also contain dates or buffers, which need the general copier.
function copyResult<T>(value: T): T {
    if (value === null || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(copyResult) as T;
    if (Buffer.isBuffer(value)) return Buffer.from(value) as T;
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return structuredClone(value);
    const result = { ...value };
    for (const key of Object.keys(result) as (keyof T)[]) {
        if (result[key] !== null && typeof result[key] === "object") result[key] = copyResult(result[key]);
    }
    return result;
}

function read<T>(fetchFromDB: () => Promise<T>, key: string, ttl: number): Promise<ReadResult<T>> {
    let pending = pendingReads.get(key);
    if (!pending || pending.ttl !== ttl) {
        const generation = cacheGeneration;
        const task: PendingRead = { ttl, callers: 0, promise: undefined };
        pendingReads.set(key, task);
        // Register before starting I/O so concurrent callers join the entire load.
        task.promise = Promise.resolve().then(async () => {
            try {
                const reply = await redis.getWithCache(key);
                if (reply) {
                    Logger.debug(() => `Cache hit: ${key} (${reply.length} characters)`);
                    return { data: JSON.parse(reply) };
                }
            } catch (error) {
                if (error instanceof TooManyActiveConnectionsError) throw error;
            }

            const dbStartTime = Date.now();
            const data = await fetchFromDB();
            if (config.redis.enabled && generation === cacheGeneration && pendingReads.get(key) === task) {
                const serialized = JSON.stringify(data);
                const write = ttl >= 0
                    ? redis.setExWithCache(key, ttl || config.redis.expiryTime, serialized)
                    : redis.setWithCache(key, serialized);
                void write.catch((error) => Logger.error(error));
            }
            return { data, dbStartTime };
        }).finally(() => {
            if (pendingReads.get(key) === task) pendingReads.delete(key);
        });
        pending = task;
    }
    const task = pending;
    task.callers++;
    return task.promise.then((result) => ({
        ...result,
        // Callers may remove private fields or sort results. Never share mutable response data.
        // A single caller needs no copy; the task leaves the map before any result is delivered.
        data: (task.callers > 1 ? copyResult(result.data) : result.data) as T,
    }));
}

async function get<T>(fetchFromDB: () => Promise<T>, key: string, ttl = 0): Promise<T> {
    if (operationContext.getStore()) return fetchFromDB();
    return (await read(fetchFromDB, key, ttl)).data;
}

async function getTraced<T>(
    fetchFromDB: () => Promise<T>,
    key: string
): Promise<{
    data: T;
    startTime: number;
    dbStartTime?: number;
    endTime: number;
}> {
    const startTime = Date.now();
    if (operationContext.getStore()) return { data: await fetchFromDB(), startTime, dbStartTime: startTime, endTime: Date.now() };
    return { ...await read(fetchFromDB, key, 0), startTime, endTime: Date.now() };
}

/**
 * Gets from redis for all specified values and splits the result before adding it to redis cache
 */
async function getAndSplit<T, U extends string>(
    fetchFromDB: (values: U[]) => Promise<Array<T>>,
    keyGenerator: (value: U) => string,
    splitKey: string,
    values: U[]
): Promise<Array<T>> {
    if (operationContext.getStore()) return fetchFromDB(values);
    const generation = cacheGeneration;
    const cachedValues = await Promise.all(
        values.map(async (value) => {
            const key = keyGenerator(value);
            try {
                const reply = await redis.get(key);
                if (reply) {
                    Logger.debug(() => `Cache hit: ${key} (${reply.length} characters)`);
                    return { value, result: JSON.parse(reply) };
                }
            } catch (e) {} //eslint-disable-line no-empty
            return { value, result: null };
        })
    );

    const valuesToBeFetched = cachedValues.filter((cachedValue) => cachedValue.result === null).map((cachedValue) => cachedValue.value);
    let data: Array<T> = [];
    if (valuesToBeFetched.length > 0) {
        data = await fetchFromDB(valuesToBeFetched);
        if (config.redis.enabled && generation === cacheGeneration) {
            const newResults: Record<string, T[]> = Object.create(null);
            for (const item of data) {
                const splitValue = (item as unknown as Record<string, string>)[splitKey];
                const key = keyGenerator(splitValue as unknown as U);
                newResults[key] ??= [];
                newResults[key].push(item);
            }
            for (const value of valuesToBeFetched) {
                newResults[keyGenerator(value)] ??= [];
            }
            for (const key in newResults) {
                void redis.setEx(key, config.redis.expiryTime, JSON.stringify(newResults[key])).catch((err) => Logger.error(err));
            }
        }
    }
    return data.concat(...cachedValues.map((cachedValue) => cachedValue.result).filter((result) => result !== null));
}

function clearKey(key: string): void {
    pendingReads.delete(key);
    redis.del(key).catch((err) => Logger.error(err));
}

async function getKeyLastModified(key: string): Promise<Date> {
    if (!config.redis?.enabled) return Promise.reject("ETag - Redis not enabled");
    return await redis
        .getWithCache(key)
        .then((value) => {
            if (value === null) return null;
            let version = versions.get(value);
            if (!version) {
                version = new Date(Number.parseInt(getHash(value, 1).substring(0, 12), 16));
                versions.set(value, version);
            }
            return version;
        })
        .catch(() => Promise.reject("ETag - Redis error"));
}

function clearRatingCache(videoInfo: { hashedVideoID: VideoIDHash; service: Service }): void {
    if (videoInfo) clearKey(ratingHashKey(videoInfo.hashedVideoID, videoInfo.service));
}

function clearFeatureCache(userID: HashedUserID, feature: Feature): void {
    clearKey(userFeatureKey(userID, feature));
}

function clearPortVideoCache(videoID: VideoID, prefix: string): void {
    const operation = operationContext.getStore();
    if (operation) {
        operation.afterCommit.push(() => Promise.resolve().then(() => clearPortVideoCache(videoID, prefix)));
        return;
    }
    clearKey(portVideoCacheKey(videoID));
    clearKey(portVideoByHashCacheKey(prefix));
    clearKey(`updatePortSegment:${videoID}`);
}

export const QueryCacher = {
    invalidatePendingReads,
    get,
    getTraced,
    getAndSplit,
    clearKey,
    getKeyLastModified,
    clearRatingCache,
    clearFeatureCache,
    clearPortVideoCache,
};
