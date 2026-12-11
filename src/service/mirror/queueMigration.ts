import { createDecipheriv, randomUUID } from "crypto";
import fs from "fs/promises";
import path from "path";
import { inTransaction } from "./database";

/** Upgrade-only reader for pre-v19 queue records. New operations never use AES. */
function readLegacyPayload(payload: string, key: unknown): string {
    if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) {
        throw new Error("Legacy mirror queue requires the original identity.json encryptionKey; restore that file before restarting");
    }
    try {
        const bytes = Buffer.from(payload, "base64");
        const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "hex"), bytes.subarray(0, 12));
        decipher.setAuthTag(bytes.subarray(12, 28));
        return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
    } catch {
        throw new Error("Cannot migrate legacy mirror queue: invalid ciphertext or wrong identity key; queue records were preserved");
    }
}

/** Commit every conversion before removing the old key. Safe to retry after a crash. */
export async function migrateLegacyQueue(identityFile: string): Promise<void> {
    const identity = JSON.parse(await fs.readFile(identityFile, "utf8"));
    await inTransaction(async client => {
        await client.query("LOCK TABLE private.mirror_outbox IN ACCESS EXCLUSIVE MODE");
        let position = "0";
        for (;;) {
            const rows = (await client.query(`SELECT position::text,id,payload FROM private.mirror_outbox
                WHERE position > $1 AND status IN ('queued','accepted') ORDER BY position LIMIT 100`, [position])).rows;
            if (!rows.length) break;
            for (const row of rows) {
                const plaintext = row.payload.trimStart().startsWith("{")
                    ? row.payload : readLegacyPayload(row.payload, identity.encryptionKey);
                let operation: { id?: string };
                try { operation = JSON.parse(plaintext); }
                catch { throw new Error("Cannot migrate mirror queue: invalid JSON payload; queue records were preserved"); }
                if (!operation || operation.id !== row.id) {
                    throw new Error("Cannot migrate mirror queue: operation ID mismatch; queue records were preserved");
                }
                if (plaintext !== row.payload) {
                    // Keep JSON property order: operation receipt digests depend on it.
                    await client.query("UPDATE private.mirror_outbox SET payload=$1,bytes=$2 WHERE id=$3",
                        [plaintext, Buffer.byteLength(plaintext), row.id]);
                }
                position = row.position;
            }
        }
        // Completed operations are never replayed and no longer need a stored request body.
        await client.query("UPDATE private.mirror_outbox SET payload='',bytes=0 WHERE status IN ('applied','rejected') AND payload<>''");
    });
    if (Object.prototype.hasOwnProperty.call(identity, "encryptionKey")) {
        delete identity.encryptionKey;
        const temporary = path.join(path.dirname(identityFile), `identity-${randomUUID()}.tmp`);
        try {
            await fs.writeFile(temporary, JSON.stringify(identity), { mode: 0o600, flag: "wx" });
            await fs.rename(temporary, identityFile);
        } finally {
            await fs.rm(temporary, { force: true });
        }
    }
}
