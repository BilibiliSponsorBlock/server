import { promises as fs } from "fs";
import path from "path";
import { createReplicaApp, DirectorySource } from "./replicaApp";
import { ReplicaStore } from "./replicaStore";
import { isRecord, MAX_DOCUMENT_BYTES, validId } from "./signing";

async function main(): Promise<void> {
    const configPath = process.env.COMMUNITY_CONFIG ?? "/config/replica.json";
    const value: unknown = JSON.parse(await fs.readFile(configPath, "utf8"));
    if (!isRecord(value) || !validId(value.nodeId) || !validId(value.datasetId)
        || typeof value.publicKeyFile !== "string" || !Array.isArray(value.sources)
        || value.sources.some(source => typeof source !== "string")
        || (value.allowHttpForDevelopment !== undefined && typeof value.allowHttpForDevelopment !== "boolean")) {
        throw new Error("Invalid replica configuration");
    }
    const resolve = (name: string) => path.resolve(path.dirname(configPath), name);
    const interval = value.syncIntervalSeconds ?? 3600;
    const port = value.port ?? 9876;
    if (!Number.isInteger(interval) || Number(interval) < 60 || Number(interval) > 86400
        || !Number.isInteger(port) || Number(port) < 1 || Number(port) > 65535) throw new Error("Invalid interval or port");
    const store = new ReplicaStore({ datasetId: value.datasetId,
        publicKey: await fs.readFile(resolve(value.publicKeyFile), "utf8"), sources: value.sources as string[],
        dataDirectory: typeof value.dataDirectory === "string" ? resolve(value.dataDirectory) : "/data",
        allowHttpForDevelopment: value.allowHttpForDevelopment === true });
    let directory: DirectorySource | undefined;
    if (value.directoryFile !== undefined || value.directoryPublicKeyFile !== undefined) {
        if (typeof value.directoryFile !== "string" || typeof value.directoryPublicKeyFile !== "string") throw new Error("Configure both directory files");
        const file = resolve(value.directoryFile);
        if ((await fs.stat(file)).size > MAX_DOCUMENT_BYTES) throw new Error("Directory too large");
        directory = { document: JSON.parse(await fs.readFile(file, "utf8")),
            publicKey: await fs.readFile(resolve(value.directoryPublicKeyFile), "utf8") };
    }
    await store.restore();
    const server = createReplicaApp(store, value.nodeId, directory).listen(Number(port), "0.0.0.0");
    const refresh = async () => {
        try { await store.refresh(); }
        catch (error) { process.stderr.write(`Community snapshot unavailable: ${String(error)}\n`); }
        if (store.lastError) process.stderr.write(`Community sync: ${store.lastError}\n`);
    };
    void refresh();
    const timer = setInterval(() => { void refresh(); }, Number(interval) * 1000);
    const shutdown = () => { clearInterval(timer); server.close(() => process.exit(0)); };
    process.once("SIGTERM", shutdown);
    process.once("SIGINT", shutdown);
}

if (require.main === module) void main().catch(error => {
    process.stderr.write(`${String(error)}\n`);
    process.exitCode = 1;
});
