// Reproducible isolated fixture; never point this helper at an existing database.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { generateKeyPairSync } = require("node:crypto");
const { Client } = require("pg");
const { exportPublicSegments, publishSnapshot } = require("./dist/src/community/cli");
const { signDocument, sha256 } = require("./dist/src/community/signing");
const { gunzipSync } = require("node:zlib");

async function main() {
    const mode = process.argv[2];
    if (mode === "verify" || mode === "verify-empty") {
        const expected = mode === "verify" ? 1 : 0;
        const expectedVersion = mode === "verify" ? 1 : 2;
        const deadline = Date.now() + 15_000;
        while (true) {
            const capability = await fetch("http://replica:9876/api/capabilities").then(response => response.json()).catch(() => null);
            if (capability?.snapshotVersion === expectedVersion) break;
            if (Date.now() >= deadline) throw new Error(`Replica did not load generation ${expectedVersion}`);
            await new Promise(resolve => setTimeout(resolve, 250));
        }
        const response = await fetch("http://replica:9876/api/skipSegments?videoID=BV1234567890&cid=123");
        assert.equal(response.status, 200);
        const segments = await response.json();
        assert.equal(segments.length, expected);
        if (expected) assert.deepEqual(segments[0].segment, [10, 20]);
        assert.equal((await fetch("http://replica:9876/api/ready")).status, 200);
        assert.equal((await fetch("http://replica:9876/api/skipSegments", { method: "POST" })).status, 405);
        assert.equal((await fetch("http://replica:9876/api/peers")).status, 200);
        console.log(`PASS: ${mode}; ready, compatible playback response, read-only API, signed directory`);
        return;
    }
    if (process.env.PGDATABASE !== "community_test" || process.env.PGHOST !== "database") {
        throw new Error("Fixture is restricted to the isolated Compose database");
    }
    const db = new Client();
    await db.connect();
    try {
        if (mode === "seed") {
            await fs.mkdir("/work/config", { recursive: true });
            await fs.mkdir("/work/data", { recursive: true });
            await fs.chown("/work/data", 1000, 1000);
            const keys = generateKeyPairSync("ed25519");
            const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
            await fs.writeFile("/work/private.pem", privateKey, { mode: 0o600 });
            await fs.writeFile("/work/config/public.pem", keys.publicKey.export({ type: "spki", format: "pem" }));
            const directory = { schemaVersion: 1, revision: 1, updatedAt: new Date().toISOString(),
                expiresAt: new Date(Date.now() + 86400000).toISOString(),
                nodes: [{ id: "test-replica", name: "Docker fixture", url: "https://example.test", mode: "read-only", dataset: "smoke" }] };
            await fs.writeFile("/work/config/peers.json", JSON.stringify(signDocument(directory, privateKey)));
            await fs.writeFile("/work/config/replica.json", JSON.stringify({ nodeId: "test-replica", datasetId: "smoke",
                publicKeyFile: "public.pem", sources: ["http://publisher/latest.json"], allowHttpForDevelopment: true,
                dataDirectory: "/work/data", syncIntervalSeconds: 60,
                directoryFile: "peers.json", directoryPublicKeyFile: "public.pem" }));
            await db.query(`CREATE TABLE public."sponsorTimes" (
                "videoID" text, cid text, "UUID" text, "startTime" real, "endTime" real,
                category text, "actionType" text, "videoDuration" real, votes integer, locked integer,
                reputation real, description text, service text, hidden integer, "shadowHidden" integer,
                "userID" text, "userAgent" text)`);
            await db.query(`INSERT INTO public."sponsorTimes" VALUES
                ('BV1234567890','123',$1,10,20,'sponsor','skip',100,0,0,0,'','YouTube',0,0,'private-user','private-agent'),
                ('BV1234567890','123',$2,30,40,'sponsor','skip',100,0,0,0,'','YouTube',0,1,'shadow-user','private-agent'),
                ('BV1234567890','123',$3,50,60,'sponsor','skip',100,-2,0,0,'','YouTube',0,0,'hidden-user','private-agent')`,
            ["a".repeat(64), "b".repeat(64), "c".repeat(64)]);
            const segments = await exportPublicSegments(db);
            assert.equal(segments.length, 1);
            await publishSnapshot(segments, "smoke", 1, privateKey, "/work/published");
            const signed = JSON.parse(await fs.readFile("/work/published/latest.json", "utf8"));
            const manifest = JSON.parse(Buffer.from(signed.payload, "base64"));
            const archive = await fs.readFile(`/work/published/${manifest.file}`);
            const text = gunzipSync(archive).toString();
            assert.equal(sha256(archive), manifest.sha256);
            assert(!text.includes("private-user") && !text.includes("userAgent") && !text.includes("shadow-user"));
            console.log("PASS: real PostgreSQL export excludes private columns, shadow-hidden and downvoted segments");
        } else if (mode === "remove") {
            await db.query('UPDATE public."sponsorTimes" SET hidden = 1');
            await publishSnapshot(await exportPublicSegments(db), "smoke", 2,
                await fs.readFile("/work/private.pem", "utf8"), "/work/published");
            console.log("Published complete empty generation 2");
        } else throw new Error("Expected seed, remove, verify or verify-empty");
    } finally { await db.end(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
