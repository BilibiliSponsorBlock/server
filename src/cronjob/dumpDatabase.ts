import { execFile } from "child_process";
import { randomUUID } from "crypto";
import { CronJob } from "cron";
import { createReadStream } from "fs";
import fs from "fs/promises";
import path from "path";
import { config } from "../config";
import { DumpDatabase } from "../types/config.model";
import { Logger } from "../utils/logger";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

export const dumpDatabaseJob = new CronJob("0 6 * * *", () => {
    void dumpDatabase().catch(error => Logger.error("[dumpDatabase] Backup failed", { error: String(error) }));
});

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

async function createBackup(): Promise<string> {
    const { appExportPath, s3Upload } = config.dumpDatabase;
    const directory = path.resolve(appExportPath);
    // UTC timestamp is portable across filesystems; UUID also prevents same-millisecond overwrites.
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const fileName = `database-${timestamp}-${randomUUID()}.dump`;
    const filePath = path.join(directory, fileName);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const staging = await fs.mkdtemp(path.join(directory, ".dump-"));
    const temporary = path.join(staging, fileName);
    try {
        // Full archives include private data. Protect them even when the export directory already exists.
        await fs.writeFile(temporary, "", { flag: "wx", mode: 0o600 });
        const password = config.postgres.password;
        const pgPassword = typeof password === "function" ? await password() : password;
        await new Promise<void>((resolve, reject) => {
            execFile("pg_dump", [
                "--format=custom", "--no-owner", "--no-acl", "--no-publications", "--no-subscriptions",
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

/** One full PostgreSQL archive per run; concurrent triggers share the in-progress backup. */
export function dumpDatabase(): Promise<string> {
    if (activeBackup === undefined) activeBackup = createBackup().finally(() => { activeBackup = undefined; });
    return activeBackup;
}
