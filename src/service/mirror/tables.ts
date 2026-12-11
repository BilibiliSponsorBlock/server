export const businessTables = [
    "public.sponsorTimes", "public.userNames", "public.categoryVotes", "public.lockCategories",
    "public.warnings", "public.vipUsers", "public.shadowBannedUsers", "public.shadowBannedIPs",
    "public.userFeatures", "public.portVideo", "public.config", "public.extensionUpdates",
    "public.unlistedVideos", "public.archivedSponsorTimes", "public.videoInfo", "public.cidMigrationLog",
    "private.sponsorTimes", "private.votes", "private.categoryVotes", "private.portVideo",
    "private.portVideoVotes", "private.segment_daily_stats", "private.userNameLogs", "private.tempVipLog",
    "private.config", "private.mirror_operation_receipts",
] as const;

export function tableSQL(name: string): string {
    if (!(businessTables as readonly string[]).includes(name)) throw new Error("Unknown replication table");
    const [schema, table] = name.split(".");
    return `"${schema}"."${table}"`;
}

export interface Change {
    table: string;
    action: "INSERT" | "UPDATE" | "DELETE" | "TRUNCATE";
    old: string | null;
    row: string | null;
}
export interface PublishedTransaction {
    sequence: string;
    transaction: string;
    changes: Change[];
    digest: string;
}

// v2 transports filtered SQL-gzip snapshots derived from a shared full archive.
export const protocolVersion = 2;
