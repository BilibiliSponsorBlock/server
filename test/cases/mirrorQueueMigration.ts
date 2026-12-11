import assert from "assert";
import { createCipheriv, generateKeyPairSync, randomBytes, randomUUID, verify } from "crypto";
import fs from "fs/promises";
import os from "os";
import path from "path";
import { config } from "../../src/config";
import { mirrorPool } from "../../src/service/mirror/database";
import { nodeID } from "../../src/service/mirror/identity";
import { migrateLegacyQueue } from "../../src/service/mirror/queueMigration";
import { pendingOperations, QueuedOperation } from "../../src/service/mirror/operations";
import { execFileSync } from "child_process";

function legacyPayload(value: unknown, key: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(key, "hex"), iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString("base64");
}

function operation(): QueuedOperation {
    return { id: randomUUID(), kind: "setUsername", receivedAt: Date.now(),
        query: { userID: "queue-migration-fixture-user", username: "迁移测试" }, body: {}, ip: "203.0.113.1", userAgent: "fixture" };
}

describe("mirror queue storage migration", () => {
    let directory: string;
    let file: string;
    let node: { id: string; publicKey: string; privateKey: string; encryptionKey?: string };
    beforeEach(async () => {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), "bsb-queue-migration-"));
        file = path.join(directory, "identity.json");
        const keys = generateKeyPairSync("ed25519");
        const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
        node = { id: nodeID(publicKey), publicKey, privateKey: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
            encryptionKey: randomBytes(32).toString("hex") };
        await fs.writeFile(file, JSON.stringify(node), { mode: 0o600 });
        await mirrorPool.query("TRUNCATE private.mirror_outbox");
    });
    afterEach(async () => {
        await mirrorPool.query("TRUNCATE private.mirror_outbox");
        await fs.rm(directory, { recursive: true, force: true });
    });

    async function insert(value: QueuedOperation, payload: string, status = "queued") {
        await mirrorPool.query("INSERT INTO private.mirror_outbox (id,payload,bytes,status,result) VALUES ($1,$2,$3,$4,$5)",
            [value.id, payload, Buffer.byteLength(payload), status, JSON.stringify({ status: 200, body: "OK" })]);
    }

    it("converts queued and accepted records, retains identity and can resume after key cleanup", async () => {
        const first = operation();
        const second = operation();
        await insert(first, legacyPayload(first, node.encryptionKey));
        await insert(second, legacyPayload(second, node.encryptionKey), "accepted");
        await migrateLegacyQueue(file);
        const rows = (await mirrorPool.query("SELECT id,payload,bytes,status FROM private.mirror_outbox ORDER BY position")).rows;
        assert.strictEqual(rows[0].payload, JSON.stringify(first));
        assert.strictEqual(rows[1].payload, JSON.stringify(second));
        assert.strictEqual(Number(rows[0].bytes), Buffer.byteLength(JSON.stringify(first)));
        assert.deepStrictEqual(rows.map(row => row.status), ["queued", "accepted"]);
        const { encryptionKey: _oldKey, ...signingIdentity } = node;
        assert.deepStrictEqual(JSON.parse(await fs.readFile(file, "utf8")), signingIdentity);
        assert.deepStrictEqual(await pendingOperations(), [first]);
        await migrateLegacyQueue(file);
        assert.deepStrictEqual((await mirrorPool.query("SELECT payload FROM private.mirror_outbox ORDER BY position")).rows,
            [{ payload: JSON.stringify(first) }, { payload: JSON.stringify(second) }]);
    });

    it("finishes key cleanup after database conversion already committed", async () => {
        const value = operation();
        await insert(value, JSON.stringify(value));
        await migrateLegacyQueue(file);
        assert.strictEqual((await pendingOperations())[0].id, value.id);
        assert.strictEqual(JSON.parse(await fs.readFile(file, "utf8")).encryptionKey, undefined);
    });

    it("rolls back every conversion and keeps the key if a later ciphertext is corrupt", async () => {
        const first = operation();
        const second = operation();
        const encoded = legacyPayload(first, node.encryptionKey);
        await insert(first, encoded);
        await insert(second, "invalid-ciphertext");
        await assert.rejects(migrateLegacyQueue(file), /invalid ciphertext/);
        assert.strictEqual((await mirrorPool.query("SELECT payload FROM private.mirror_outbox WHERE id=$1", [first.id])).rows[0].payload, encoded);
        assert.deepStrictEqual(JSON.parse(await fs.readFile(file, "utf8")), node);
    });

    it("fails without the old key instead of losing queued operations", async () => {
        const value = operation();
        const encoded = legacyPayload(value, node.encryptionKey);
        await insert(value, encoded);
        delete node.encryptionKey;
        await fs.writeFile(file, JSON.stringify(node), { mode: 0o600 });
        await assert.rejects(migrateLegacyQueue(file), /original identity.json/);
        assert.strictEqual((await mirrorPool.query("SELECT payload FROM private.mirror_outbox WHERE id=$1", [value.id])).rows[0].payload, encoded);
    });

    it("removes only spent request bodies while keeping statuses and results", async () => {
        await insert(operation(), "old-unreadable-request", "applied");
        await insert(operation(), "old-unreadable-request", "rejected");
        await migrateLegacyQueue(file);
        const rows = (await mirrorPool.query("SELECT payload,bytes,status,result FROM private.mirror_outbox ORDER BY position")).rows;
        assert.deepStrictEqual(rows.map(row => ({ ...row, bytes: Number(row.bytes) })), [
            { payload: "", bytes: 0, status: "applied", result: { status: 200, body: "OK" } },
            { payload: "", bytes: 0, status: "rejected", result: { status: 200, body: "OK" } },
        ]);
    });

    it("reads plaintext after identity files are no longer available to the queue reader", async () => {
        const value = operation();
        await insert(value, JSON.stringify(value));
        const previous = config.mirror.stateDirectory;
        try {
            config.mirror.stateDirectory = path.join(directory, "does-not-exist");
            assert.deepStrictEqual(await pendingOperations(), [value]);
        } finally { config.mirror.stateDirectory = previous; }
    });
});

