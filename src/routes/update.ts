import { createHash, timingSafeEqual } from "crypto";
import { Request, Response } from "express";
import { config } from "../config";
import { db } from "../databases/databases";

interface ExtensionRelease {
    channel: "stable";
    version: string;
    releaseUrl: string;
    publishedAt: string;
}

const releaseBaseUrl = "https://github.com/BilibiliSponsorBlock/plugin/releases/tag/";

function parseVersion(version: unknown): number[] | null {
    if (typeof version !== "string" || version.length > 23 || version.trim() !== version
            || !/^(0|[1-9][0-9]*)(\.(0|[1-9][0-9]*)){0,3}$/.test(version)) return null;
    const parts = version.split(".").map(Number);
    if (parts.some(part => part > 65535)) return null;
    return [...parts, ...Array<number>(4 - parts.length).fill(0)];
}

function compareVersions(left: number[], right: number[]): number {
    for (let i = 0; i < 4; i++) {
        if (left[i] !== right[i]) return left[i] - right[i];
    }
    return 0;
}

export async function getUpdate(req: Request, res: Response): Promise<Response> {
    res.setHeader("Cache-Control", "no-store");
    if ((req.query.channel ?? "stable") !== "stable") {
        return res.status(400).send({ error: "invalid_channel" });
    }
    try {
        const release: ExtensionRelease = await db.prepare("get",
            `SELECT "channel", "version", "releaseUrl", "publishedAt"
             FROM public."extensionUpdates" WHERE "channel" = ?`, ["stable"]);
        return release ? res.status(200).send(release) : res.status(404).send({ error: "no_release" });
    } catch {
        return res.status(503).send({ error: "update_unavailable" });
    }
}

export async function postUpdate(req: Request, res: Response): Promise<Response> {
    res.setHeader("Cache-Control", "no-store");
    if (config.readOnly) {
        res.setHeader("Allow", "GET, HEAD, OPTIONS");
        return res.status(405).send({ error: "read_only" });
    }
    // This dedicated publishing credential is never stored in the database or logs.
    const key = process.env.UPDATE_PUBLISH_KEY;
    if (!key || key.length < 32 || /\s/.test(key)) return res.status(503).send({ error: "publishing_disabled" });
    const authorization = req.get("Authorization") ?? "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
    const digest = (value: string) => createHash("sha256").update(value).digest();
    if (!timingSafeEqual(digest(token), digest(key))) {
        return res.status(401).send({ error: "unauthorized" });
    }

    const { channel, version, releaseUrl } = req.body ?? {};
    if (channel !== "stable") return res.status(400).send({ error: "invalid_channel" });
    const parts = parseVersion(version);
    // Exact matching also excludes userinfo, ports, escaping, queries and fragments.
    if (!parts || (releaseUrl !== releaseBaseUrl + version && releaseUrl !== `${releaseBaseUrl}v${version}`)) {
        return res.status(400).send({ error: "invalid_release" });
    }

    try {
        const result = await db.transaction(async client => {
            // A transaction-scoped database lock also serializes the first INSERT,
            // across workers and processes. A row lock alone cannot lock an absent row.
            await client.query("SELECT pg_advisory_xact_lock(1112752725, 1)");
            const current = (await client.query<ExtensionRelease>(
                `SELECT "channel", "version", "releaseUrl", "publishedAt"
                 FROM public."extensionUpdates" WHERE "channel" = $1`, [channel])).rows[0];
            if (current) {
                const comparison = compareVersions(parts, parseVersion(current.version));
                if (comparison < 0 || (comparison === 0 && current.releaseUrl !== releaseUrl)) {
                    return { status: 409, body: { error: "release_conflict" } };
                }
                if (comparison === 0) return { status: 200, body: current };
            }
            const release: ExtensionRelease = { channel, version, releaseUrl, publishedAt: new Date().toISOString() };
            await client.query(
                `INSERT INTO public."extensionUpdates" ("channel", "version", "releaseUrl", "publishedAt")
                 VALUES ($1, $2, $3, $4)
                 ON CONFLICT ("channel") DO UPDATE SET
                    "version" = EXCLUDED."version", "releaseUrl" = EXCLUDED."releaseUrl",
                    "publishedAt" = EXCLUDED."publishedAt"`,
                [channel, version, releaseUrl, release.publishedAt]);
            return { status: 200, body: release };
        });
        return res.status(result.status).send(result.body);
    } catch {
        return res.status(503).send({ error: "update_unavailable" });
    }
}
