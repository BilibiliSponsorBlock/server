import { lookup } from "dns/promises";
import { BlockList, isIP } from "net";
import https from "https";
import { createWriteStream } from "fs";
import { pipeline } from "stream/promises";
import { Transform } from "stream";
import { config } from "../../config";
import { signedHeaders } from "./identity";

const blocked = new BlockList();
const blockedV6 = new BlockList();
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [network, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
    ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16],
    ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3]] as [string, number][]) blocked.addSubnet(network, bits, "ipv4");
for (const [network, bits] of [["::", 96], ["::ffff:0:0", 96], ["64:ff9b::", 96], ["100::", 64],
    ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as [string, number][]) blockedV6.addSubnet(network, bits, "ipv6");
export function isPublicAddress(address: string): boolean {
    const family = isIP(address);
    return family === 4 ? !blocked.check(address, "ipv4")
        : family === 6 && globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
}
export function httpsOrigin(value: string): string {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname !== "/") throw new Error("Expected a public HTTPS origin");
    return url.origin;
}
export class MirrorHTTPError extends Error {
    constructor(public status: number, public response: any) { super(`Mirror request failed: HTTP ${status}`); }
}

// Reuse sockets only within the currently validated origin/address pair.
const agents = new Map<string, https.Agent>();
function agentFor(url: URL, address: string) {
    const key = `${url.origin}/${address}`;
    if (!agents.has(key)) {
        if (agents.size >= 64) agents.delete(agents.keys().next().value);
        agents.set(key, new https.Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 2, timeout: 30000 }));
    }
    return agents.get(key);
}

function requestAtAddress(
    url: URL,
    method: string,
    headers: Record<string, string>,
    data: string | undefined,
    address: { address: string; family: number },
    download?: { file: string; bytes: number }
): Promise<{ result: any; retryable: boolean }> {
    return new Promise((resolve, reject) => {
        let headersReceived = false;
        const fail = (error: unknown) => {
            reject(Object.assign(error instanceof Error ? error : new Error(String(error)), { retryable: !headersReceived }));
        };
        const request = https.request(url, { method, headers, agent: agentFor(url, address.address), rejectUnauthorized: true, family: address.family,
            lookup: (_name, _options, callback) => callback(null, address.address, address.family) }, response => {
            headersReceived = true;
            const ok = response.statusCode === 200;
            if (ok && download) {
                let bytes = 0;
                const limit = new Transform({ transform(chunk, _encoding, done) {
                    bytes += chunk.length;
                    done(bytes > download.bytes ? new Error("Snapshot exceeded advertised size") : null, chunk);
                } });
                void pipeline(response, limit, createWriteStream(download.file, { mode: 0o600 }))
                    .then(() => bytes === download.bytes ? resolve({ result: undefined, retryable: false }) : fail(new Error("Incomplete snapshot")), fail);
                return;
            }
            const chunks: Buffer[] = [];
            let bytes = 0;
            response.on("data", (chunk: Buffer) => {
                bytes += chunk.length;
                if (bytes > config.mirror.requestMaxBytes * 2) response.destroy(new Error("Mirror response too large"));
                else chunks.push(chunk);
            });
            response.on("error", fail);
            response.on("end", () => {
                if (!ok) { reject(new MirrorHTTPError(response.statusCode ?? 500, null)); return; }
                let result: unknown;
                try { result = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
                catch { fail(new Error("Invalid mirror JSON response")); return; }
                resolve({ result, retryable: false });
            });
        });
        const deadline = setTimeout(() => request.destroy(new Error("Mirror request deadline exceeded")), download ? 3600000 : 30000);
        deadline.unref();
        request.on("close", () => clearTimeout(deadline));
        request.setTimeout(30000, () => request.destroy(new Error("Mirror request timed out")));
        request.on("error", fail);
        request.end(data);
    });
}

/** Resolve once, reject every private answer, and pin each connection attempt to validated answers (IPv4 first). No redirects. */
export async function mirrorRequest(origin: string, route: string, method = "GET", body?: unknown, download?: { file: string; bytes: number }): Promise<any> {
    const base = httpsOrigin(origin);
    if (!route.startsWith("/api/mirror/") || route.startsWith("//")) throw new Error("Invalid mirror route");
    const url = new URL(route, base);
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const addresses = await lookup(hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(answer => !isPublicAddress(answer.address))) throw new Error("Mirror address is not public");
    const candidates = [
        ...addresses.filter(answer => answer.family === 4),
        ...addresses.filter(answer => answer.family !== 4),
    ];
    const data = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = { ...await signedHeaders(method, `${url.pathname}${url.search}`, body),
        ...(config.mirror.token && config.mirror.primaryURL && base === httpsOrigin(config.mirror.primaryURL) && !url.pathname.endsWith("/challenge")
            ? { Authorization: `Bearer ${config.mirror.token}` } : {}),
        ...(data ? { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(data)) } : {}) };
    let lastError: unknown;
    for (const address of candidates) {
        try {
            const response = await requestAtAddress(url, method, headers, data, address, download);
            return response.result;
        } catch (error) {
            if (error instanceof MirrorHTTPError || (error as { retryable?: boolean })?.retryable !== true) throw error;
            lastError = error;
        }
    }
    throw lastError;
}
