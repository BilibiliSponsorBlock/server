import { promises as fs } from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { MAX_DOCUMENT_BYTES, SignedDocument, verifyDocument } from "./signing";
import { MAX_SNAPSHOT_BYTES, parseManifest, SnapshotIndex, verifySnapshot } from "./snapshot";

export interface ReplicaSettings {
    datasetId: string;
    publicKey: string;
    sources: string[];
    dataDirectory: string;
    allowHttpForDevelopment?: boolean;
}

/** No redirects: a whitelisted static origin cannot silently redirect a server to another host. */
export async function download(url: string, maximumBytes: number, allowHttp = false): Promise<Buffer> {
    const address = new URL(url);
    if ((address.protocol !== "https:" && !(allowHttp && address.protocol === "http:"))
        || address.username || address.password || address.hash) throw new Error("Snapshot URL must use HTTPS without credentials");
    const response = await fetch(address, { redirect: "error", signal: AbortSignal.timeout(30_000) });
    if (!response.ok || !response.body) throw new Error(`Snapshot download failed: HTTP ${response.status}`);
    const length = response.headers.get("content-length");
    if (length && Number(length) > maximumBytes) {
        await response.body.cancel();
        throw new Error("Download exceeds size limit");
    }
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;
    try {
        let part = await reader.read();
        while (!part.done) {
            size += part.value.length;
            if (size > maximumBytes) throw new Error("Download exceeds size limit");
            chunks.push(Buffer.from(part.value));
            part = await reader.read();
        }
    } finally {
        await reader.cancel();
    }
    return Buffer.concat(chunks);
}

async function readBounded(file: string, limit: number): Promise<Buffer> {
    if ((await fs.stat(file)).size > limit) throw new Error("Cached file exceeds size limit");
    return fs.readFile(file);
}

/** One signed dataset, with last-known-good disk state and atomic in-memory publication. */
export class ReplicaStore {
    current?: SnapshotIndex;
    lastError?: string;
    private refreshing?: Promise<void>;

    constructor(readonly settings: ReplicaSettings) {
        if (!settings.sources.length || settings.sources.length > 8) throw new Error("Configure between one and eight snapshot sources");
    }

    async restore(): Promise<void> {
        try {
            const signed = JSON.parse((await readBounded(path.join(this.settings.dataDirectory, "current.json"), MAX_DOCUMENT_BYTES)).toString());
            const manifest = parseManifest(verifyDocument(signed, this.settings.publicKey), this.settings.datasetId);
            const archive = await readBounded(path.join(this.settings.dataDirectory, manifest.file), MAX_SNAPSHOT_BYTES);
            this.current = verifySnapshot(signed, archive, this.settings.datasetId, this.settings.publicKey);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.lastError = String(error);
        }
    }

    refresh(): Promise<void> {
        if (this.refreshing === undefined) this.refreshing = this.refreshSources().finally(() => { this.refreshing = undefined; });
        return this.refreshing;
    }

    private async refreshSources(): Promise<void> {
        const errors: string[] = [];
        let accepted = false;
        // Check every configured mirror: the first healthy mirror may still have an older version.
        for (const source of this.settings.sources) {
            try {
                const document = JSON.parse((await download(source, MAX_DOCUMENT_BYTES, this.settings.allowHttpForDevelopment)).toString());
                const manifest = parseManifest(verifyDocument(document, this.settings.publicKey), this.settings.datasetId);
                const previous = this.current?.manifest;
                if (previous && manifest.version < previous.version) throw new Error("Snapshot rollback rejected");
                if (previous && manifest.version === previous.version) {
                    if (manifest.sha256 !== previous.sha256) throw new Error("Conflicting snapshot at the same version");
                    accepted = true;
                    continue;
                }
                const archiveUrl = new URL(manifest.file, source).href;
                const archive = await download(archiveUrl, manifest.bytes, this.settings.allowHttpForDevelopment);
                const next = verifySnapshot(document, archive, this.settings.datasetId, this.settings.publicKey);
                await this.persist(next.signed, next.manifest.file, archive);
                this.current = next;
                accepted = true;
                // Leave one previous generation available for operator recovery; clean only our own archives.
                const keep = new Set([manifest.file, previous?.file]);
                for (const name of await fs.readdir(this.settings.dataDirectory)) {
                    if (/^segments-[a-f0-9]{64}\.jsonl\.gz$/.test(name) && !keep.has(name)) {
                        await fs.unlink(path.join(this.settings.dataDirectory, name)).catch(() => undefined);
                    }
                }
            } catch (error) {
                errors.push(String(error));
            }
        }
        this.lastError = errors.length ? errors.join("; ") : undefined;
        if (!accepted && !this.current) throw new Error("No verified snapshot is available");
    }

    private async persist(signed: SignedDocument, name: string, archive: Buffer): Promise<void> {
        const directory = this.settings.dataDirectory;
        await fs.mkdir(directory, { recursive: true });
        const temporary = path.join(directory, `.pending-${randomUUID()}`);
        try {
            await fs.writeFile(temporary, archive, { flag: "wx" });
            await fs.rename(temporary, path.join(directory, name));
            await fs.writeFile(temporary, JSON.stringify(signed), { flag: "wx" });
            // The pointer changes only after the complete archive has been persisted.
            await fs.rename(temporary, path.join(directory, "current.json"));
        } finally {
            await fs.unlink(temporary).catch(() => undefined);
        }
    }
}
