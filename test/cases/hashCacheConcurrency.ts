import assert from "assert";
import crypto from "crypto";
import sinon from "sinon";
import { config } from "../../src/config";
import redis from "../../src/service/redis/redis";
import { getHash, getHashCache } from "../../src/utils/HashCacheUtil";

describe("hash cache concurrent loads", () => {
    const sandbox = sinon.createSandbox();
    afterEach(() => sandbox.restore());

    it("shares one cold hash calculation and cache fill among concurrent requests", async () => {
        const expected = getHash("concurrent-hash-value");
        sandbox.stub(config.redis, "disableHashCache").value(false);
        const read = sandbox.stub(redis, "get").resolves(null);
        const write = sandbox.stub(redis, "set").resolves("OK");
        const hash = sandbox.spy(crypto, "createHash");
        const values = await Promise.all(Array.from({ length: 40 }, () => getHashCache("concurrent-hash-value")));
        assert.deepStrictEqual(values, Array(40).fill(expected));
        sinon.assert.calledOnce(read);
        sinon.assert.calledOnce(write);
        assert.strictEqual(hash.callCount, 40);
    });

    it("reuses local hashes without retaining tasks or change non-default hash rounds", async () => {
        sandbox.stub(config.redis, "disableHashCache").value(false);
        const read = sandbox.stub(redis, "get").resolves("cached-hash");
        assert.strictEqual(await getHashCache("later-hash-value"), "cached-hash");
        assert.strictEqual(await getHashCache("later-hash-value"), "cached-hash");
        assert.strictEqual(read.callCount, 1);
        assert.strictEqual(await getHashCache("later-hash-value", 1), getHash("later-hash-value", 1));
        assert.strictEqual(read.callCount, 1);
    });
});
