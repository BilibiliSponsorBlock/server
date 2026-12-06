import { exec, ExecOptions } from "child_process";
import { CronJob } from "cron";
import fs from "fs";
import { config } from "../config";
import { Logger } from "../utils/logger";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";

export const dumpDatabaseJob = new CronJob("0 6 * * *", () => dumpDatabase());

const credentials: ExecOptions = {
    env: {
        ...process.env,
        PGHOST: config.postgres.host,
        PGPORT: String(config.postgres.port),
        PGUSER: config.postgres.user,
        PGPASSWORD: String(config.postgres.password),
        PGDATABASE: config.postgres.db,
        PGOPTIONS: "-c search_path=public",
    },
};

// Initialize S3 client for Cloudflare R2
let s3Client: S3Client | null = null;
if (config.dumpDatabase.s3Upload?.enabled) {
    s3Client = new S3Client({
        region: config.dumpDatabase.s3Upload.region,
        endpoint: config.dumpDatabase.s3Upload.endpoint,
        credentials: {
            accessKeyId: config.dumpDatabase.s3Upload.accessKeyId,
            secretAccessKey: config.dumpDatabase.s3Upload.secretAccessKey,
        },
    });
}

async function uploadToS3(filePath: string, fileName: string): Promise<void> {
    if (!s3Client || !config.dumpDatabase.s3Upload?.enabled) {
        Logger.warn("[dumpDatabase] S3 upload is disabled, skipping upload");
        return;
    }

    try {
        const fileContent = fs.readFileSync(filePath);
        const s3Key = config.dumpDatabase.s3Upload.path ? `${config.dumpDatabase.s3Upload.path}/${fileName}` : fileName;
        Logger.info(`[dumpDatabase] Uploading ${filePath} to S3 as ${s3Key}`);

        const command = new PutObjectCommand({
            Bucket: config.dumpDatabase.s3Upload.bucket,
            Key: s3Key,
            Body: fileContent,
            ContentType: "application/zip",
        });

        await s3Client.send(command);
        Logger.info(`[dumpDatabase] Successfully uploaded ${fileName} to S3 at ${s3Key}`);
    } catch (error) {
        Logger.error(`[dumpDatabase] Failed to upload to S3: ${error}`);
        throw error;
    }
}

export async function dumpDatabase() {
    const tables = [...config.dumpDatabase.tables];
    const requiredContentLabelTables = [
        { name: "contentLabels", schema: "public" as const },
        { name: "contentLabelEvidence", schema: "public" as const },
        { name: "contentLabelVotes", schema: "private" as const },
        { name: "contentLabelEvidenceSubmissions", schema: "private" as const },
    ];
    for (const requiredTable of requiredContentLabelTables) {
        if (!tables.some((table) => table.name === requiredTable.name && (table.schema ?? "public") === requiredTable.schema)) {
            tables.push(requiredTable);
        }
    }
    const currentTimestamp = Date.now();
    const currentDate = new Date().toISOString().slice(0, 10);
    const baseExportDir = config.dumpDatabase.appExportPath;
    const exportDir = `${baseExportDir}/${currentDate}-${currentTimestamp}`;

    // create a new export dir for this dump
    if (!fs.existsSync(exportDir)) {
        fs.mkdirSync(exportDir, { recursive: true });
    }

    // Dump every table before packing so slower private audit tables cannot be omitted.
    await Promise.all(tables.map((table) => new Promise<void>((resolve, reject) => {
        const fileName = `${exportDir}/${table.name}.csv`;
        const tableName = `${table.schema ? `${table.schema}.` : ""}\\"${table.name}\\"`;
        const command = `psql -c "\\COPY ${tableName} TO '${fileName}' WITH (FORMAT csv, HEADER true)"`;
        exec(command, credentials, (error, stdout, stderr) => {
            if (error) {
                Logger.error(`[dumpDatabase] Failed to dump ${table} due to ${stderr}`);
                reject(error);
            } else {
                Logger.info(`[dumpDatabase] ${table} dumped to ${fileName}, ${stdout}`);
                resolve();
            }
        });
    })));

    // pack the exported files
    const zipFileName = `database.zip`;
    const zipFilePath = `${baseExportDir}/${zipFileName}`;
    const zipCommand = `zip -r -9 ${zipFilePath} -j ${exportDir}/`;
    await new Promise<void>((resolve, reject) => {
        exec(zipCommand, (error, stdout, stderr) => {
            if (error) {
                Logger.error(`[dumpDatabase] Failed to pack the export files due to ${stderr}`);
                reject(error);
            } else {
                Logger.info(`[dumpDatabase] Export files packed to ${zipFilePath}, ${stdout}`);
                resolve();
            }
        });
    });

    // upload to S3 if enabled
    if (config.dumpDatabase.s3Upload?.enabled) {
        try {
            await uploadToS3(zipFilePath, zipFileName);
        } catch (error) {
            Logger.error(`[dumpDatabase] S3 upload failed, but local backup is available at ${zipFilePath}`);
        }
    }
}
