import assert from "assert";
import sinon from "sinon";
import { Request, Response } from "express";
import { PoolClient } from "pg";
import { config } from "../../src/config";
import { db } from "../../src/databases/databases";
import { getOverview } from "../../src/routes/getOverview";
import { getLeaderboard } from "../../src/routes/getLeaderboard";
import redis from "../../src/service/redis/redis";
import { invalidateWebStatistics } from "../../src/service/webStatistics";
import { QueryCacher } from "../../src/utils/queryCacher";

// These tests use the runner's isolated PostgreSQL database. Rebind only the three
// statistics relations to our own schema so full-suite fixtures cannot affect totals.
// The real SQL, transaction executor and handlers still execute; no remote APIs run.
describe("web statistics APIs", () => {
    const schema = "web_statistics_api_test";
    const ids = ["1".repeat(64), "2".repeat(64), "3".repeat(64), "4".repeat(64)];
    const origin = Date.parse("2026-11-20T03:00:00Z");
    let now = origin;
    let sequence = 0;
    let clock: sinon.SinonStub;
    let transaction: sinon.SinonStub;
    let prepare: sinon.SinonStub;
    let redisGet: sinon.SinonStub;
    let redisSet: sinon.SinonStub;
    let previous: typeof config.contributionStats;
    let previousCap: number;
    let previousReadOnly: boolean;
    let previousRedisEnabled: boolean;
    const queries: string[] = [];
    const cached = new Map<string, string>();

    const fixture = (query: string, params: unknown[] = []) => db.prepare("run", query, params);
    async function invoke(handler: typeof getOverview, query: Record<string, unknown> = {}) {
        let status = 200;
        let body: any;
        const headers: Record<string, string> = {};
        const response = {
            set(name: string, value: string) { headers[name.toLowerCase()] = value; return this; },
            status(code: number) { status = code; return this; },
            send(value: unknown) { body = value; return this; },
        } as unknown as Response;
        await handler({ query } as unknown as Request, response);
        return { status, body, headers };
    }
    const overview = () => invoke(getOverview);
    const leaderboard = (query: Record<string, unknown> = {}) => invoke(getLeaderboard, query);
    function refresh() {
        now += 300000;
        clock.returns(now);
    }
    async function segment(uuid: string, userID = ids[0], options: Record<string, unknown> = {}) {
        const row = { videoID: "video-a", startTime: 0, endTime: 20.125, votes: 1, views: 2,
            category: "sponsor", actionType: "skip", service: "YouTube", hidden: 0, shadowHidden: 0,
            timeSubmitted: now, ...options, UUID: uuid, userID };
        const columns = Object.keys(row);
        await fixture(`INSERT INTO "${schema}"."sponsorTimes" (${columns.map(key => `"${key}"`).join(",")})
            VALUES (${columns.map(() => "?").join(",")})`, Object.values(row));
    }
    async function daily(uuid: string, userID: string, date: string, skips = 2, savedMs = 40250,
        action = "skip", updated = now) {
        await fixture(`INSERT INTO "${schema}"."segment_daily_stats"
            ("stat_date","service","segment_uuid","contributor_public_id","category","action_type","skip_count","saved_ms","updated_at")
            VALUES (?,'YouTube',?,?,'sponsor',?,?,?,?)`, [date, uuid, userID, action, skips, savedMs, updated]);
    }

    before(async () => {
        await fixture(`CREATE SCHEMA "${schema}"`);
        for (const [table, source] of [["sponsorTimes", "public"], ["userNames", "public"], ["segment_daily_stats", "private"]]) {
            await fixture(`CREATE TABLE "${schema}"."${table}" (LIKE ${source}."${table}" INCLUDING ALL)`);
        }
    });
    after(async () => { await fixture(`DROP SCHEMA "${schema}" CASCADE`); });
    beforeEach(() => {
        previous = config.contributionStats;
        previousCap = config.maxRewardTimePerSegmentInSeconds;
        previousReadOnly = config.readOnly;
        previousRedisEnabled = config.redis.enabled;
        // This suite provides an in-memory Redis stub, including cache-fill assertions.
        config.redis.enabled = true;
        config.contributionStats = { enabled: false, collectionStartedAt: null };
        config.maxRewardTimePerSegmentInSeconds = 600;
        config.readOnly = false;
        // Every case has its own window, including after tests that cross midnight.
        now = origin + (++sequence) * 86400000;
        clock = sinon.stub(Date, "now").returns(now);
        invalidateWebStatistics();
        QueryCacher.invalidatePendingReads();
        cached.clear();
        queries.length = 0;
        redisGet = sinon.stub(redis, "getWithCache").callsFake(key => Promise.resolve(cached.get(String(key)) ?? null));
        redisSet = sinon.stub(redis, "setExWithCache").callsFake((key, _ttl, value) => {
            cached.set(String(key), String(value)); return Promise.resolve("OK");
        });
        const originalPrepare = db.prepare.bind(db);
        prepare = sinon.stub(db, "prepare").callsFake((type, sql, params, options) => originalPrepare(type,
            sql.replace(/(?:public|private)\."(sponsorTimes|userNames|segment_daily_stats)"/g, `"${schema}"."$1"`), params, options));
        const original = db.transaction.bind(db);
        transaction = sinon.stub(db, "transaction").callsFake(work => original(client => work({
            query: (sql: string, params?: unknown[]) => {
                queries.push(sql);
                const rebound = sql.replace(/(?:public|private)\."(sponsorTimes|userNames|segment_daily_stats)"/g,
                    `"${schema}"."$1"`);
                return client.query(rebound, params);
            },
        } as PoolClient)));
    });
    afterEach(async () => {
        transaction.restore();
        prepare.restore();
        clock.restore();
        redisGet.restore();
        redisSet.restore();
        config.contributionStats = previous;
        config.maxRewardTimePerSegmentInSeconds = previousCap;
        config.readOnly = previousReadOnly;
        config.redis.enabled = previousRedisEnabled;
        for (const table of ["sponsorTimes", "userNames", "segment_daily_stats"]) {
            await fixture(`TRUNCATE "${schema}"."${table}"`);
        }
    });

    it("returns real lifetime totals with collection disabled and filters all visibility flags", async () => {
        await segment("normal");
        await segment("cap", ids[1], { endTime: 20000, views: 3, videoID: "video-b", category: "intro" });
        await segment("mute", ids[0], { actionType: "mute", views: 999, endTime: 300 });
        await segment("internal", "PORT", { views: 1, endTime: 1 });
        for (const [uuid, options] of Object.entries({
            hidden: { hidden: 1 }, shadow: { shadowHidden: 1 }, downvoted: { votes: -2 },
            future: { timeSubmitted: now + 86400000 }, service: { service: "PeerTube" },
        })) await segment(uuid, ids[2], { ...options, views: 9999 });
        const result = await overview();
        assert.equal(result.status, 200);
        assert.deepEqual(result.body.totals, { contributors: 2, segments: 4, videos: 2, skips: 6, savedMs: 1841250 });
        assert.deepEqual(result.body.collection, { enabled: false, startedAt: null });
        assert.equal(result.body.apiVersion, 1);
        assert.equal(result.body.generatedAt, new Date(now).toISOString());
        assert.equal(result.body.history.length, 14);
        assert(result.body.history.every((day: any) => day.skips === null && day.savedMs === null));
        assert.equal(result.body.history[13].submissions, 4);
        assert.deepEqual(result.body.categories, [{ category: "sponsor", segments: 3 }, { category: "intro", segments: 1 }]);
        assert(!queries.some(sql => sql.includes('private."segment_daily_stats"')));
        assert.equal(result.headers["cache-control"], "public, max-age=60, s-maxage=300");
    });

    it("counts each video once across contributors, categories and submission dates", async () => {
        await segment("shared-a", ids[0]);
        await segment("shared-b", ids[1], { category: "intro", timeSubmitted: now - 86400000 });
        await segment("shared-c", ids[0], { category: "intro" });
        await segment("internal-video", "PORT", { videoID: "internal-video" });
        await segment("excluded-video", ids[2], { videoID: "hidden-video", hidden: 1 });
        const result = (await overview()).body;
        assert.deepEqual(result.totals, { contributors: 2, segments: 4, videos: 2, skips: 8, savedMs: 161000 });
        assert.deepEqual(result.categories, [{ category: "intro", segments: 2 }, { category: "sponsor", segments: 2 }]);
        assert.equal(result.history[12].submissions, 1);
        assert.equal(result.history[13].submissions, 3);
        assert.deepEqual((await leaderboard()).body.rows.map((row: any) => [row.publicUserID, row.submissions]),
            [[ids[0], 2], [ids[1], 1]]);
    });

    it("uses skip milliseconds, configured duration caps, and never rewards a negative duration", async () => {
        config.maxRewardTimePerSegmentInSeconds = 10;
        await segment("cap", ids[0], { startTime: 1, endTime: 200, views: 3 });
        await segment("fraction", ids[0], { endTime: 0.125, views: 2 });
        await segment("negative", ids[0], { startTime: 20, endTime: 10, views: 5 });
        const row = (await leaderboard()).body.rows[0];
        assert.deepEqual(row, { rank: 1, publicUserID: ids[0], userName: ids[0], submissions: 3, skips: 10, savedMs: 30250 });
    });

    it("uses fourteen Beijing dates, including the boundary and excluding older and future submissions", async () => {
        const today = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
        const midnight = Date.parse(`${today}T00:00:00+08:00`);
        await segment("before", ids[0], { timeSubmitted: midnight - 1 });
        await segment("after", ids[0], { timeSubmitted: midnight });
        await segment("old", ids[0], { timeSubmitted: midnight - 13 * 86400000 - 1 });
        await segment("first", ids[0], { timeSubmitted: midnight - 13 * 86400000 });
        const result = (await overview()).body;
        assert.equal(result.history[0].submissions, 1);
        assert.equal(result.history[12].submissions, 1);
        assert.equal(result.history[13].submissions, 1);
        assert.equal(result.history[13].date, today);
        assert.equal(result.totals.segments, 4);
        clock.returns(midnight + 86400000);
        const tomorrow = (await overview()).body;
        assert.notEqual(tomorrow.history[13].date, today);
        assert.equal(tomorrow.history[13].submissions, 0);
    });

    it("only reports observed daily impact after full-day coverage starts", async () => {
        const today = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
        const midnight = Date.parse(`${today}T00:00:00+08:00`);
        const date = (offset: number) => new Date(midnight + offset * 86400000 + 8 * 3600000).toISOString().slice(0, 10);
        config.contributionStats = { enabled: true, collectionStartedAt: new Date(midnight - 3 * 86400000 + 3600000).toISOString() };
        await segment("visible");
        await segment("hidden", ids[0], { hidden: 1 });
        await segment("shadow", ids[0], { shadowHidden: 1 });
        await segment("downvoted", ids[0], { votes: -2 });
        await segment("mute", ids[0], { actionType: "mute" });
        await segment("wrong-owner", ids[1]);
        await daily("visible", ids[0], date(0));
        await daily("hidden", ids[0], date(0), 100, 999999);
        await daily("shadow", ids[0], date(0), 100, 999999);
        await daily("downvoted", ids[0], date(0), 100, 999999);
        await daily("mute", ids[0], date(0), 100, 999999);
        await daily("wrong-owner", ids[0], date(0), 100, 999999);
        await daily("deleted", ids[0], date(0), 100, 999999);
        await daily("hidden", ids[0], date(-1), 100, 999999, "skip", midnight - 1000);
        await daily("visible", ids[0], date(-3), 100, 999999, "skip", midnight - 2 * 86400000 - 1000);
        await daily("untrusted-future-update", ids[0], date(-2), 100, 999999, "skip", now + 86400000);
        const result = (await overview()).body;
        const day = (offset: number) => result.history.find((item: any) => item.date === date(offset));
        assert.deepEqual(result.collection, { enabled: true, startedAt: config.contributionStats.collectionStartedAt });
        assert.equal(day(-4).skips, null);
        assert.equal(day(-3).skips, null); // Initial partial collection day.
        assert.equal(day(-2).skips, null); // No trusted collection record.
        assert.equal(day(-1).skips, 0); // Collection exists; all its segments are now hidden.
        assert.equal(day(-1).savedMs, 0);
        assert.equal(day(0).skips, 2);
        assert.equal(day(0).savedMs, 40250);
    });

    it("accepts coverage at exact Beijing midnight but treats invalid and disabled coverage as unavailable", async () => {
        const today = new Date(now + 8 * 3600000).toISOString().slice(0, 10);
        await segment("visible");
        await daily("visible", ids[0], today);
        config.contributionStats = { enabled: true, collectionStartedAt: `${today}T00:00:00+08:00` };
        assert.equal((await overview()).body.history[13].skips, 2);
        for (const startedAt of [null, "bad", "2026-02-30T00:00:00Z", "2099-01-01T00:00:00Z", "2026-01-01"]) {
            config.contributionStats.collectionStartedAt = startedAt;
            const result = await overview();
            assert.equal(result.status, 200);
            assert.equal(result.body.totals.segments, 1);
            assert.deepEqual(result.body.collection, { enabled: false, startedAt: null });
            assert.equal(result.body.history[13].skips, null);
        }
        config.contributionStats = { enabled: true, collectionStartedAt: `${today}T00:00:00+08:00` };
        config.readOnly = true;
        refresh();
        transaction.rejects(new Error("Read-only deployment rejects transactions"));
        const readOnly = await overview();
        assert.equal(readOnly.status, 200);
        assert.equal(readOnly.body.totals.segments, 1);
        assert.equal(readOnly.body.history[13].skips, null);
        assert.equal((await leaderboard()).status, 200);
    });

    it("ranks legal public IDs stably for each sort and paginates with absolute ranks", async () => {
        for (const id of ids) await segment(`row-${id}`, id, { views: id === ids[1] ? 10 : 2, endTime: id === ids[2] ? 100 : 1 });
        await segment("extra", ids[3], { views: 0 });
        for (const id of ["PORT", "A".repeat(64), "g".repeat(64), "", "a".repeat(63)]) {
            await segment(`invalid-${id}`, id, { views: 99999 });
        }
        await fixture(`INSERT INTO "${schema}"."userNames" ("userID","userName") VALUES (?,?), (?,?)`,
            [ids[0], " 用户甲 ", ids[1], "   "]);
        const result = await leaderboard();
        assert.equal(result.status, 200);
        assert.equal(result.body.sort, "submissions");
        assert.deepEqual(result.body.rows.map((row: any) => row.publicUserID), [ids[3], ids[0], ids[1], ids[2]]);
        assert.equal(result.body.rows[1].userName, "用户甲");
        assert.equal(result.body.rows[2].userName, ids[1]);
        assert.deepEqual(result.body.pagination, { page: 1, limit: 20, total: 4, totalPages: 1 });
        assert.deepEqual((await leaderboard({ sort: "saved" })).body.rows.map((row: any) => row.publicUserID),
            [ids[2], ids[1], ids[0], ids[3]]);
        assert.deepEqual((await leaderboard({ sort: "skips" })).body.rows.map((row: any) => row.publicUserID),
            [ids[1], ids[0], ids[2], ids[3]]);
        const page = (await leaderboard({ page: "2", limit: "2" })).body;
        assert.deepEqual(page.rows.map((row: any) => row.rank), [3, 4]);
        assert.deepEqual(page.rows.map((row: any) => row.publicUserID), [ids[1], ids[2]]);
        assert.deepEqual(page.pagination, { page: 2, limit: 2, total: 4, totalPages: 2 });
        assert.deepEqual((await leaderboard({ page: "10000", limit: "50" })).body.rows, []);
        assert.equal(transaction.callCount, 1); // Sorts, pages and overview share one aggregate.
        assert.equal((await overview()).body.totals.contributors, 4);
    });

    it("ranks contributors within one category from the same snapshot", async () => {
        await segment("a-sponsor-1", ids[0], { views: 1 });
        await segment("a-sponsor-2", ids[0], { views: 1, videoID: "video-b" });
        await segment("a-intro", ids[0], { category: "intro", views: 50 });
        await segment("b-sponsor", ids[1], { views: 9 });
        await segment("b-hidden-intro", ids[1], { category: "intro", hidden: 1, views: 999 });
        await segment("c-intro", ids[2], { category: "intro", views: 3 });
        await segment("internal", "PORT", { views: 100 });
        await fixture(`INSERT INTO "${schema}"."userNames" ("userID","userName") VALUES (?,?)`, [ids[1], "  Bob  "]);

        const sponsor = await leaderboard({ category: "sponsor" });
        assert.equal(sponsor.status, 200);
        assert.equal(sponsor.body.category, "sponsor");
        assert.deepEqual(sponsor.body.rows.map((row: any) => [row.publicUserID, row.submissions, row.skips]),
            [[ids[0], 2, 2], [ids[1], 1, 9]]);
        assert.equal(sponsor.body.rows[1].userName, "Bob");
        assert.deepEqual(sponsor.body.pagination, { page: 1, limit: 20, total: 2, totalPages: 1 });

        const intro = (await leaderboard({ category: "intro", sort: "skips" })).body;
        assert.deepEqual(intro.rows.map((row: any) => [row.rank, row.publicUserID, row.skips]),
            [[1, ids[0], 50], [2, ids[2], 3]]);

        // Overall ranking keeps its totals and reports no category.
        const overall = (await leaderboard()).body;
        assert.equal(overall.category, null);
        assert.equal(overall.rows.find((row: any) => row.publicUserID === ids[0]).submissions, 3);

        // A known category with no public segments is an honest empty page.
        const outro = (await leaderboard({ category: "outro" })).body;
        assert.deepEqual(outro.rows, []);
        assert.equal(outro.pagination.total, 0);
        // All of the above share a single database snapshot.
        assert.equal(queries.filter(sql => sql.includes("WITH eligible AS")).length, 1);
    });

    it("rejects unknown or repeated category parameters", async () => {
        for (const category of ["unknown", "", ["sponsor", "intro"], "SPONSOR"]) {
            assert.equal((await leaderboard({ category })).status, 400, JSON.stringify(category));
        }
        assert.equal(queries.length, 0);
    });

    it("rejects malformed, duplicate and excessive parameters before querying", async () => {
        const bad: Record<string, unknown>[] = [{ sort: "unknown" }, { sort: ["saved", "skips"] }, { sort: {} }];
        for (const key of ["page", "limit"]) {
            for (const value of ["0", "-1", "1.1", "1e2", "1x", "01", "", " 1", ["1", "2"], {}, "9007199254740993"]) {
                bad.push({ [key]: value });
            }
        }
        bad.push({ page: "10001" }, { limit: "51" });
        for (const query of bad) {
            const result = await leaderboard(query);
            assert.equal(result.status, 400, JSON.stringify(query));
            assert.equal(result.headers["cache-control"], "no-store");
        }
        assert.equal(transaction.callCount, 0);
    });

    it("returns honest empty data and an empty out-of-range page", async () => {
        const result = (await overview()).body;
        assert.deepEqual(result.totals, { contributors: 0, segments: 0, videos: 0, skips: 0, savedMs: 0 });
        assert.deepEqual(result.categories, []);
        assert.equal(result.history.length, 14);
        assert(result.history.every((day: any) => day.submissions === 0 && day.skips === null));
        assert.deepEqual((await leaderboard()).body.pagination, { page: 1, limit: 20, total: 0, totalPages: 0 });
    });

    it("coalesces both endpoints, caches without Redis and expires browser TTL at the shared boundary", async () => {
        redisGet.resolves(null);
        redisSet.resolves(null);
        await segment("first");
        const responses = await Promise.all(Array.from({ length: 8 }, (_, i) => i % 2 ? overview() : leaderboard()));
        assert(responses.every(result => result.status === 200));
        assert.equal(transaction.callCount, 1);
        assert.equal(queries.filter(sql => sql.includes("WITH eligible AS")).length, 1);
        await segment("second");
        clock.returns(now + 60000);
        const cachedResult = await overview();
        assert.equal(cachedResult.body.totals.segments, 1);
        assert.equal(cachedResult.headers["cache-control"], "public, max-age=60, s-maxage=240");
        refresh();
        assert.equal((await overview()).body.totals.segments, 2);
        assert.equal(transaction.callCount, 2);
    });

    it("refreshes a completed snapshot after replicated data changes within the same window", async () => {
        await segment("before-replication");
        assert.equal((await overview()).body.totals.segments, 1);
        await segment("after-replication");
        QueryCacher.invalidatePendingReads();
        invalidateWebStatistics();
        cached.clear();
        assert.equal((await overview()).body.totals.segments, 2);
        assert.equal(transaction.callCount, 2);
    });

    it("does not cache a read that completes after replication invalidation", async () => {
        let release: (value: string) => void;
        let began: () => void;
        const started = new Promise<void>(resolve => { began = resolve; });
        const pending = QueryCacher.get(() => {
            began();
            return new Promise<string>(resolve => { release = resolve; });
        }, "web.stats.replication-race", 300);
        await started;
        QueryCacher.invalidatePendingReads();
        release("old");
        assert.equal(await pending, "old");
        assert.equal(redisSet.callCount, 0);
        assert.equal(await QueryCacher.get(() => Promise.resolve("new"), "web.stats.replication-race", 300), "new");
        assert.equal(redisSet.callCount, 1);
    });

    it("shares a failure cooldown, recovers, and limits database admission", async () => {
        transaction.onFirstCall().rejects(new Error("test failure"));
        const failure = await overview();
        assert.equal(failure.status, 503);
        assert.equal(failure.headers["cache-control"], "no-store");
        assert.equal(failure.headers["retry-after"], "60");
        assert.equal(redisSet.callCount, 0);
        assert.equal((await leaderboard()).status, 503);
        assert.equal(transaction.callCount, 1);
        clock.returns(now + 60000);
        assert.equal((await overview()).status, 200);
        refresh();
        invalidateWebStatistics();
        const pool = sinon.stub(db, "getStats").returns({ pool: { total: config.postgres.max || 10, idle: 0, waiting: 1 } } as any);
        try {
            assert.equal((await leaderboard()).status, 503);
            pool.returns({ pool: { total: 0, idle: 0, waiting: 0 } } as any);
            assert.equal((await overview()).status, 503);
            clock.returns(now + 60000);
            assert.equal((await leaderboard()).status, 200);
        } finally { pool.restore(); }
    });
});
