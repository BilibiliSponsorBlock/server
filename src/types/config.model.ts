import { PoolConfig } from "pg";
import * as redis from "redis";
import type { CategoryRegistry } from "../config/categoryDefinitions";

export type RuntimeMode = ""
    | "development"
    | "test"
    | "production"
    | "mirror"
    | "init-db-and-exit";

interface RedisConfig extends redis.RedisClientOptions {
    enabled: boolean;
    expiryTime: number;
    getTimeout: number;
    maxConnections: number;
    maxWriteConnections: number;
    stopWritingAfterResponseTime: number;
    responseTimePause: number;
    disableHashCache: boolean;
    clientCacheSize: number;
    useCompression: boolean;
    dragonflyMode: boolean;
}

interface RedisReadOnlyConfig extends redis.RedisClientOptions {
    enabled: boolean;
    weight: number;
}

export interface CustomPostgresConfig extends PoolConfig {
    enabled: boolean;
    maxTries: number;
    db: string;
    /** Legacy config, accepted only when equal to db. */
    privateDB?: string;
}

export interface CustomWritePostgresConfig extends CustomPostgresConfig {
    maxActiveRequests: number;
    timeout: number;
    highLoadThreshold: number;
    redisTimeoutThreshold: number;
}

export interface CustomPostgresReadOnlyConfig extends CustomPostgresConfig {
    weight: number;
    readTimeout: number;
    fallbackOnFail: boolean;
    stopRetryThreshold: number;
}

export interface SBSConfig {
    mirror: MirrorConfig;
    statistics: { batchWriteEnabled: boolean; flushIntervalMs: number; maxBatchEvents: number; maxPendingEvents: number;
        rollupEnabled: boolean; rollupIntervalMs: number; rollupSeedBatchSize: number; rollupBatchSize: number;
        rollupBatchDelayMs: number; redisLeaderboardEnabled: boolean };
    contributionStats?: { enabled: boolean; collectionStartedAt: string | null };
    ota: { enabled: boolean };
    [index: string]: any;
    port: number;
    mockPort?: number;
    globalSalt: string;
    adminUserID: string;
    youtubeDataApiKey?: string;
    bilibiliApiURL: string;
    bilibiliFallbackApiURL?: string;
    cidReplacement: { apiProxyURL?: string; cdnFallbackProxyURL?: string; cdnTLSMaxVersion?: "" | "TLSv1.2" | "TLSv1.3"; enabled: boolean; cacheDirectory: string; cacheMaxBytes: number; cacheMaxEntries: number };
    minReputationToSubmitFiller: number;
    userCounterURL?: string;
    userCounterRatio: number;
    createDatabaseIfNotExist: boolean;
    schemaFolder: string;
    dbSchema: string;
    privateDBSchema: string;
    mode: RuntimeMode;
    readOnly: boolean;
    categories: CategoryRegistry;
    /** @deprecated Compatibility snapshot; configure categories instead. */
    categoryList: string[];
    /** @deprecated Compatibility snapshot; configure categories instead. */
    categorySupport: Record<string, string[]>;
    maxTitleLength: number;
    maxNumberOfActiveWarnings: number;
    hoursAfterWarningExpires: number;
    rateLimit: {
        vote: RateLimitConfig;
        view: RateLimitConfig;
    };
    maximumPrefix?: string;
    redis?: RedisConfig;
    redisRead?: RedisReadOnlyConfig;
    redisRateLimit: boolean;
    maxRewardTimePerSegmentInSeconds?: number;
    postgres: CustomWritePostgresConfig;
    postgresReadOnly?: CustomPostgresReadOnlyConfig;
    postgresPrivateMax?: number;
    dumpDatabase?: DumpDatabase;
    diskCacheURL: string;
    crons: CronJobOptions;
    gumroad: {
        productPermalinks: string[];
    };
    tokenSeed: string;
    minUserIDLength: number;
    useCacheForSegmentGroups: boolean;
    maxConnections: number;
    maxResponseTime: number;
    maxResponseTimeWhileLoadingCache: number;
    otel: {
        enabled: boolean;
        serviceName?: string;
        /** Base OTLP endpoint, e.g. https://xxx.betterstackdata.com — /v1/traces, /v1/metrics, /v1/logs are appended automatically */
        endpoint?: string;
        /** Comma-separated headers, e.g. "Authorization=Bearer xxx" */
        headers?: string;
        traces?: boolean;
        metrics?: boolean;
        /** Metric export interval in milliseconds, default 60000 */
        metricsIntervalMs?: number;
    };
}

export interface MirrorConfig {
    enabled: boolean;
    backupOnStartup: boolean;
    primaryURL: string;
    publicURL: string;
    name: string;
    token: string;
    requireAuth: boolean;
    directoryEnabled: boolean;
    intervalMs: number;
    stateDirectory: string;
    backupDirectory: string;
    backupSchedule: string;
    backupDays: number;
    logDays: number;
    queueMaxBytes: number;
    requestMaxBytes: number;
}

export interface RateLimitConfig {
    passOnStoreError?: boolean;
    windowMs: number;
    max: number;
    message: string;
    statusCode: number;
}

export interface PostgresConfig {
    dbSchemaFileName: string;
    dbSchemaFolder: string;
    fileNamePrefix: string;
    readOnly: boolean;
    createDbIfNotExists: boolean;
    enableWalCheckpointNumber: boolean;
    postgres: PoolConfig;
}

export interface DumpDatabase {
    /** Enable automatic standalone backups, or retain/upload dated copies of mirror snapshots. */
    enabled: boolean;
    /** Standalone backup schedule; production mirrors use mirror.backupSchedule instead. */
    schedule: string;
    /** Private local directory for dated full PostgreSQL archives. */
    appExportPath: string;
    /** Upload the complete dated archive to S3; neither local nor remote history is expired. */
    s3Upload?: {
        enabled: boolean;
        endpoint: string;
        bucket: string;
        accessKeyId: string;
        secretAccessKey: string;
        region: string;
        path?: string;
    };
}

export interface CronJobDefault {
    schedule: string;
}

export interface CronJobOptions {
    enabled: boolean;
    downvoteSegmentArchive: CronJobDefault & DownvoteSegmentArchiveCron;
}

export interface DownvoteSegmentArchiveCron {
    voteThreshold: number;
    timeThresholdInDays: number;
}
