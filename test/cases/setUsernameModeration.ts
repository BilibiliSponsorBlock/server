import assert from "assert";
import sinon from "sinon";
import axios from "axios";
import { config } from "../../src/config";
import { db, privateDB } from "../../src/databases/databases";
import { UsernameModerationApi } from "../../src/service/api/UsernameModerationApi";
import * as Locks from "../../src/service/redis/redisLock";
import { getHash } from "../../src/utils/HashCacheUtil";
import { client } from "../utils/httpClient";

const userID = "username_moderation_route_test";
const username = "Requested nickname";

async function clearUser(): Promise<void> {
    await db.prepare("run", 'DELETE FROM "userNames" WHERE "userID" = ?', [getHash(userID)]);
    await privateDB.prepare("run", 'DELETE FROM "userNameLogs" WHERE "userID" = ?', [getHash(userID)]);
}

const changeUsername = () => client.post("/api/setUsername", null, { params: { userID, username } });
const savedUser = () => db.prepare("get", 'SELECT "userName" FROM "userNames" WHERE "userID" = ?', [getHash(userID)]);

async function assertSaved(): Promise<void> {
    assert.strictEqual((await savedUser()).userName, username);
    const log = await privateDB.prepare("get", 'SELECT "newUserName" FROM "userNameLogs" WHERE "userID" = ?', [getHash(userID)]);
    assert.strictEqual(log.newUserName, username);
}

describe("username moderation route", () => {
    const sandbox = sinon.createSandbox();
    beforeEach(async () => {
        await clearUser();
        sandbox.stub(Locks, "acquireLock").resolves({ status: true, unlock: () => void 0 });
    });
    afterEach(async () => {
        sandbox.restore();
        await clearUser();
    });

    it("persists approved usernames and their change log", async () => {
        const moderation = sandbox.stub(UsernameModerationApi, "checkNickname").resolves(true);
        assert.strictEqual((await changeUsername()).status, 200);
        sinon.assert.calledOnceWithExactly(moderation, username);
        await assertSaved();
    });

    it("keeps the previous username and does not log a change when moderation rejects it", async () => {
        await db.prepare("run", 'INSERT INTO "userNames" ("userID", "userName", "locked") VALUES (?, ?, 0)', [getHash(userID), "Previous nickname"]);
        sandbox.stub(UsernameModerationApi, "checkNickname").resolves(false);
        const response = await changeUsername();
        assert.strictEqual(response.status, 400);
        assert.strictEqual(response.data, "用户名不符合规范");
        assert.strictEqual((await savedUser()).userName, "Previous nickname");
        const log = await privateDB.prepare("get", 'SELECT * FROM "userNameLogs" WHERE "userID" = ?', [getHash(userID)]);
        assert.ok(!log);
    });

    it("preserves fail-open behavior when the configured moderation service fails", async () => {
        sandbox.stub(UsernameModerationApi, "checkNickname").rejects(new Error("synthetic moderation outage"));
        const unexpectedRequest = sandbox.stub(axios, "post").rejects(new Error("unexpected fallback request"));
        assert.strictEqual((await changeUsername()).status, 200);
        sinon.assert.notCalled(unexpectedRequest);
        await assertSaved();
    });

    it("allows username changes without any moderation service configured", async () => {
        sandbox.stub(config, "usernameModerationApiURL").value("");
        sandbox.stub(config, "usernameModerationApiModel").value("");
        const unexpectedRequest = sandbox.stub(axios, "post").rejects(new Error("unexpected moderation request"));
        assert.strictEqual((await changeUsername()).status, 200);
        sinon.assert.notCalled(unexpectedRequest);
        await assertSaved();
    });
});
