import { isRecord, validDate, validId, validVersion } from "./signing";

export interface NodeDirectory {
    schemaVersion: 1;
    revision: number;
    updatedAt: string;
    expiresAt: string;
    nodes: Array<{ id: string; name: string; url: string; mode: "read-only" | "read-write"; dataset: string }>;
}

/** Directory membership is an operator decision, never a recursive peers crawl. */
export function parseDirectory(value: unknown, now = Date.now()): NodeDirectory {
    if (!isRecord(value) || value.schemaVersion !== 1 || !validVersion(value.revision)
        || !validDate(value.updatedAt) || !validDate(value.expiresAt)
        || Date.parse(value.updatedAt) > now + 5 * 60_000 || Date.parse(value.expiresAt) <= now
        || Date.parse(value.expiresAt) <= Date.parse(value.updatedAt)
        || !Array.isArray(value.nodes) || value.nodes.length > 32) throw new Error("Invalid or expired node directory");
    const ids = new Set<string>();
    const addresses = new Set<string>();
    for (const node of value.nodes) {
        if (!isRecord(node) || !validId(node.id) || !validId(node.dataset)
            || typeof node.name !== "string" || node.name.length > 100
            || typeof node.url !== "string" || node.url.length > 2048
            || !["read-only", "read-write"].includes(String(node.mode))) throw new Error("Invalid directory node");
        const url = new URL(node.url);
        if (url.protocol !== "https:" || url.origin !== node.url || url.username || url.password
            || ids.has(node.id) || addresses.has(node.url)) throw new Error("Duplicate or unsafe directory node");
        ids.add(node.id);
        addresses.add(node.url);
    }
    return value as unknown as NodeDirectory;
}
