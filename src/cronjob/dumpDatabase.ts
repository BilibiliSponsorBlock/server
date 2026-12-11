import { execFile } from "child_process";
import { randomUUID } from "crypto";
import { constants, createReadStream } from "fs";
import fs from "fs/promises";
import path from "path";
import { config } from "../config";
import { DumpDatabase } from "../types/config.model";
import { Logger } from "../utils/logger";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { createSnapshot } from "../service/mirror/snapshots";

async function uploadToS3(filePath: string, settings: DumpDatabase["s3Upload"]): Promise<void> {
    const client = new S3Client({
        region: settings.region,
        endpoint: settings.endpoint,
        credentials: { accessKeyId: settings.accessKeyId, secretAccessKey: settings.secretAccessKey },
        // Keep a length-delimited stream compatible with S3 services without aws-chunked support.
        requestChecksumCalculation: "WHEN_REQUIRED",
    });
    const fileName = path.basename(filePath);
    const prefix = settings.path?.replace(/^\/+|\/+$/g, "");
    const key = prefix ? `${prefix}/${fileName}` : fileName;
    let body: ReturnType<typeof createReadStream> | undefined;
    try {
        const { size } = await fs.stat(filePath);
        body = createReadStream(filePath);
        await client.send(new PutObjectCommand({
            Bucket: settings.bucket,
            Key: key,
            Body: body,
            ContentLength: size,
            ContentType: "application/octet-stream",
        }));
        Logger.info(`[dumpDatabase] Uploaded ${fileName} to S3 at ${key}`);
    } finally {
        body?.destroy();
        client.destroy();
    }
}

async function exportFullArchive(temporary: string): Promise<void> {
    // Full archives include private data. Protect them even when the export directory already exists.
    await fs.writeFile(temporary, "", { flag: "wx", mode: 0o600 });
    const password = config.postgres.password;
    const pgPassword = typeof password === "function" ? await password() : password;
    await new Promise<void>((resolve, reject) => {
        execFile("pg_dump", [
            "--format=custom", "--compress=gzip:1", "--no-owner", "--no-acl", "--no-publications", "--no-subscriptions",
            `--file=${temporary}`,
        ], {
            windowsHide: true,
            env: {
                ...process.env,
                PGHOST: config.postgres.host,
                PGPORT: String(config.postgres.port),
                PGUSER: config.postgres.user,
                PGPASSWORD: pgPassword,
                PGDATABASE: config.postgres.db,
                PGCONNECT_TIMEOUT: "15",
            },
        }, error => error ? reject(error) : resolve());
    });
    if (!(await fs.stat(temporary)).size) throw new Error("pg_dump produced an empty archive");
}

async function retainSnapshot(source: string, temporary: string): Promise<void> {
    try {
        await fs.link(source, temporary);
    } catch (error) {
        // Separate mounts and filesystems without hard links still reuse the completed archive.
        if (!["EXDEV", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EPERM"].includes((error as NodeJS.ErrnoException).code)) throw error;
        await fs.copyFile(source, temporary, constants.COPYFILE_EXCL);
        await fs.chmod(temporary, 0o600);
    }
}

async function createBackup(): Promise<string> {
    const { enabled, appExportPath, s3Upload } = config.dumpDatabase;
    let internalArchive: string | undefined;
    if (config.mode === "production" && config.mirror.enabled) {
        const snapshot = await createSnapshot();
        if (!snapshot) throw new Error("No ready mirror snapshot available for backup");
        internalArchive = path.resolve(config.mirror.backupDirectory, snapshot.id, "internal.dump");
        const archive = await fs.stat(internalArchive);
        if (!archive.isFile() || !archive.size) throw new Error("Mirror snapshot has no completed internal archive");
        if (!enabled) return internalArchive;
    }
    const directory = path.resolve(appExportPath);
    // UTC timestamp is portable across filesystems; UUID also prevents same-millisecond overwrites.
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const fileName = `database-${timestamp}-${randomUUID()}.dump`;
    const filePath = path.join(directory, fileName);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const staging = await fs.mkdtemp(path.join(directory, ".dump-"));
    const temporary = path.join(staging, fileName);
    try {
        if (internalArchive) await retainSnapshot(internalArchive, temporary);
        else await exportFullArchive(temporary);
        // Only completed archives become visible under their final name or reach S3.
        await fs.rename(temporary, filePath);
    } finally {
        // Only this attempt's staging files are removed; completed backups are never expired here.
        await fs.rm(staging, { recursive: true, force: true });
    }
    Logger.info(`[dumpDatabase] PostgreSQL backup saved to ${filePath}`);
    if (s3Upload?.enabled) {
        try {
            await uploadToS3(filePath, s3Upload);
        } catch (error) {
            Logger.error(`[dumpDatabase] S3 upload failed; local backup retained at ${filePath}`);
            throw error;
        }
    }
    return filePath;
}

let activeBackup: Promise<string> | undefined;

/** Reuse a production mirror snapshot or export a full archive; concurrent triggers share one backup. */
export function dumpDatabase(): Promise<string> {
    if (activeBackup === undefined) activeBackup = createBackup().finally(() => { activeBackup = undefined; });
    return activeBackup;
}
