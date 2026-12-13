import { viewBuffer } from "./service/segment/segmentDailyStats";
import { forwardedViews } from "./service/mirror/operations";
import { configureRollups, startRollups, stopRollups } from "./service/statistics/rollups";
import { config } from "./config";
import { initDb } from "./databases/databases";
import { createServer } from "./app";
import { Logger } from "./utils/logger";
import { startAllCrons } from "./cronjob";
import { getCommit } from "./utils/getCommit";
import { connectionPromise } from "./service/redis/redis";
import redis from "./service/redis/redis";
import { Server } from "http";
import { getCidDiskCache } from "./service/cid/cidDiskCache";
import { initializeMirrorService, startMirrorService, pauseMirrorService, stopMirrorService } from "./service/mirror/runtime";

let server: Server | undefined;
let shuttingDown = false;

async function shutdown(reason: string, exitCode: number): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    Logger.warn("Server shutdown requested", { reason, exitCode });

    const forceExit = setTimeout(() => process.exit(1), 15000);
    pauseMirrorService();

    if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await Promise.all([viewBuffer.drain(true), forwardedViews.drain(true), stopRollups()]);
    await stopMirrorService().catch((error) => Logger.error(error));
    await redis.quit().catch((error) => Logger.error(error));

    clearTimeout(forceExit);
    process.exit(exitCode);
}

process.on("unhandledRejection", (error: unknown) => {
    Logger.error(error);
});

process.on("uncaughtException", (error: Error) => {
    Logger.error(error);
    void shutdown("uncaughtException", 1);
});

process.on("SIGTERM", () => void shutdown("SIGTERM", 0));
process.on("SIGINT", () => void shutdown("SIGINT", 0));

async function init() {
    (global as any).HEADCOMMIT = config.mode === "development" ? "development" : config.mode === "test" ? "test" : (getCommit() as string);
    Logger.info("Service mode configured", {
        mode: config.mode,
        readOnly: config.readOnly,
        cronsEnabled: config.crons?.enabled === true,
        databaseBackupEnabled: config.dumpDatabase?.enabled === true,
    });

    try {
        await initDb();
        if (shuttingDown) return;
        await connectionPromise;
    } catch (e) {
        Logger.error(`Init Db: ${e}`);
        process.exit(1);
    }

    if (shuttingDown) return;
    // Initialize PostgreSQL schemas without starting the HTTP server.
    if (config.mode === "init-db-and-exit") process.exit(0);
    await initializeMirrorService();
    await configureRollups();
    if (shuttingDown) return;
    if (config.mode !== "mirror" && !config.readOnly && config.cidReplacement.enabled) getCidDiskCache();
    // do not enable init-db-only mode for usage.
    server = createServer(() => {
        if (shuttingDown) return;
        Logger.info(`Server started on port ${config.port}.`);

        // ignite cron job after server created
        startAllCrons();
        startMirrorService();
        startRollups();
    }).setTimeout(15000);
}

init().catch((err) => Logger.error(`Index.js: ${err}`));

// OpenTelemetry 接入：需在应用其它模块之前加载 SDK，请使用:
//   npm run start:otel
// 并设置环境变量: OTEL_ENABLED=true, OTEL_EXPORTER_OTLP_ENDPOINT=<你的 OTLP 端点>, 可选 OTEL_SERVICE_NAME, OTEL_EXPORTER_OTLP_HEADERS
