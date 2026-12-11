import assert from "assert";
import childProcess, { ExecFileOptions } from "child_process";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { createServer, Server } from "http";
import { AddressInfo } from "net";
import sinon from "sinon";
import { config } from "../../src/config";
import { dumpDatabase } from "../../src/cronjob/dumpDatabase";
import * as snapshots from "../../src/service/mirror/snapshots";
import { Logger } from "../../src/utils/logger";

// Process failures and S3 transport are exercised without a real bucket or database.
describe("dated PostgreSQL backups", function() {
    this.timeout(10000);
    const sandbox = sinon.createSandbox();
    const originalSettings = config.dumpDatabase;
    const originalMode = config.mode;
    const originalMirror = config.mirror;
    let createSnapshot: sinon.SinonStub;
    let directory: string;
    let server: Server | undefined;
    const archive = Buffer.from("PGDMP synthetic unit-test archive");
    let exitDump: (error?: Error) => Promise<void>;
    let invoked: Promise<{ args: string[]; options: ExecFileOptions }>;

    beforeEach(async () => {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), "bsb-dump-test-"));
        config.mode = "test";
        config.dumpDatabase = { ...originalSettings, enabled: true, appExportPath: path.join(directory, "export with spaces"), s3Upload: { enabled: false } as any };
        config.mirror = { ...originalMirror, enabled: true, backupDirectory: path.join(directory, "snapshots") };
        createSnapshot = sandbox.stub(snapshots, "createSnapshot").rejects(new Error("Unexpected mirror snapshot"));
        sandbox.stub(Logger, "error");
        let ready: (value: { args: string[]; options: ExecFileOptions }) => void;
        invoked = new Promise(resolve => { ready = resolve; });
        sandbox.stub(childProcess, "execFile").callsFake(((command: string, args: string[], options: ExecFileOptions, done: (error?: Error) => void) => {
            assert.strictEqual(command, "pg_dump");
            exitDump = async error => {
                await fs.writeFile(args.find(arg => arg.startsWith("--file=")).slice(7), archive);
                done(error);
            };
            ready({ args, options });
            return {};
        }) as any);
    });
    afterEach(async () => {
        sandbox.restore();
        config.dumpDatabase = originalSettings;
        config.mode = originalMode;
        config.mirror = originalMirror;
        if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        server = undefined;
        await fs.rm(directory, { recursive: true, force: true });
    });
    async function s3(status = 200) {
        const requests: { key: string; body: Buffer; type: string; length: number }[] = [];
        server = createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on("data", chunk => chunks.push(Buffer.from(chunk)));
            req.on("end", () => {
                requests.push({ key: req.url.split("?")[0], body: Buffer.concat(chunks), type: String(req.headers["content-type"]), length: Number(req.headers["content-length"]) });
                res.writeHead(status, { "Content-Type": "application/xml" });
                res.end(status === 200 ? "" : "<Error><Code>AccessDenied</Code><Message>test denial</Message></Error>");
            });
        });
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        config.dumpDatabase.s3Upload = {
            enabled: true, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, bucket: "backup-test",
            accessKeyId: "test-access", secretAccessKey: "test-secret", region: "us-east-1", path: "/database-backups/",
        };
        return requests;
    }

    it("waits for pg_dump, dumps all schemas without shell commands, and streams the dated archive to S3", async () => {
        const requests = await s3();
        const pending = dumpDatabase();
        const { args, options } = await invoked;
        assert.ok(args.includes("--format=custom"));
        assert.ok(args.includes("--compress=gzip:1"));
        assert.ok(args.includes("--no-publications") && args.includes("--no-subscriptions"));
        assert.ok(!args.some(arg => /--(table|schema|data-only)/.test(arg)));
        assert.ok(!options.shell);
        assert.strictEqual(options.env.PGDATABASE, config.postgres.db);
        assert.strictEqual(options.env.PGPASSWORD, config.postgres.password);
        assert.ok(!args.some(arg => arg.includes(String(config.postgres.password))));
        assert.deepStrictEqual((await fs.readdir(config.dumpDatabase.appExportPath)).filter(name => name.endsWith(".dump")), []);
        assert.strictEqual(requests.length, 0);
        await exitDump();
        const result = await pending;
        assert.match(path.basename(result), /^database-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[\da-f-]+\.dump$/);
        assert.deepStrictEqual(await fs.readFile(result), archive);
        assert.strictEqual(requests.length, 1);
        assert.deepStrictEqual(requests[0], { key: `/backup-test/database-backups/${path.basename(result)}`, body: archive,
            type: "application/octet-stream", length: archive.length });
        assert.deepStrictEqual(await fs.readdir(config.dumpDatabase.appExportPath), [path.basename(result)]);
        if (process.platform !== "win32") assert.strictEqual((await fs.stat(result)).mode & 0o777, 0o600);
    });

    it("retains all historical files and creates distinct same-time archives without S3", async () => {
        sandbox.useFakeTimers({ now: new Date("2026-12-12T06:00:00.000Z"), toFake: ["Date"] });
        await fs.mkdir(config.dumpDatabase.appExportPath);
        const old = path.join(config.dumpDatabase.appExportPath, "database-2000-01-01.dump");
        await fs.writeFile(old, "historical");
        await fs.utimes(old, new Date("2000-01-01"), new Date("2000-01-01"));
        const first = dumpDatabase();
        assert.strictEqual(dumpDatabase(), first, "concurrent triggers share a running backup");
        await invoked;
        await exitDump();
        const firstPath = await first;
        const second = dumpDatabase();
        // Wait until the second process has actually been started.
        await new Promise<void>(resolve => {
            const stub = childProcess.execFile as unknown as sinon.SinonStub;
            const check = () => stub.callCount === 2 ? resolve() : setImmediate(check);
            check();
        });
        await exitDump();
        const secondPath = await second;
        assert.notStrictEqual(firstPath, secondPath);
        assert.strictEqual(await fs.readFile(old, "utf8"), "historical");
        assert.deepStrictEqual((await fs.readdir(config.dumpDatabase.appExportPath)).sort(), [path.basename(firstPath), path.basename(secondPath), path.basename(old)].sort());
    });

    it("never publishes or uploads a partial failed dump and releases the in-progress lock", async () => {
        const requests = await s3();
        const pending = dumpDatabase();
        const rejected = assert.rejects(pending, /synthetic dump failure/);
        await invoked;
        await exitDump(new Error("synthetic dump failure"));
        await rejected;
        assert.deepStrictEqual(await fs.readdir(config.dumpDatabase.appExportPath), []);
        assert.strictEqual(requests.length, 0);
        const retry = dumpDatabase();
        await new Promise<void>(resolve => {
            const stub = childProcess.execFile as unknown as sinon.SinonStub;
            const check = () => stub.callCount === 2 ? resolve() : setImmediate(check);
            check();
        });
        await exitDump();
        assert.ok(await fs.stat(await retry));
    });

    it("retains the complete local archive and reports an S3 upload failure", async () => {
        const requests = await s3(403);
        const pending = dumpDatabase();
        const rejected = assert.rejects(pending, /test denial/);
        await invoked;
        await exitDump();
        await rejected;
        const files = await fs.readdir(config.dumpDatabase.appExportPath);
        assert.strictEqual(files.length, 1);
        assert.deepStrictEqual(await fs.readFile(path.join(config.dumpDatabase.appExportPath, files[0])), archive);
        assert.strictEqual(requests.length, 1);
        assert.ok((Logger.error as sinon.SinonStub).calledWithMatch(/local backup retained/));
    });

    it("rejects an empty successful process output", async () => {
        const pending = dumpDatabase();
        const rejected = assert.rejects(pending, /empty archive/);
        await invoked;
        const stub = childProcess.execFile as unknown as sinon.SinonStub;
        // The empty staging file already exists; simulate a process exiting 0 without output.
        stub.firstCall.args[3](null);
        await rejected;
        assert.deepStrictEqual(await fs.readdir(config.dumpDatabase.appExportPath), []);
    });

    async function prepareSnapshot(): Promise<string> {
        config.mode = "production";
        const snapshot = { id: "594b55ad-b25c-4781-9ee9-626cf0c56236" } as snapshots.Snapshot;
        const snapshotDirectory = path.join(config.mirror.backupDirectory, snapshot.id);
        await fs.mkdir(snapshotDirectory, { recursive: true });
        const file = path.join(snapshotDirectory, "internal.dump");
        await fs.writeFile(file, archive, { mode: 0o600 });
        createSnapshot.resolves(snapshot);
        return file;
    }

    it("creates an explicit standalone backup when automatic backups are disabled", async () => {
        config.mode = "production";
        config.mirror.enabled = false;
        config.dumpDatabase.enabled = false;
        const pending = dumpDatabase();
        await invoked;
        await exitDump();
        assert.deepStrictEqual(await fs.readFile(await pending), archive);
        assert.ok(createSnapshot.notCalled);
    });

    it("coalesces mirror triggers, retains a hard link, and uploads that completed archive without pg_dump", async () => {
        const source = await prepareSnapshot();
        const requests = await s3();
        let finishSnapshot: (snapshot: snapshots.Snapshot) => void;
        const snapshot = { id: path.basename(path.dirname(source)) } as snapshots.Snapshot;
        createSnapshot.returns(new Promise(resolve => { finishSnapshot = resolve; }));
        const pending = dumpDatabase();
        assert.strictEqual(dumpDatabase(), pending);
        await assert.rejects(fs.access(config.dumpDatabase.appExportPath), { code: "ENOENT" });
        assert.strictEqual(requests.length, 0);
        finishSnapshot(snapshot);
        const retained = await pending;
        assert.ok(createSnapshot.calledOnce);
        assert.ok((childProcess.execFile as unknown as sinon.SinonStub).notCalled);
        assert.notStrictEqual(retained, source);
        assert.strictEqual((await fs.stat(source)).ino, (await fs.stat(retained)).ino);
        assert.deepStrictEqual(await fs.readFile(retained), archive);
        assert.deepStrictEqual(await fs.readdir(config.dumpDatabase.appExportPath), [path.basename(retained)]);
        assert.deepStrictEqual(requests.map(request => request.body), [archive]);
        assert.ok(requests[0].key.endsWith(`/${path.basename(retained)}`));
        await fs.rm(path.dirname(source), { recursive: true });
        assert.deepStrictEqual(await fs.readFile(retained), archive, "mirror cleanup cannot remove the retained backup");
    });

    it("returns the mirror internal archive without dated retention or S3 when disabled", async () => {
        const source = await prepareSnapshot();
        const requests = await s3();
        config.dumpDatabase.enabled = false;
        assert.strictEqual(await dumpDatabase(), source);
        assert.ok(createSnapshot.calledOnce);
        assert.ok((childProcess.execFile as unknown as sinon.SinonStub).notCalled);
        await assert.rejects(fs.access(config.dumpDatabase.appExportPath), { code: "ENOENT" });
        assert.strictEqual(requests.length, 0);
    });

    for (const code of ["EXDEV", "ENOTSUP", "EPERM"]) {
        it(`copies the completed mirror archive when hard linking fails with ${code}`, async () => {
            const source = await prepareSnapshot();
            sandbox.stub(fs, "link").rejects(Object.assign(new Error("hard link unavailable"), { code }));
            const retained = await dumpDatabase();
            assert.notStrictEqual((await fs.stat(source)).ino, (await fs.stat(retained)).ino);
            await fs.rm(path.dirname(source), { recursive: true });
            assert.deepStrictEqual(await fs.readFile(retained), archive);
            if (process.platform !== "win32") assert.strictEqual((await fs.stat(retained)).mode & 0o777, 0o600);
            assert.ok((childProcess.execFile as unknown as sinon.SinonStub).notCalled);
            assert.deepStrictEqual(await fs.readdir(config.dumpDatabase.appExportPath), [path.basename(retained)]);
        });
    }

    it("does not publish or upload a partial mirror copy and leaves the source intact", async () => {
        const source = await prepareSnapshot();
        const requests = await s3();
        sandbox.stub(fs, "link").rejects(Object.assign(new Error("different device"), { code: "EXDEV" }));
        sandbox.stub(fs, "copyFile").callsFake(async (_source, target) => {
            await fs.writeFile(target, "partial");
            throw new Error("copy interrupted");
        });
        await assert.rejects(dumpDatabase(), /copy interrupted/);
        assert.deepStrictEqual(await fs.readdir(config.dumpDatabase.appExportPath), []);
        assert.deepStrictEqual(await fs.readFile(source), archive);
        assert.strictEqual(requests.length, 0);
    });

    it("keeps both completed mirror and dated archives when S3 fails", async () => {
        const source = await prepareSnapshot();
        await s3(403);
        await assert.rejects(dumpDatabase(), /test denial/);
        const files = await fs.readdir(config.dumpDatabase.appExportPath);
        assert.strictEqual(files.length, 1);
        assert.deepStrictEqual(await fs.readFile(path.join(config.dumpDatabase.appExportPath, files[0])), archive);
        assert.deepStrictEqual(await fs.readFile(source), archive);
        assert.ok((childProcess.execFile as unknown as sinon.SinonStub).notCalled);
    });

    it("rejects a skipped snapshot without exporting again and allows retry", async () => {
        config.mode = "production";
        createSnapshot.resolves(null);
        await assert.rejects(dumpDatabase(), /No ready mirror snapshot/);
        const source = await prepareSnapshot();
        config.dumpDatabase.enabled = false;
        assert.strictEqual(await dumpDatabase(), source);
        assert.ok((childProcess.execFile as unknown as sinon.SinonStub).notCalled);
    });

    it("rejects missing or empty internal archives even when retention is disabled", async () => {
        const source = await prepareSnapshot();
        config.dumpDatabase.enabled = false;
        await fs.writeFile(source, "");
        await assert.rejects(dumpDatabase(), /no completed internal archive/);
        await fs.rm(source);
        await assert.rejects(dumpDatabase(), { code: "ENOENT" });
        await assert.rejects(fs.access(config.dumpDatabase.appExportPath), { code: "ENOENT" });
        assert.ok((childProcess.execFile as unknown as sinon.SinonStub).notCalled);
    });
});
