import assert from "assert";
import { randomUUID, verify } from "crypto";
import fs from "fs/promises";
import path from "path";
import childProcess from "child_process";
import { gunzipSync } from "zlib";
import sinon from "sinon";
import { businessSnapshotFile } from "../../src/service/mirror/snapshotArtifact";
import { config } from "../../src/config";
import { businessTables, Change, tableSQL } from "../../src/service/mirror/tables";
import { installCapture, mirrorPool, readState, writeState } from "../../src/service/mirror/database";
import { applyTransaction, digest, publishChanges } from "../../src/service/mirror/replication";
import { createSnapshot, restoreSnapshot, tableManifest } from "../../src/service/mirror/snapshots";
import { loadIdentity, signedHeaders, signatureMessage } from "../../src/service/mirror/identity";
import { migrateLegacyQueue } from "../../src/service/mirror/queueMigration";
import { isPublicAddress, httpsOrigin } from "../../src/service/mirror/transport";
import { enqueueOperation, replayOperation, QueuedOperation } from "../../src/service/mirror/operations";
import { db, privateDB } from "../../src/databases/databases";
import { operationContext, qualifyOperationQuery, OperationContext } from "../../src/databases/operationContext";
import { client } from "../utils/httpClient";
import { mirrorStatus } from "../../src/service/mirror/status";

