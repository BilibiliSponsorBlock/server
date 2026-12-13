import assert from "assert";
import { ChildProcess, fork } from "child_process";
import fs from "fs/promises";
import path from "path";
import { randomUUID, createHash } from "crypto";
import axios from "axios";
import { Pool } from "pg";

const root = path.resolve(".deploy/mirror-integration");
const origins = { primary: "https://primary.example.com", mirror: "https://mirror.example.com" } as const;
const ports: Record<string, number> = {};
const activeNodes = new Map<string, ChildProcess>();
const administrative = new Pool({ host: process.env.postgres_host ?? "127.0.0.1", port: Number(process.env.postgres_port ?? 5432),
    user: process.env.postgres_user ?? "ci_db_user", password: process.env.postgres_password ?? "ci_db_pass", database: "postgres" });
const children: ChildProcess[] = [];
let counter = 0;
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function node(name: "primary" | "mirror", mode = name === "primary" ? "production" : "mirror"): Promise<ChildProcess> {
    const origin = origins[name];
    assert(!activeNodes.has(origin), "Stop the previous fixture before replacing it");
    const child = fork(path.resolve("test/fixtures/mirrorNode.ts"), [], { execArgv: ["-r", "ts-node/register"], silent: true,
        env: { ...process.env, TEST_POSTGRES: "1", BSB_MIRROR_FIXTURE: "1", BSB_MIRROR_FIXTURE_PORTS: JSON.stringify(ports),
            mode, port: "0", postgres_db: `bsb_test_mirror_${name}`, redis_enabled: "false", redis_clientCacheSize: "0",
            mirror_primaryURL: "https://primary.example.com", mirror_publicURL: "https://mirror.example.com",
            mirror_stateDirectory: path.join(root, name, "node"), mirror_backupDirectory: path.join(root, name, "backups") } });
    children.push(child);
    let output = "";
    child.stderr?.on("data", data => { output += String(data); });
    child.stdout?.on("data", data => { output += String(data); });
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Fixture startup timeout: ${output}`)), 45000);
        child.once("exit", code => { clearTimeout(timer); reject(new Error(`Fixture exited ${code}: ${output}`)); });
        child.once("message", message => {
            clearTimeout(timer);
            const ready = message as { ready?: boolean; port?: number };
            if (!ready.ready || !Number.isInteger(ready.port) || ready.port < 1 || ready.port > 65535) {
                reject(new Error(`Fixture did not report a listening port: ${output}`));
                return;
            }
            ports[origin] = ready.port;
            resolve();
        });
    });
    child.on("exit", () => { void fs.writeFile(path.join(root, `${name}.log`), output); });
    activeNodes.set(origin, child);
    await updatePorts();
    return child;
}
function command(child: ChildProcess, message: Record<string, unknown>): Promise<any> {
    const request = ++counter;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { child.off("message", listener); reject(new Error("Fixture command timeout")); }, 60000);
        const listener = (reply: any) => {
            if (reply.request !== request) return;
            clearTimeout(timer);
            child.off("message", listener);
            reply.error ? reject(new Error(reply.error)) : resolve(reply);
        };
        child.on("message", listener);
        child.send({ ...message, request });
    });
}
async function updatePorts(): Promise<void> {
    await Promise.all([...activeNodes.values()].map(child => command(child, { command: "ports", ports: { ...ports } })));
}
async function stop(child: ChildProcess, notify = true): Promise<void> {
    if (child.exitCode === null && child.signalCode === null && !child.killed) {
        await new Promise<void>(resolve => { child.once("exit", () => resolve()); child.kill(); });
    }
    for (const [origin, active] of activeNodes) {
        if (active !== child) continue;
        activeNodes.delete(origin);
        delete ports[origin];
    }
    if (notify) await updatePorts();
}
function http(name: keyof typeof origins) {
    const client = axios.create({ proxy: false, validateStatus: () => true });
    client.interceptors.request.use(request => {
        const port = ports[origins[name]];
        if (!port) throw new Error(`Fixture ${name} is offline`);
        request.baseURL = `http://127.0.0.1:${port}`;
        return request;
    });
    return client;
}
async function main(): Promise<void> {
    await fs.mkdir(root, { recursive: true });
    for (const name of ["primary", "mirror"]) {
        const database = `bsb_test_mirror_${name}`;
        await administrative.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    }
    process.env.mirror_requireAuth = "false";
    let primary = await node("primary");
    delete process.env.mirror_requireAuth;
    const mainHttp = http("primary");
    await command(primary, { command: "sql", sql: `INSERT INTO public."sponsorTimes"
        ("videoID","startTime","endTime","votes","UUID","userID","timeSubmitted","views","category","shadowHidden","cid","actionType","service")
        VALUES ('BV1xx411c7mD',0,10,0,'integration-segment','integration-owner',1,0,'sponsor',0,'1','skip','YouTube')` });
    let mirror = await node("mirror");
    const mirrorHttp = http("mirror");
    // Let the first scheduled snapshot complete; request status without requiring business readiness.
    for (let attempt = 0; attempt < 30; attempt++) {
        await command(mirror, { command: "sync" });
        if ((await mirrorHttp.get("/api/ready")).status === 200) break;
        await wait(300);
    }
    assert.strictEqual((await mirrorHttp.get("/api/ready")).status, 200);
    const first = await command(mirror, { command: "sql", sql: 'SELECT views::text FROM public."sponsorTimes" WHERE "UUID"=\'integration-segment\'' });
    assert.strictEqual(first.rows[0].views, "0");
    await stop(primary);
    const privateUser = `mirror-integration-${randomUUID()}`;
    const offlineSubmission = await mirrorHttp.post("/api/skipSegments", {
        videoID: "BV1xx411c7mD", cid: "1", userID: privateUser, videoDuration: 4980,
        segments: [{ segment: [20, 25], category: "sponsor", actionType: "skip", description: "" }],
    });
    assert.strictEqual(offlineSubmission.status, 503);
    const offlineView = await mirrorHttp.post("/api/viewedVideoSponsorTime", { UUID: "integration-segment" });
    assert.strictEqual(offlineView.status, 503);
    await stop(mirror);
    mirror = await node("mirror");
    assert.strictEqual((await mirrorHttp.get("/api/ready")).status, 200);
    process.env.mirror_requireAuth = "false";
    primary = await node("primary");
    delete process.env.mirror_requireAuth;
    const submission = await mirrorHttp.post("/api/skipSegments", {
        videoID: "BV1xx411c7mD", cid: "1", userID: privateUser, videoDuration: 4980,
        segments: [{ segment: [20, 25], category: "sponsor", actionType: "skip", description: "" }],
    });
    assert.strictEqual(submission.status, 200, JSON.stringify(submission.data));
    assert.strictEqual(submission.headers["x-mirror-write-status"], "forwarded");
    const submittedUUID = submission.data[0].UUID;
    await command(mirror, { command: "sync" });
    assert.strictEqual((await command(mirror, { command: "sql", sql: "SELECT count(*)::text AS count FROM public.\"sponsorTimes\" WHERE \"UUID\"=$1", params: [submittedUUID] })).rows[0].count, "1");
    const vote = await mirrorHttp.post("/api/voteOnSponsorTime", { UUID: submittedUUID, userID: privateUser, type: 0 });
    assert.strictEqual(vote.status, 200, JSON.stringify(vote.data));
    assert.strictEqual(vote.headers["x-mirror-write-status"], "forwarded");
    async function syncViews(expected: string) {
        // Usage acknowledgements no longer wait for the primary's asynchronous publication tick.
        for (let i = 0; i < 30; i++) {
            await command(mirror, { command: "sync" });
            const result = await command(mirror, { command: "sql", sql: `SELECT views::text FROM public."sponsorTimes" WHERE "UUID"='integration-segment'` });
            if (result.rows[0].views === expected) return;
            await wait(150);
        }
        assert.fail(`Mirror did not reach ${expected} views`);
    }
    const response = await mirrorHttp.post("/api/viewedVideoSponsorTime", { UUID: "integration-segment" });
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.headers["x-mirror-write-status"], "forwarded");
    await syncViews("1");
    const synced = await command(mirror, { command: "sql", sql: "SELECT views::text FROM public.\"sponsorTimes\" WHERE \"UUID\"='integration-segment'" });
    assert.strictEqual(synced.rows[0].views, "1");
    assert.strictEqual((await command(mirror, { command: "sql", sql: "SELECT votes::text FROM public.\"sponsorTimes\" WHERE \"UUID\"=$1", params: [submittedUUID] })).rows[0].votes, "-2");
    assert.strictEqual((await command(primary, { command: "sql", sql: "SELECT views::text FROM public.\"sponsorTimes\" WHERE \"UUID\"='integration-segment'" })).rows[0].views, "1");
    // Primary forwarding must preserve the direct endpoint's per-client rate limit,
    // including the existing HTTP 200 response when a view is ignored.
    await command(primary, { command: "viewLimit", max: 1 });
    for (let index = 0; index < 2; index++) {
        assert.strictEqual((await mirrorHttp.post("/api/viewedVideoSponsorTime", { UUID: "integration-segment" })).status, 200);
    }
    await syncViews("2");
    assert.strictEqual((await command(mirror, { command: "sql", sql: "SELECT views::text FROM public.\"sponsorTimes\" WHERE \"UUID\"='integration-segment'" })).rows[0].views, "2");
    await command(primary, { command: "viewLimit", max: 20 });
    assert.strictEqual((await mirrorHttp.post("/api/addUserAsVIP", {})).status, 403);
    // Switch authentication on at the main server and verify both rejection and recovery.
    await stop(primary);
    process.env.mirror_requireAuth = "true";
    primary = await node("primary");
    delete process.env.mirror_requireAuth;
    await command(mirror, { command: "sync" });
    const status = (await mirrorHttp.get("/api/mirror/status")).data;
    assert(status.error.includes("401"));
    assert.strictEqual((await mirrorHttp.post("/api/viewedVideoSponsorTime", { UUID: "integration-segment" })).status, 503);
    const identity = JSON.parse(await fs.readFile(path.join(root, "mirror", "node", "identity.json"), "utf8"));
    const token = randomUUID();
    await command(primary, { command: "sql", sql: "UPDATE private.mirror SET token=$1 WHERE id=$2",
        params: [createHash("sha256").update(token).digest("hex"), identity.id] });
    await stop(mirror);
    process.env.mirror_token = token;
    mirror = await node("mirror");
    delete process.env.mirror_token;
    await command(mirror, { command: "sync" });
    assert.strictEqual((await mirrorHttp.get("/api/mirror/status")).data.error, null);
    assert.strictEqual((await mirrorHttp.post("/api/viewedVideoSponsorTime", { UUID: "integration-segment" })).status, 200);
    await syncViews("3");
    assert.strictEqual((await command(mirror, { command: "sql", sql: "SELECT views::text FROM public.\"sponsorTimes\" WHERE \"UUID\"='integration-segment'" })).rows[0].views, "3");
    // Promote the mirror database to primary and verify direct writes continue working.
    await stop(primary);
    await stop(mirror);
    mirror = await node("mirror", "production");
    assert.strictEqual((await mirrorHttp.get("/api/status")).data.role, "primary");
    assert.strictEqual((await mirrorHttp.post("/api/viewedVideoSponsorTime", { UUID: "integration-segment" })).status, 200);
    for (let attempt = 0; attempt < 30; attempt++) {
        if ((await command(mirror, { command: "sql", sql: "SELECT views::text FROM public.\"sponsorTimes\" WHERE \"UUID\"='integration-segment'" })).rows[0].views === "4") break;
        await wait(200);
    }
    assert.strictEqual((await command(mirror, { command: "sql", sql: "SELECT views::text FROM public.\"sponsorTimes\" WHERE \"UUID\"='integration-segment'" })).rows[0].views, "4");
    assert.strictEqual((await mainHttp.get("/api/ready").catch(() => ({ status: 0 }))).status, 0);
    process.stdout.write("Mirror integration passed: two databases, initialization, synchronous forwarding, restart, reconnect, token enforcement and promotion.\n");
}
void main().catch(error => { process.stderr.write(`${(error as Error).stack}\n`); process.exitCode = 1; })
    .finally(async () => { await Promise.all(children.map(child => stop(child, false))); await administrative.end(); });
