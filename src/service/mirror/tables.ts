export const businessTables = [
    "public.sponsorTimes", "public.userNames", "public.categoryVotes", "public.lockCategories",
    "public.warnings", "public.vipUsers", "public.shadowBannedUsers", "public.shadowBannedIPs",
    "public.userFeatures", "public.portVideo", "public.config", "public.extensionUpdates",
    "public.unlistedVideos", "public.archivedSponsorTimes", "public.videoInfo", "public.cidMigrationLog",
    "private.sponsorTimes", "private.votes", "private.categoryVotes", "private.portVideo",
    "private.portVideoVotes", "private.userNameLogs", "private.tempVipLog",
    "private.config", "private.mirror_operation_receipts",
] as const;

export function tableSQL(name: string): string {
    if (!(businessTables as readonly string[]).includes(name)) throw new Error("Unknown replication table");
    const [schema, table] = name.split(".");
    return `"${schema}"."${table}"`;
}

export interface Change {
    table: string;
    action: "INSERT" | "UPDATE" | "DELETE" | "TRUNCATE" | "VIEWS";
    views?: { uuid: string; delta: string; id: string }[];
    through?: string;
    old: string | null;
    row: string | null;
}
export interface PublishedTransaction {
    sequence: string;
    transaction: string;
    changes: Change[];
    digest: string;
}

// v3 excludes primary-only statistics and supports batched pages and view deltas.
export const protocolVersion = 3;
