import { generateKeyPairSync, randomUUID } from "crypto";
import { promises as fs } from "fs";
import path from "path";
import { Client } from "pg";
import { parseDirectory } from "./directory";
import { createSnapshot, projectPublicSegment, PUBLIC_FIELDS, PublicSegment, SnapshotIndex } from "./snapshot";
import { signDocument } from "./signing";
import { DBSegment } from "../types/segments.model";

/** A single SELECT gives a consistent public candidate set without reading private schemas. */
export async function exportPublicSegments(client: Client): Promise<PublicSegment[]> {
    const columns = PUBLIC_FIELDS.map(field => `"${field}"`).join(", ");
    const result = await client.query(`SELECT ${columns} FROM public."sponsorTimes"
        WHERE "hidden" = 0 AND "shadowHidden" = 0 AND "votes" > -2 ORDER BY "startTime", "UUID" LIMIT 250001`);
    if (result.rows.length > 250_000) throw new Error("Dataset exceeds the proof-of-concept record limit");
    return result.rows.map(row => projectPublicSegment(row as DBSegment));
}

export async function publishSnapshot(segments: PublicSegment[], dataset: string, version: number, key: string, directory: string): Promise<void> {
    const snapshot = createSnapshot(segments, dataset, version, key);
    // Validate the complete artifact before publication, including duplicate UUIDs.
    new SnapshotIndex(snapshot.manifest, snapshot.signed, snapshot.archive);
    await fs.mkdir(directory, { recursive: true });
    const temporary = path.join(directory, `.pending-${randomUUID()}`);
    try {
        // Even a repeated content digest must never expose a partially overwritten archive.
        await fs.writeFile(temporary, snapshot.archive, { flag: "wx" });
        await fs.rename(temporary, path.join(directory, snapshot.manifest.file));
        await fs.writeFile(temporary, JSON.stringify(snapshot.signed), { flag: "wx" });
        await fs.rename(temporary, path.join(directory, "latest.json"));
    } finally {
        await fs.unlink(temporary).catch(() => undefined);
    }
}

async function main(): Promise<void> {
    const [command, ...args] = process.argv.slice(2);
    if (command === "keygen" && args.length === 1) {
        const keys = generateKeyPairSync("ed25519");
        await fs.mkdir(args[0], { recursive: true });
        await fs.writeFile(path.join(args[0], "private.pem"), keys.privateKey.export({ type: "pkcs8", format: "pem" }), { flag: "wx", mode: 0o600 });
        await fs.writeFile(path.join(args[0], "public.pem"), keys.publicKey.export({ type: "spki", format: "pem" }), { flag: "wx" });
    } else if (command === "sign-directory" && args.length === 3) {
        const value = parseDirectory(JSON.parse(await fs.readFile(args[0], "utf8")));
        await fs.writeFile(args[2], JSON.stringify(signDocument(value, await fs.readFile(args[1], "utf8"))));
    } else if (command === "export" && args.length === 4) {
        const [dataset, version, keyFile, destination] = args;
        // Standard PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD; use a SELECT-only account.
        const client = new Client();
        await client.connect();
        try {
            await publishSnapshot(await exportPublicSegments(client), dataset, Number(version), await fs.readFile(keyFile, "utf8"), destination);
        } finally { await client.end(); }
    } else {
        throw new Error("Usage: community keygen DIR | sign-directory INPUT KEY OUTPUT | export DATASET VERSION KEY OUTPUT_DIR");
    }
}

if (require.main === module) void main().catch(error => {
    process.stderr.write(`${String(error)}\n`);
    process.exitCode = 1;
});
