import fs from "fs";
import { SBSConfig } from "./types/config.model";
import packageJson from "../package.json";
import { validateServiceMode } from "./utils/serviceMode";
import { resolveCategories } from "./config/categoryDefinitions";

const isTestMode = process.env.npm_lifecycle_script === packageJson.scripts.test;
const configFile = process.env.TEST_POSTGRES ? "config/ci.json" : isTestMode ? "config/test.json" : "config.json";
export const config: SBSConfig = JSON.parse(fs.readFileSync(configFile).toString("utf8"));

// Normalize legacy connection settings before filling nested defaults.
migrate(config);
addDefaults(config, {
    mirror: {
        enabled: true, backupOnStartup: true,
        primaryURL: "", publicURL: "", name: "Mirror", token: "", requireAuth: true,
        directoryEnabled: true, intervalMs: 300000, stateDirectory: "./databases/mirror-state",
        backupDirectory: "./databases/mirror-backups", backupSchedule: "0 6 * * *",
        backupDays: 7, logDays: 30, queueMaxBytes: 104857600, requestMaxBytes: 1048576,
    },
    statistics: { batchWriteEnabled: true, flushIntervalMs: 50, maxBatchEvents: 500, maxPendingEvents: 20000,
        rollupEnabled: true, rollupIntervalMs: 30000, rollupSeedBatchSize: 2000, rollupBatchSize: 500,
        rollupBatchDelayMs: 500, redisLeaderboardEnabled: true },
    contributionStats: { enabled: false, collectionStartedAt: null },
    port: 8080,
    createDatabaseIfNotExist: true,
    schemaFolder: "./databases",
    dbSchema: "./databases/_sponsorTimes.db.sql",
    privateDBSchema: "./databases/_private.db.sql",
    readOnly: false,
    ota: { enabled: false },
    maxTitleLength: 110,
    maxNumberOfActiveWarnings: 1,
    hoursAfterWarningExpires: 16300000,
    adminUserID: "",
    minReputationToSubmitFiller: 0,
    globalSalt: null,
    mode: "",
    bilibiliApiURL: "https://api.bilibili.com",
    bilibiliFallbackApiURL: "",
    cidReplacement: {
        enabled: true,
        apiProxyURL: "",
        cdnFallbackProxyURL: "",
        cdnTLSMaxVersion: "TLSv1.2",
        cacheDirectory: "./databases/cache/cid",
        cacheMaxBytes: 256 * 1024 * 1024,
        cacheMaxEntries: 4096,
    },
    rateLimit: {
        vote: {
            windowMs: 900000,
            max: 15,
            message: "OK",
            statusCode: 200,
        },
        view: {
            windowMs: 900000,
            max: 10,
            statusCode: 200,
            message: "OK",
        },
    },
    userCounterURL: null,
    userCounterRatio: 10,
    maxRewardTimePerSegmentInSeconds: 600,
    poiMinimumStartTime: 2,
    postgres: {
        enabled: true,
        user: "",
        host: "127.0.0.1",
        password: "",
        port: 5432,
        db: "sponsorTimes",
        max: 10,
        connectionTimeoutMillis: 5000,
        idleTimeoutMillis: 10000,
        maxTries: 3,
        maxActiveRequests: 0,
        timeout: 60000,
        highLoadThreshold: 10,
        redisTimeoutThreshold: 1000,
    },
    postgresReadOnly: {
        enabled: false,
        weight: 1,
        user: "",
        host: "",
        password: "",
        port: 5432,
        db: "sponsorTimes",
        readTimeout: 250,
        max: 10,
        connectionTimeoutMillis: 5000,
        idleTimeoutMillis: 10000,
        maxTries: 3,
        fallbackOnFail: true,
        stopRetryThreshold: 800,
    },
    postgresPrivateMax: 10,
    dumpDatabase: {
        enabled: false,
        schedule: "0 6 * * *",
        appExportPath: "./docker/database-export",
    },
    diskCacheURL: null,
    crons: null,
    redis: {
        enabled: false,
        database: 0,
        socket: {
            host: "",
            port: 0,
        },
        disableOfflineQueue: true,
        expiryTime: 24 * 60 * 60,
        getTimeout: 40,
        maxConnections: 15000,
        maxWriteConnections: 1000,
        commandsQueueMaxLength: 3000,
        stopWritingAfterResponseTime: 50,
        responseTimePause: 1000,
        disableHashCache: false,
        clientCacheSize: 32 * 1024 * 1024,
        useCompression: false,
        dragonflyMode: false,
    },
    redisRead: {
        enabled: false,
        socket: {
            host: "",
            port: 0,
        },
        disableOfflineQueue: true,
        weight: 1,
    },
    redisRateLimit: true,
    gumroad: {
        productPermalinks: ["sponsorblock"],
    },
    tokenSeed: "",
    minUserIDLength: 30,
    useCacheForSegmentGroups: false,
    maxConnections: 100,
    maxResponseTime: 1000,
    maxResponseTimeWhileLoadingCache: 2000,
    otel: {
        enabled: false,
        serviceName: "SponsorBlockServer",
        endpoint: "http://localhost:4318",
        headers: "",
        traces: true,
        metrics: true,
        metricsIntervalMs: 60000,
    },
});
if (config.redis.database === undefined) config.redis.database = 0;
loadFromEnv(config);
migrate(config);
config.categories = resolveCategories(config);
// Compatibility snapshots for integrations still reading the legacy fields.
config.categoryList = Object.keys(config.categories).filter((name) => config.categories[name].enabled);
config.categorySupport = Object.fromEntries(Object.entries(config.categories).map(([name, definition]) => [name, [...definition.actions]]));
validateServiceMode(config.mode);
for (const key of ["enabled", "backupOnStartup"] as const) {
    if (typeof config.mirror[key] !== "boolean") throw new Error(`mirror.${key} must be a boolean`);
}
if (config.mode === "mirror") {
    if (!config.mirror.enabled) throw new Error("Mirror mode requires mirror.enabled=true");
    if (!config.mirror.primaryURL || !config.mirror.publicURL || config.readOnly) {
        throw new Error("Mirror mode requires mirror_primaryURL, mirror_publicURL and readOnly=false (the queue and replication need database writes)");
    }
    for (const address of [config.mirror.primaryURL, config.mirror.publicURL]) {
        const url = new URL(address);
        if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
            throw new Error("Mirror URLs must be HTTPS origins");
        }
    }
}
for (const key of ["intervalMs", "backupDays", "logDays", "queueMaxBytes", "requestMaxBytes"] as const) {
    if (!Number.isSafeInteger(config.mirror[key]) || config.mirror[key] <= 0) throw new Error(`Invalid mirror.${key}`);
}
if (config.mirror.requestMaxBytes < 16384) throw new Error("mirror.requestMaxBytes must be at least 16384");