describe("mirror replication", function() {
    this.timeout(120000);
    const original = { ...config.mirror };
    const directory = path.resolve(".deploy/mirror-tests/artifacts");
    const user = `mirror-${randomUUID()}`;
    before(async () => {
        config.mirror.stateDirectory = path.join(directory, "node");
        config.mirror.backupDirectory = path.join(directory, "backups");
        await installCapture();
        await writeState("epoch", randomUUID());
        await writeState("published", "0");
    });
    after(async () => {
        for (const table of businessTables) {
            await mirrorPool.query(`DROP TRIGGER IF EXISTS mirror_capture ON ${tableSQL(table)}`);
            await mirrorPool.query(`DROP TRIGGER IF EXISTS mirror_capture_truncate ON ${tableSQL(table)}`);
        }
        await mirrorPool.query("DELETE FROM public.\"userNames\" WHERE \"userID\"=$1", [user]);
        await mirrorPool.query("DELETE FROM public.config WHERE key='mirror-int64-test'");
        await mirrorPool.query("TRUNCATE private.mirror_capture,private.mirror_log,private.mirror_outbox,private.mirror_operation_receipts");
        config.mirror = original;
    });
    it("keeps node signing without a queue encryption key", async () => {
        const node = await loadIdentity();
        await migrateLegacyQueue(path.join(config.mirror.stateDirectory, "identity.json"));
        assert.strictEqual(Object.prototype.hasOwnProperty.call(node, "encryptionKey"), false);
        const stored = JSON.parse(await fs.readFile(path.join(config.mirror.stateDirectory, "identity.json"), "utf8"));
        assert.strictEqual(Object.prototype.hasOwnProperty.call(stored, "encryptionKey"), false);
        const headers = await signedHeaders("POST", "/api/mirror/ack", { cursor: "1" });
        assert(verify(null, Buffer.from(signatureMessage("POST", "/api/mirror/ack", headers["X-Mirror-Time"], { cursor: "1" })),
            node.publicKey, Buffer.from(headers["X-Mirror-Signature"], "base64")));
    });
    it("blocks private, mapped IPv6 and special addresses", () => {
        for (const address of ["127.0.0.1", "10.1.1.1", "169.254.169.254", "100.64.1.1", "::1", "::ffff:127.0.0.1",
            "fc00::1", "fe80::1", "fec0::1", "2001:db8::1", "3fff::1", "4000::1"]) {
            assert.strictEqual(isPublicAddress(address), false, address);
        }
        assert(isPublicAddress("8.8.8.8"));
        assert(isPublicAddress("2606:4700:4700::1111"));
        assert.throws(() => httpsOrigin("http://example.com"));
        assert.throws(() => httpsOrigin("https://user:pass@example.com"));
        assert.throws(() => httpsOrigin("https://example.com/api"));
    });
    it("keeps private repository writes in the ambient transaction and rolls them back", async () => {
        const connection = await mirrorPool.connect();
        await connection.query("BEGIN");
        const context: OperationContext = { client: connection, receivedAt: Date.now(), active: true, afterCommit: [] };
        try {
            await operationContext.run(context, async () => {
                await privateDB.prepare("run", "INSERT INTO config VALUES (?,?)", [user, "secret"]);
                await db.prepare("run", "INSERT INTO config VALUES (?,?)", [user, "public"]);
            });
            assert.strictEqual((await connection.query("SELECT value FROM private.config WHERE key=$1", [user])).rows[0].value, "secret");
        } finally { context.active = false; await connection.query("ROLLBACK"); connection.release(); }
        assert.strictEqual(await privateDB.prepare("get", "SELECT value FROM config WHERE key=?", [user]), undefined);
        assert(qualifyOperationQuery('SELECT * FROM private."sponsorTimes"', "public").includes('private."sponsorTimes"'));
        const singleCte = qualifyOperationQuery("WITH recent AS (SELECT * FROM \"sponsorTimes\") SELECT * FROM recent", "public");
        assert(singleCte.includes("FROM public.\"sponsorTimes\""));
        assert(singleCte.includes("FROM recent"));
        assert(!singleCte.includes("FROM public.recent"));
        const multiCte = qualifyOperationQuery("WITH a (id) AS (SELECT id FROM votes), \"b\" AS (SELECT * FROM a) SELECT * FROM a JOIN \"b\" ON true", "private");
        assert(multiCte.includes("FROM private.votes"));
        assert(multiCte.includes("FROM a"));
        assert(multiCte.includes("JOIN \"b\""));
        assert(!multiCte.includes("private.a") && !multiCte.includes("private.\"b\""));
    });
    it("publishes committed transactions and excludes rolled-back writes", async () => {
        const connection = await mirrorPool.connect();
        try {
            await connection.query("BEGIN");
            await connection.query('INSERT INTO public."userNames" ("userID","userName",locked) VALUES ($1,$2,0)', [user, "rolled-back"]);
            await connection.query("ROLLBACK");
        } finally { connection.release(); }
        await publishChanges();
        assert.strictEqual((await mirrorPool.query("SELECT count(*)::text AS count FROM private.mirror_log")).rows[0].count, "0");
        await mirrorPool.query('INSERT INTO public."userNames" ("userID","userName",locked) VALUES ($1,$2,0)', [user, "committed"]);
        await publishChanges();
        const event = (await mirrorPool.query("SELECT payload,digest FROM private.mirror_log ORDER BY sequence DESC LIMIT 1")).rows[0];
        assert.strictEqual(digest(event.payload), event.digest);
        assert(JSON.parse(event.payload).some((change: any) => change.row.includes("committed")));
    });
    it("uses the authoritative view when transaction allocation and commit order differ", async () => {
        const first = await mirrorPool.connect();
        const second = await mirrorPool.connect();
        try {
            await first.query("BEGIN");
            await first.query("INSERT INTO public.config VALUES ('mirror-int64-test','9007199254740993')");
            await second.query('UPDATE public."userNames" SET "userName"=\'earlier-commit\' WHERE "userID"=$1', [user]);
            await first.query('UPDATE public."userNames" SET "userName"=\'later-commit\' WHERE "userID"=$1', [user]);
            await first.query("COMMIT");
        } finally { first.release(); second.release(); }
        await publishChanges();
        const events = (await mirrorPool.query("SELECT payload FROM private.mirror_log ORDER BY mirror_log.sequence")).rows.slice(1);
        for (const event of events) {
            const rows = JSON.parse(event.payload).filter((change: any) => change.table === "public.userNames");
            assert(rows.every((change: any) => change.row.includes("later-commit")));
        }
    });
    it("queues an operation durably without exposing its business write", async () => {
        const identity = await loadIdentity();
        const operation: QueuedOperation = { id: randomUUID(), kind: "setUsername", receivedAt: Date.now(),
            query: { userID: `private-${randomUUID()}`, username: "Mirror test user" }, body: {}, ip: "203.0.113.1", userAgent: "test" };
        const before = await tableManifest(mirrorPool, "public.userNames");
        const result = await enqueueOperation(operation);
        assert.strictEqual(result.status, 200);
        assert.deepStrictEqual(await tableManifest(mirrorPool, "public.userNames"), before);
        const row = (await mirrorPool.query("SELECT * FROM private.mirror_outbox WHERE id=$1", [operation.id])).rows[0];
        assert.deepStrictEqual(JSON.parse(row.payload), operation);
        assert.strictEqual(Number(row.bytes), Buffer.byteLength(row.payload));
        const outcomes = await Promise.all([replayOperation(identity.id, operation), replayOperation(identity.id, operation)]);
        assert.strictEqual(outcomes[0].status, 200);
        assert.deepStrictEqual(outcomes[0], outcomes[1]);
        assert.strictEqual((await mirrorPool.query("SELECT count(*)::text AS count FROM private.mirror_operation_receipts WHERE operation_id=$1", [operation.id])).rows[0].count, "1");
        assert.strictEqual((await replayOperation(identity.id, { ...operation, userAgent: "different" })).status, 409);
    });
    it("rejects management writes and withholds readiness during mirror initialization", async () => {
        const mode = config.mode;
        try {
            config.mode = "mirror";
            mirrorStatus.ready = false;
            assert.strictEqual((await client.get("/api/ready", { validateStatus: () => true })).status, 503);
            assert.strictEqual((await client.get("/api/skipSegments?videoID=anything", { validateStatus: () => true })).status, 503);
            mirrorStatus.ready = true;
            assert.strictEqual((await client.post("/api/addUserAsVIP", {})).status, 403);
            for (const route of ["/api/VIEWEDVIDEOSPONSORTIME/", "/API/viewedVideoSponsorTime"]) {
                const response = await client.get(route, { params: { UUID: "missing-mirror-segment" }, validateStatus: () => true });
                assert.strictEqual(response.status, 503);
                assert.strictEqual(response.headers["x-mirror-write-status"], undefined);
                assert.strictEqual((await client.head(route, { validateStatus: () => true })).status, 405);
            }
            assert.strictEqual((await client.post("/api/mirror/upload", { operations: [] })).status, 404);
        } finally { config.mode = mode; mirrorStatus.ready = false; }
    });
    it("restores a real pg_dump and skips transactions already present in its snapshot", async () => {
        // Intentionally leave this update unpublished at snapshot creation.
        await mirrorPool.query('UPDATE public."userNames" SET "userName"=\'snapshot-value\' WHERE "userID"=$1', [user]);
        const privateMarker = `private-archive-only-${randomUUID()}`;
        await mirrorPool.query('INSERT INTO private."licenseKeys" ("licenseKey","time","type") VALUES ($1,\'1\',\'test\')', [privateMarker]);
        const spawn = sinon.spy(childProcess, "spawn");
        let snapshot: Awaited<ReturnType<typeof createSnapshot>>;
        try {
            const pending = createSnapshot();
            assert.strictEqual(createSnapshot(), pending, "concurrent snapshot consumers share one export");
            snapshot = await pending;
            assert.strictEqual(spawn.getCalls().filter(call => call.args[0] === "pg_dump").length, 1);
        } finally {
            spawn.restore();
            await mirrorPool.query('DELETE FROM private."licenseKeys" WHERE "licenseKey"=$1', [privateMarker]);
        }
        assert(snapshot);
        assert.strictEqual(snapshot.protocol, 3);
        assert(!Object.keys(snapshot.tables).includes("private.segment_daily_stats"));
        assert.strictEqual(snapshot.format, "sql-gzip");
        assert(snapshot.includedTransactions.length > 0);
        assert(!Object.keys(snapshot.tables).includes("private.oauthLicenseKeys"));
        const archive = path.join(config.mirror.backupDirectory, snapshot.id, businessSnapshotFile);
        const sql = gunzipSync(await fs.readFile(archive)).toString("utf8");
        assert(!sql.includes(privateMarker));
        assert(!sql.includes('COPY private."licenseKeys"'));
        assert(sql.includes("snapshot-value"));
        const internal = childProcess.execFileSync("pg_restore", ["--data-only", "--table=licenseKeys", "--file=-",
            path.join(config.mirror.backupDirectory, snapshot.id, "internal.dump")], { encoding: "utf8" });
        assert(internal.includes(privateMarker), "full internal backup retains non-mirror data");
        const node = await loadIdentity();
        await mirrorPool.query('UPDATE public."userNames" SET "userName"=\'incremental-value\' WHERE "userID"=$1', [user]);
        await publishChanges();
        const events = (await mirrorPool.query("SELECT sequence::text,transaction_id,payload,digest FROM private.mirror_log WHERE sequence>$1 ORDER BY mirror_log.sequence", [snapshot.cursor])).rows;
        await restoreSnapshot(snapshot, archive);
        for (const table of businessTables) assert.deepStrictEqual(await tableManifest(mirrorPool, table), snapshot.tables[table], table);
        assert((await mirrorPool.query("SELECT count(*)::text AS count FROM private.mirror_outbox")).rows[0].count !== "0");
        for (const event of events) {
            await applyTransaction({ sequence: event.sequence, transaction: event.transaction_id, changes: JSON.parse(event.payload), digest: event.digest }, snapshot.epoch);
            await applyTransaction({ sequence: event.sequence, transaction: event.transaction_id, changes: JSON.parse(event.payload), digest: event.digest }, snapshot.epoch);
        }
        assert.strictEqual((await mirrorPool.query('SELECT "userName" FROM public."userNames" WHERE "userID"=$1', [user])).rows[0].userName, "incremental-value");
        assert.strictEqual((await loadIdentity()).id, node.id);
        assert.strictEqual((await readState<any>("replica", null)).cursor, events[events.length - 1].sequence);
        const bad = { ...snapshot, sha256: "0".repeat(64) };
        await assert.rejects(restoreSnapshot(bad, archive), /checksum/);
        await fs.access(path.join(config.mirror.backupDirectory, snapshot.id, "internal.dump"));
    });
    it("replicates deletes and rolls back a whole transaction when a later row is invalid", async () => {
        const key = `delete-${randomUUID()}`;
        const epoch = await readState("epoch", "");
        await mirrorPool.query('INSERT INTO public."userNames" ("userID","userName",locked) VALUES ($1,\'remove-me\',0)', [key]);
        await mirrorPool.query('DELETE FROM public."userNames" WHERE "userID"=$1', [key]);
        await publishChanges();
        const events = (await mirrorPool.query("SELECT sequence::text,transaction_id,payload,digest FROM private.mirror_log WHERE sequence>$1 ORDER BY mirror_log.sequence",
            [(await readState<any>("replica", null)).cursor])).rows;
        for (const event of events) {
            await applyTransaction({ sequence: event.sequence, transaction: event.transaction_id, changes: JSON.parse(event.payload), digest: event.digest }, epoch);
        }
        assert.strictEqual((await mirrorPool.query('SELECT 1 FROM public."userNames" WHERE "userID"=$1', [key])).rowCount, 0);
        const state = await readState<any>("replica", null);
        const row = (await mirrorPool.query('SELECT to_jsonb(t)::text AS row FROM public."userNames" t WHERE "userID"=$1', [user])).rows[0].row;
        const changes: Change[] = [{ table: "public.userNames", action: "DELETE", old: row, row: null },
            { table: "private.oauthLicenseKeys", action: "DELETE" as const, old: "{}", row: null }];
        await assert.rejects(applyTransaction({ sequence: (BigInt(state.cursor) + 1n).toString(), transaction: "invalid", changes, digest: digest(JSON.stringify(changes)) }, epoch), /Unknown replication table/);
        assert.strictEqual((await mirrorPool.query('SELECT to_jsonb(t)::text AS row FROM public."userNames" t WHERE "userID"=$1', [user])).rows[0].row, row);
        assert.strictEqual((await readState<any>("replica", null)).cursor, state.cursor);
    });
    it("replicates only counter deltas and skips increments already covered by a full row", async () => {
        const uuid = randomUUID();
        const epoch = await readState("epoch", "");
        await mirrorPool.query(`INSERT INTO public."sponsorTimes" ("UUID","userID","videoID","startTime","endTime",votes,locked,
            "timeSubmitted",views,category,"actionType",service,hidden,"shadowHidden") VALUES ($1,$1,$1,1,3,0,0,1,0,'sponsor','skip','YouTube',0,0)`,[uuid]);
        await mirrorPool.query(`UPDATE public."sponsorTimes" SET views=views+3 WHERE "UUID"=$1`,[uuid]);
        await publishChanges();
        const state = await readState<any>("replica",null);
        const events = (await mirrorPool.query(`SELECT * FROM private.mirror_log WHERE sequence>$1 ORDER BY sequence`, [state.cursor])).rows;
        assert(events.some(e => JSON.parse(e.payload).some((c: Change) => c.action === "VIEWS" && c.views[0].delta === "3" && !c.row)));
        for (const event of events) {
            const payload = { sequence: event.sequence, transaction: event.transaction_id, changes: JSON.parse(event.payload), digest: event.digest };
            await applyTransaction(payload,epoch);
            await applyTransaction(payload,epoch);
        }
        assert.strictEqual((await mirrorPool.query(`SELECT views::text FROM public."sponsorTimes" WHERE "UUID"=$1`,[uuid])).rows[0].views,"3");
        await mirrorPool.query(`DELETE FROM public."sponsorTimes" WHERE "UUID"=$1`,[uuid]);
    });
    it("records TRUNCATE so older mirrors must reinitialize", async () => {
        const rows = (await mirrorPool.query('SELECT to_jsonb(t)::text AS row FROM public."userNames" t')).rows;
        await mirrorPool.query("TRUNCATE public.\"userNames\"");
        await publishChanges();
        assert.strictEqual(await readState("requiresSnapshot", false), true);
        for (const row of rows) await mirrorPool.query('INSERT INTO public."userNames" SELECT * FROM jsonb_populate_record(NULL::public."userNames",$1::jsonb)', [row.row]);
    });
});
