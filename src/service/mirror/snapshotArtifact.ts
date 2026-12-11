import { execFile, spawn } from "child_process";
import { createReadStream, createWriteStream } from "fs";
import fs from "fs/promises";
import { pipeline } from "stream/promises";
import { createGzip, createGunzip } from "zlib";
import { businessTables } from "./tables";

export const businessSnapshotFile = "business.sql.gz";
export const businessSnapshotFormat = "sql-gzip" as const;

/** Select only exact whitelist TABLE DATA entries, never schemas, functions or other tables. */
export function businessRestoreList(contents: string): string {
    const expected = new Set<string>(businessTables);
    const found = new Set<string>();
    const selected: string[] = [];
    for (const line of contents.split(/\r?\n/)) {
        const entry = line.match(/^\d+;\s+\d+\s+\d+\s+TABLE DATA\s+(\S+)\s+(\S+)\s/);
        if (!entry) continue;
        const table = `${entry[1]}.${entry[2]}`;
        if (!expected.has(table)) continue;
        if (found.has(table)) throw new Error(`Duplicate snapshot table data: ${table}`);
        found.add(table);
        selected.push(line);
    }
    if (found.size !== expected.size) throw new Error("Full archive does not contain every mirror table");
    return selected.join("\n") + "\n";
}

/** Derive the mirror-only artifact offline; pg_restore never connects to the source database. */
export async function deriveBusinessSnapshot(archive: string, destination: string): Promise<void> {
    const contents = await new Promise<string>((resolve, reject) => {
        execFile("pg_restore", ["--list", archive], { windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: "utf8" },
            (error, stdout) => error ? reject(error) : resolve(stdout));
    });
    const listFile = `${destination}.toc`;
    await fs.writeFile(listFile, businessRestoreList(contents), { mode: 0o600, flag: "wx" });
    try {
        const child = spawn("pg_restore", ["--data-only", "--no-owner", "--no-acl", `--use-list=${listFile}`, "--file=-", archive],
            { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        let errors = "";
        child.stderr.on("data", chunk => { errors = (errors + String(chunk)).slice(-8192); });
        const completed = new Promise<void>((resolve, reject) => {
            child.on("error", reject);
            child.on("close", code => code === 0 ? resolve() : reject(new Error(`Mirror archive extraction failed (${code}): ${errors}`)));
        });
        const transfer = pipeline(child.stdout, createGzip({ level: 1 }), createWriteStream(destination, { mode: 0o600, flags: "wx" }));
        try {
            await Promise.all([completed, transfer]);
        } catch (error) {
            child.kill();
            await Promise.allSettled([completed, transfer]);
            throw error;
        }
    } finally {
        await fs.rm(listFile, { force: true });
    }
}

export async function unpackBusinessSnapshot(archive: string, output: string): Promise<void> {
    await pipeline(createReadStream(archive), createGunzip(), createWriteStream(output, { mode: 0o600, flags: "wx" }));
}
