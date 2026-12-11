import { createHash, generateKeyPairSync, sign, verify } from "crypto";
import fs from "fs/promises";
import path from "path";
import { config } from "../../config";

export interface NodeIdentity { id: string; publicKey: string; privateKey: string }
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
            privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
        try { await fs.writeFile(file, JSON.stringify(identity), { mode: 0o600, flag: "wx" }); }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            identity = JSON.parse(await fs.readFile(file, "utf8"));
        }
    }
    if (identity.id !== nodeID(identity.publicKey)) throw new Error("Invalid node identity file");
    if (!verify(null, Buffer.from(identity.id), identity.publicKey, sign(null, Buffer.from(identity.id), identity.privateKey))) throw new Error("Invalid node key pair");
    // Old files may still contain a queue key until the startup migration completes.
    identity = { id: identity.id, publicKey: identity.publicKey, privateKey: identity.privateKey };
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