for (const key of ["batchWriteEnabled", "rollupEnabled", "redisLeaderboardEnabled"] as const) {
    if (typeof config.statistics[key] !== "boolean") throw new Error(`statistics.${key} must be a boolean`);
}
for (const key of ["flushIntervalMs", "maxBatchEvents", "maxPendingEvents", "rollupIntervalMs",
    "rollupBatchSize", "rollupSeedBatchSize", "rollupBatchDelayMs"] as const) {
    const value = config.statistics[key];
    if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) throw new Error(`Invalid statistics.${key}`);
}
if (config.statistics.rollupSeedBatchSize > 10000 || config.statistics.rollupBatchSize > 2000) {
    throw new Error("Invalid statistics rollup batch capacity");
}
if (config.statistics.maxBatchEvents > 10000 || config.statistics.maxBatchEvents > config.statistics.maxPendingEvents) {
    throw new Error("Invalid statistics batch capacity");
}

// Add defaults
function addDefaults(config: Record<string, any>, defaults: Record<string, any>) {
    for (const key in defaults) {
        if (!Object.prototype.hasOwnProperty.call(config, key)) {
            config[key] = defaults[key];
        } else if (config[key] && defaults[key]
                && typeof config[key] === "object" && typeof defaults[key] === "object"
                && !Array.isArray(config[key]) && !Array.isArray(defaults[key])) {
            addDefaults(config[key], defaults[key]);
        }
    }
}

function migrate(config: SBSConfig) {
    // Redis change
    if (config.redis) {
        const redisConfig = config.redis as any;
        if (redisConfig.host || redisConfig.port) {
            config.redis.socket = {
                host: redisConfig.host,
                port: redisConfig.port,
            };
        }

        if (redisConfig.enable_offline_queue !== undefined) {
            config.disableOfflineQueue = !redisConfig.enable_offline_queue;
        }

        if (redisConfig.socket?.host && redisConfig.enabled === undefined) {
            redisConfig.enabled = true;
        }
    }

    if (config.postgres && config.postgres.user && config.postgres.enabled === undefined) {
        config.postgres.enabled = true;
    }

}

function loadFromEnv(config: SBSConfig, prefix = "") {
    for (const key in config) {
        const fullKey = (prefix ? `${prefix}_` : "") + key;
        const data = config[key];

        if (data && typeof data === "object" && !Array.isArray(data)) {
            loadFromEnv(data, fullKey);
        } else if (process.env[fullKey]) {
            const value = process.env[fullKey];
            if (value !== "" && !isNaN(value as unknown as number)) {
                config[key] = parseFloat(value);
            } else if (value.toLowerCase() === "true" || value.toLowerCase() === "false") {
                config[key] = value === "true";
            } else {
                config[key] = value;
            }
        }
    }
}
