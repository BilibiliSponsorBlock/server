import assert from "assert";
import { execFileSync } from "child_process";
import path from "path";

describe("Redis local cache capacity", () => {
    for (const size of [1, 16777216]) {
        it(`initializes both local caches with a budget of ${size}`, () => {
            const modulePath = path.resolve("dist/src/service/redis/redis.js");
            const output = execFileSync(process.execPath, ["-e",
                `require(${JSON.stringify(modulePath)}); process.stdout.write('ready');`,
            ], {
                env: { ...process.env, TEST_POSTGRES: "1", redis_enabled: "false", redis_clientCacheSize: String(size) },
                encoding: "utf8",
                timeout: 15000,
            });
            assert.strictEqual(output, "ready");
        });
    }
});
