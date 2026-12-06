import assert from "assert/strict";
import { generateKeyPairSync } from "crypto";
import { promises as fs } from "fs";
import { createServer, Server } from "http";
import os from "os";
import path from "path";
import { AddressInfo } from "net";
import { createReplicaApp } from "../../src/community/replicaApp";
import { ReplicaStore } from "../../src/community/replicaStore";
import { createSnapshot, parsePublicSegment, verifySnapshot } from "../../src/community/snapshot";
import { parseDirectory } from "../../src/community/directory";
import { sha256, signDocument, verifyDocument } from "../../src/community/signing";

const keys = generateKeyPairSync("ed25519");
const privateKey = keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
const segment = parsePublicSegment({ videoID: "BV1234567890", cid: "123", UUID: "a".repeat(64), startTime: 10, endTime: 20,
    category: "sponsor", actionType: "skip", videoDuration: 100, votes: 0, locked: false, reputation: 0,
    description: "", service: "YouTube" });

async function listen(server: Server): Promise<string> {
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function close(server: Server): Promise<void> {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

describe("community read replica proof of concept", function() {
    this.timeout(15000);

    it("authenticates exact bytes and rejects private fields, malformed data, counts and duplicates", () => {
        const snapshot = createSnapshot([segment], "main", 1, privateKey);
        assert.equal(verifySnapshot(snapshot.signed, snapshot.archive, "main", publicKey).manifest.version, 1);
        assert.throws(() => verifySnapshot(snapshot.signed, snapshot.archive, "other", publicKey));
        const changed = { ...snapshot.signed, payload: Buffer.from("{}").toString("base64") };
        assert.throws(() => verifySnapshot(changed, snapshot.archive, "main", publicKey));
        assert.throws(() => verifySnapshot(snapshot.signed, Buffer.from("broken"), "main", publicKey));
        assert.throws(() => parsePublicSegment({ ...segment, userID: "secret" }));
        assert.throws(() => parsePublicSegment({ ...segment, votes: -2 }));
        assert.throws(() => parsePublicSegment({ ...segment, endTime: 9 }));
        assert.throws(() => parsePublicSegment({ ...segment, category: "__proto__" }));
        const wrongCount = signDocument({ ...snapshot.manifest, recordCount: 2 }, privateKey);
        assert.throws(() => verifySnapshot(wrongCount, snapshot.archive, "main", publicKey));
        const duplicate = createSnapshot([segment, segment], "main", 2, privateKey);
        assert.throws(() => verifySnapshot(duplicate.signed, duplicate.archive, "main", publicKey));
        const otherKey = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
        assert.throws(() => verifySnapshot(snapshot.signed, snapshot.archive, "main", otherKey));
    });

    it("validates signed HTTPS directories without accepting expired or duplicate nodes", () => {
        const value = { schemaVersion: 1, revision: 1, updatedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 86400000).toISOString(),
            nodes: [{ id: "node-a", name: "A", url: "https://a.example", mode: "read-only", dataset: "main" }] };
        assert.equal(parseDirectory(verifyDocument(signDocument(value, privateKey), publicKey)).nodes.length, 1);
        assert.throws(() => parseDirectory({ ...value, expiresAt: "2000-01-01" }));
        assert.throws(() => parseDirectory({ ...value, nodes: [...value.nodes, ...value.nodes] }));
        assert.throws(() => parseDirectory({ ...value, nodes: [{ ...value.nodes[0], url: "http://a.example" }] }));
    });

    it("keeps the last good generation through corruption, rollback, conflicting versions and publisher outage", async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bsb-replica-"));
        let snapshot = createSnapshot([segment], "main", 1, privateKey);
        let corrupt = false;
        let redirect = false;
        let requests = 0;
        const publisher = createServer((req, res) => {
            requests++;
            if (redirect) { res.writeHead(302, { Location: "/elsewhere" }).end(); return; }
            if (req.url === "/latest.json") res.end(JSON.stringify(snapshot.signed));
            else res.end(corrupt ? Buffer.from("corrupt") : snapshot.archive);
        });
        const url = await listen(publisher);
        const settings = { datasetId: "main", publicKey, sources: [`${url}/latest.json`],
            dataDirectory: directory, allowHttpForDevelopment: true };
        const store = new ReplicaStore(settings);
        let stopped = false;
        try {
            await store.refresh();
            assert.equal(store.current.manifest.version, 1);
            snapshot = createSnapshot([], "main", 2, privateKey);
            corrupt = true;
            await store.refresh();
            assert.equal(store.current.manifest.version, 1);
            corrupt = false;
            await store.refresh();
            assert.equal(store.current.manifest.version, 2);
            assert.equal(store.current.byHash.size, 0, "full snapshot removes old segments");
            snapshot = createSnapshot([segment], "main", 1, privateKey);
            await store.refresh();
            assert.equal(store.current.manifest.version, 2);
            assert.match(store.lastError, /rollback/);
            snapshot = createSnapshot([segment], "main", 2, privateKey);
            await store.refresh();
            assert.match(store.lastError, /Conflicting/);
            redirect = true;
            const before = requests;
            await store.refresh();
            assert.equal(requests, before + 1, "redirect is not followed");
            await close(publisher);
            stopped = true;
            const restarted = new ReplicaStore(settings);
            await restarted.restore();
            await restarted.refresh();
            assert.equal(restarted.current.manifest.version, 2);
            assert.equal(restarted.current.byHash.size, 0);
        } finally {
            if (!stopped) await close(publisher);
            await fs.rm(directory, { recursive: true, force: true });
        }
    });

    it("tries independent mirrors and refuses an untrusted transport by default", async () => {
        const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bsb-replica-mirrors-"));
        const first = createSnapshot([segment], "main", 1, privateKey);
        const second = createSnapshot([], "main", 2, privateKey);
        const publisher = createServer((req, res) => {
            const snapshot = req.url.startsWith("/new/") ? second : first;
            res.end(req.url.endsWith("latest.json") ? JSON.stringify(snapshot.signed) : snapshot.archive);
        });
        const url = await listen(publisher);
        try {
            const settings = { datasetId: "main", publicKey, dataDirectory: directory,
                sources: [`${url}/old/latest.json`, `${url}/new/latest.json`] };
            const denied = new ReplicaStore(settings);
            await assert.rejects(denied.refresh());
            assert.equal(denied.current, undefined);
            const store = new ReplicaStore({ ...settings, allowHttpForDevelopment: true });
            await Promise.all([store.refresh(), store.refresh()]);
            assert.equal(store.current.manifest.version, 2);
            assert.equal(store.current.byHash.size, 0);
            const restarted = new ReplicaStore({ ...settings, publicKey: generateKeyPairSync("ed25519").publicKey
                .export({ type: "spki", format: "pem" }).toString() });
            await restarted.restore();
            assert.equal(restarted.current, undefined, "disk snapshots must also pass pinned-key validation");
        } finally {
            await close(publisher);
            await fs.rm(directory, { recursive: true, force: true });
        }
    });

    it("serves CID-isolated playback data, labels and explicit read-only responses", async () => {
        const full = parsePublicSegment({ ...segment, UUID: "c".repeat(64), actionType: "full", startTime: 0, endTime: 0 });
        const other = parsePublicSegment({ ...segment, cid: "456", UUID: "b".repeat(64) });
        const snapshot = createSnapshot([segment, other, full], "main", 1, privateKey);
        const store = new ReplicaStore({ datasetId: "main", publicKey, sources: ["https://example.test/latest.json"], dataDirectory: "/unused" });
        const app = createReplicaApp(store, "test-node");
        const server = createServer(app);
        const url = await listen(server);
        try {
            assert.equal((await fetch(`${url}/api/ready`)).status, 503);
            store.current = verifySnapshot(snapshot.signed, snapshot.archive, "main", publicKey);
            assert.equal((await fetch(`${url}/api/ready`)).status, 200);
            const result = await (await fetch(`${url}/api/skipSegments?videoID=${segment.videoID}&cid=123&actionType=skip`)).json();
            assert.equal(result.length, 1);
            assert.deepEqual(result[0].segment, [10, 20]);
            assert.equal(result[0].cid, "123");
            assert.equal(result[0].userID, undefined);
            const prefix = sha256(segment.videoID).slice(0, 4);
            const hash = await (await fetch(`${url}/api/skipSegments/${prefix}`)).json();
            assert.equal(hash[0].videoID, segment.videoID);
            const labels = await (await fetch(`${url}/api/videoLabels/${prefix}`)).json();
            assert.deepEqual(labels[0].segments, [{ cid: "123", category: "sponsor" }]);
            assert.equal((await fetch(`${url}/api/skipSegments?videoID=${segment.videoID}&bad=1`)).status, 400);
            assert.equal((await fetch(`${url}/api/skipSegments`, { method: "POST" })).status, 405);
            assert.equal((await fetch(`${url}/api/voteOnSponsorTime?UUID=${segment.UUID}`)).status, 404);
            assert.equal((await (await fetch(`${url}/api/capabilities`)).json()).writePolicy, "disabled");
        } finally { await close(server); }
    });

    it("selects overlap winners without merging independent CID pages", () => {
        const winner = parsePublicSegment({ ...segment, UUID: "d".repeat(64), votes: 10, startTime: 11, endTime: 21 });
        const snapshot = createSnapshot([segment, winner], "main", 1, privateKey);
        const index = verifySnapshot(snapshot.signed, snapshot.archive, "main", publicKey);
        assert.equal(index.query(sha256(segment.videoID).slice(0, 4), ["sponsor"], ["skip"])[0].segments[0].UUID, winner.UUID);
    });
});
