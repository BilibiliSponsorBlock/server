import { Request, Response } from "express";
import { Server } from "http";
import { config } from "../config";
import { businessReady } from "../service/mirror/status";
import { getRedisStats } from "../service/redis/redis";
import { db } from "../databases/databases";
import { privateDB } from "../databases/databases";
import redis from "../service/redis/redis";
import { promiseOrTimeout } from "../utils/promise";

export async function getReady(req: Request, res: Response, server: Server): Promise<Response> {
    if (!businessReady()) return res.sendStatus(503);
    try {
        const dependencyChecks: Promise<unknown>[] = [
            promiseOrTimeout(db.prepare("get", "SELECT 1 AS ready"), 1000),
        ];
        dependencyChecks.push(promiseOrTimeout(privateDB.prepare("get", "SELECT 1 AS ready"), 1000));
        if (config.redis?.enabled) {
            dependencyChecks.push(promiseOrTimeout(redis.sendCommand(["PING"]), 1000));
        }
        await Promise.all(dependencyChecks);
    } catch {
        return res.sendStatus(500);
    }

    const connections = await new Promise((resolve) => server.getConnections((_, count) => resolve(count))) as number;

    const redisStats = getRedisStats();
    const postgresStats = db.getStats();
    const redisEnabled = config.redis?.enabled === true;
    const redisWithinConnectionLimit = !redisEnabled
        || !config.redis.maxConnections
        || redisStats.activeRequests < config.redis.maxConnections * 0.8;
    const postgresWithinConnectionLimit = !config.postgres.maxActiveRequests
        || postgresStats.activeRequests < config.postgres.maxActiveRequests * 0.8;
    const redisResponsive = !redisEnabled
        || redisStats.activeRequests < 1
        || redisStats.avgReadTime < config.maxResponseTime
        || (redisStats.memoryCacheSize < (config.redis.clientCacheSize ?? 0) * 0.8
            && redisStats.avgReadTime < config.maxResponseTimeWhileLoadingCache);
    const postgresResponsive = postgresStats.avgReadTime < config.maxResponseTime
        || (redisStats.memoryCacheSize < (config.redis?.clientCacheSize ?? 0) * 0.8
            && postgresStats.avgReadTime < config.maxResponseTimeWhileLoadingCache);

    if (!connections
            || (connections < config.maxConnections
                && redisWithinConnectionLimit
                && redisResponsive
                && postgresWithinConnectionLimit
                && postgresResponsive)) {
        return res.sendStatus(200);
    } else {
        return res.sendStatus(500);
    }
}
