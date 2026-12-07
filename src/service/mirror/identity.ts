import { createCipheriv, createDecipheriv, createHash, generateKeyPairSync, randomBytes, sign, verify } from "crypto";
import fs from "fs/promises";
import path from "path";
import { config } from "../../config";

export interface NodeIdentity { id: string; publicKey: string; privateKey: string; encryptionKey: string }
export const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
let identity: NodeIdentity;
export function nodeID(publicKey: string): string {
    const hash = createHash("sha256").update(publicKey).digest("hex").slice(0, 32);
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20)}`;
}
export async function loadIdentity(): Promise<NodeIdentity> {
    if (identity) return identity;
    const root = path.resolve(config.mirror.stateDirectory);
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const file = path.join(root, "identity.json");
    try { identity = JSON.parse(await fs.readFile(file, "utf8")); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        const keys = generateKeyPairSync("ed25519");
        const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
        identity = { id: nodeID(publicKey), publicKey,
            privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(), encryptionKey: randomBytes(32).toString("hex") };
        try { await fs.writeFile(file, JSON.stringify(identity), { mode: 0o600, flag: "wx" }); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            identity = JSON.parse(await fs.readFile(file, "utf8"));
        }
    }
    if (identity.id !== nodeID(identity.publicKey) || !/^[a-f0-9]{64}$/.test(identity.encryptionKey)) throw new Error("Invalid node identity file");
    if (!verify(null, Buffer.from(identity.id), identity.publicKey, sign(null, Buffer.from(identity.id), identity.privateKey))) throw new Error("Invalid node key pair");
    return identity;
}
export async function signedHeaders(method: string, route: string, body: unknown): Promise<Record<string, string>> {
    const node = await loadIdentity();
    const timestamp = String(Date.now());
    return { "X-Mirror-ID": node.id, "X-Mirror-Time": timestamp,
        "X-Mirror-Signature": sign(null, Buffer.from(signatureMessage(method, route, timestamp, body)), node.privateKey).toString("base64") };
}
export function signatureMessage(method: string, route: string, timestamp: string, body: unknown): string {
    return JSON.stringify([method, route, timestamp, body ?? null]);
}
export function encryptOperation(value: unknown, key: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "hex"), iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
}
export function decryptOperation(value: string, key: string): unknown {
    const bytes = Buffer.from(value, "base64");
    const decipher = createDecipheriv("aes-256-gcm", Buffer.from(key, "hex"), bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
}
