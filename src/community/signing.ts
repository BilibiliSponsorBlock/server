import { createHash, createPrivateKey, createPublicKey, sign, verify } from "crypto";

export interface SignedDocument {
    payload: string;
    signature: string;
}

export const MAX_DOCUMENT_BYTES = 256 * 1024;

export function sha256(data: Buffer | string): string {
    return createHash("sha256").update(data).digest("hex");
}

function ed25519PublicKey(pem: string) {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 public key");
    return key;
}

/** Sign the exact UTF-8 payload bytes; consumers never have to canonicalize JSON. */
export function signDocument(value: unknown, privateKeyPem: string): SignedDocument {
    const key = createPrivateKey(privateKeyPem);
    if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 private key");
    const bytes = Buffer.from(JSON.stringify(value));
    if (bytes.length > MAX_DOCUMENT_BYTES / 2) throw new Error("Signed payload is too large");
    return { payload: bytes.toString("base64"), signature: sign(null, bytes, key).toString("base64") };
}

export function verifyDocument(document: unknown, publicKeyPem: string): unknown {
    if (!isRecord(document) || typeof document.payload !== "string" || typeof document.signature !== "string"
        || JSON.stringify(document).length > MAX_DOCUMENT_BYTES) throw new Error("Invalid signed document");
    const bytes = Buffer.from(document.payload, "base64");
    if (bytes.toString("base64") !== document.payload
        || !verify(null, bytes, ed25519PublicKey(publicKeyPem), Buffer.from(document.signature, "base64"))) {
        throw new Error("Document signature verification failed");
    }
    return JSON.parse(bytes.toString("utf8"));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validId(value: unknown): value is string {
    return typeof value === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
}

export function validVersion(value: unknown): value is number {
    return Number.isSafeInteger(value) && Number(value) > 0;
}

export function validDate(value: unknown): value is string {
    return typeof value === "string" && Number.isFinite(Date.parse(value));
}