describe("mirror signing identity without queue encryption", () => {
    it("creates and reloads a keyless queue identity while preserving signing", async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bsb-identity-"));
        const modulePath = path.resolve("dist/src/service/mirror/identity.js");
        const script = `const {loadIdentity,signedHeaders}=require(${JSON.stringify(modulePath)});
            (async()=>{const node=await loadIdentity(); const headers=await signedHeaders('GET','/api/mirror/status',null);
            process.stdout.write(JSON.stringify({id:node.id,publicKey:node.publicKey,hasQueueKey:'encryptionKey' in node,headers}));})()
            .catch(()=>process.exitCode=1);`;
        try {
            const run = () => JSON.parse(execFileSync(process.execPath, ["-e", script], {
                env: { ...process.env, TEST_POSTGRES: "1", redis_enabled: "false", mirror_stateDirectory: directory },
                encoding: "utf8", timeout: 15000,
            }));
            const first = run();
            const second = run();
            assert.strictEqual(first.id, second.id);
            assert.strictEqual(first.hasQueueKey, false);
            assert.strictEqual(second.hasQueueKey, false);
            const message = JSON.stringify(["GET", "/api/mirror/status", second.headers["X-Mirror-Time"], null]);
            assert(verify(null, Buffer.from(message), second.publicKey, Buffer.from(second.headers["X-Mirror-Signature"], "base64")));
            const file = path.join(directory, "identity.json");
            const old = { ...JSON.parse(await fs.readFile(file, "utf8")), encryptionKey: "legacy-unused" };
            await fs.writeFile(file, JSON.stringify(old), { mode: 0o600 });
            assert.strictEqual(run().id, first.id);
            assert.strictEqual(run().hasQueueKey, false);
        } finally { await fs.rm(directory, { recursive: true, force: true }); }
    }).timeout(15000);
});
