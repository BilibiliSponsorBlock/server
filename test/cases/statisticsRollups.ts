import assert from "assert";
import { randomUUID } from "crypto";
import { config } from "../../src/config";
import { db } from "../../src/databases/databases";
import { withTransaction } from "../../src/databases/transaction";
import { configureRollups, refreshRollups, retryDelay, RollupPending, useRollups } from "../../src/service/statistics/rollups";
import { writeViewBatch } from "../../src/service/segment/segmentDailyStats";
import { getWebStatistics, invalidateWebStatistics } from "../../src/service/webStatistics";
import { getHash } from "../../src/utils/HashCacheUtil";

// Runs only inside the project's isolated bsb_test_* PostgreSQL harness.
describe("primary dashboard and contributor rollups", function() {
    this.timeout(60000);
    const uuid = randomUUID();
    const owner = getHash(uuid,1);
    const mode = config.mode;
    const previous = config.contributionStats;
    const enabled = config.statistics.rollupEnabled;
    const now = Date.now();
    const today = new Date(now + 8*3600000).toISOString().slice(0,10);
    const refresh = async () => {
        for (let attempt = 0; attempt < 500; attempt++) if (!await refreshRollups(now)) return;
        throw new Error("Rollup backlog did not drain");
    };
    const daily = () => db.prepare("get", `SELECT * FROM private.contributor_daily_stats WHERE user_id=? AND stat_date=?`, [owner,today]);
    const report = (count: number) => withTransaction(c => writeViewBatch(c, Array.from({ length: count }, () => ({ uuid, receivedAt: now }))));
    before(async () => {
        assert(config.mode === "test" && /^bsb_test_/.test(config.postgres.db));
        config.mode = "production";
        config.contributionStats = { enabled: true, collectionStartedAt: new Date(now-31*86400000).toISOString() };
        config.statistics.rollupEnabled = true;
        await configureRollups();
        await db.prepare("run", `INSERT INTO public."sponsorTimes" ("UUID","userID","videoID","startTime","endTime",votes,locked,
            "timeSubmitted",views,category,"actionType",service,hidden,"shadowHidden") VALUES (?,?,?,1,3,0,0,?,0,'sponsor','skip','YouTube',0,0)`,
        [uuid,owner,uuid,now]);
    });
    after(async () => {
        try {
            config.statistics.rollupEnabled = false;
            await configureRollups();
            await db.prepare("run", `DELETE FROM public."sponsorTimes" WHERE "UUID"=?`,[uuid]);
            await db.prepare("run", "DELETE FROM private.segment_daily_stats WHERE segment_uuid=?",[uuid]);
        } finally { config.mode = mode; config.contributionStats = previous; config.statistics.rollupEnabled = enabled; }
    });
    it("backfills once, applies counter deltas once, and reevaluates moderation without erasing attribution", async () => {
        await report(3);
        await refresh();
        assert(await withTransaction(c => useRollups(c,now)));
        assert.strictEqual((await daily()).public_skips,3);
        await report(2);
        await refresh();
        await refresh();
        const row = await daily();
        assert.strictEqual(row.skips,5);
        assert.strictEqual(row.saved_ms,10000);
        assert.strictEqual(row.public_skips,5);
        const categories = await db.prepare("all", `SELECT category,skips,saved_ms FROM private.contributor_daily_category_stats
            WHERE user_id=? AND stat_date=?`, [owner,today]);
        assert.deepStrictEqual(categories, [{ category: "sponsor", skips: 5, saved_ms: 10000 }]);
        const total = await db.prepare("get", "SELECT skips FROM private.contributor_totals WHERE user_id=?", [owner]);
        assert.strictEqual(total.skips,5);
        await db.prepare("run", `UPDATE public."sponsorTimes" SET hidden=1 WHERE "UUID"=?`,[uuid]);
        await refresh();
        assert.strictEqual((await daily()).public_skips,0);
        assert.strictEqual((await daily()).skips,5);
        await db.prepare("run", `UPDATE public."sponsorTimes" SET "shadowHidden"=1 WHERE "UUID"=?`,[uuid]);
        await refresh();
        assert.strictEqual((await daily()).skips,0);
    });
    it("updates a late report outside the recent window and removes it from public totals after deletion", async () => {
        const late = now - 22 * 86400000;
        const date = new Date(late + 8 * 3600000).toISOString().slice(0,10);
        const read = async () => Number((await db.prepare("get", `SELECT skips FROM private.dashboard_daily_stats WHERE stat_date=?`, [date]))?.skips ?? 0);
        await db.prepare("run", `UPDATE public."sponsorTimes" SET hidden=0,"shadowHidden"=0,"timeSubmitted"=? WHERE "UUID"=?`,[late,uuid]);
        await refresh();
        const before = await read();
        await withTransaction(c => writeViewBatch(c, [{ uuid, receivedAt: late }]));
        await refresh();
        assert.strictEqual(await read(),before + 1);
        await db.prepare("run", `DELETE FROM public."sponsorTimes" WHERE "UUID"=?`, [uuid]);
        await refresh();
        assert.strictEqual(await read(),before);
    });
    it("resumes after a failed video page, keeps intervening writes and never serves a partial overview", async () => {
        const size = config.statistics.rollupSeedBatchSize;
        const ids = [randomUUID(), randomUUID(), randomUUID()];
        const state = () => db.prepare("get", `SELECT phase,page_cursor,generation,ready,
            (SELECT count(*) FROM private.dashboard_video_refs) AS refs FROM private.statistics_rollup_state`);
        try {
            await db.prepare("run", `INSERT INTO public."sponsorTimes" ("UUID","userID","videoID","startTime","endTime",votes,locked,
                "timeSubmitted",views,category,"actionType",service,hidden,"shadowHidden")
                SELECT id,?,CASE WHEN id=? THEN ? ELSE ? END,1,3,1,0,?,0,'sponsor','skip','YouTube',0,0
                FROM unnest(?::text[]) AS rows(id)`, [owner,ids[0],ids[0],ids[1],now,ids]);
            await db.prepare("run", "UPDATE private.statistics_rollup_state SET identity='' WHERE id");
            assert.strictEqual(await refreshRollups(now),true);
            assert.strictEqual((await state()).phase,"owners");
            await assert.rejects(withTransaction(c => useRollups(c,now)),RollupPending);
            for (let n=0; n<200 && (await state()).phase === "owners"; n++) await refreshRollups(now);
            assert.strictEqual((await state()).phase,"videos");
            config.statistics.rollupSeedBatchSize = 1;
            await refreshRollups(now);
            const saved = await state();
            assert(saved.page_cursor && !saved.ready);
            // Raise after the INSERT but before the cursor can commit. Both must roll back.
            await db.prepare("run", `CREATE FUNCTION private.fail_checkpoint() RETURNS trigger LANGUAGE plpgsql AS $$
                BEGIN RAISE EXCEPTION 'checkpoint interrupted'; END $$;
                CREATE TRIGGER fail_checkpoint BEFORE UPDATE ON private.statistics_rollup_state
                FOR EACH ROW EXECUTE FUNCTION private.fail_checkpoint()`);
            try { await assert.rejects(refreshRollups(now), /checkpoint interrupted/); }
            finally {
                await db.prepare("run", `DROP TRIGGER fail_checkpoint ON private.statistics_rollup_state;
                    DROP FUNCTION private.fail_checkpoint()`);
            }
            await configureRollups();
            assert.deepStrictEqual(await state(),saved);
            await refreshRollups(now);
            assert.notStrictEqual((await state()).page_cursor,saved.page_cursor);
            config.statistics.rollupSeedBatchSize = size;
            await withTransaction(c => writeViewBatch(c,[{ uuid: ids[0], receivedAt: now }]));
            await refresh();
            assert.strictEqual((await state()).phase,"active");
            assert.strictEqual((await db.prepare("get", `SELECT count(*) AS n FROM private.dashboard_video_refs
                WHERE video_id=ANY(?::text[])`,[ids])).n,2);
            assert.strictEqual((await db.prepare("get", "SELECT sum(skips) AS n FROM private.contributor_totals WHERE user_id=?",[owner])).n,1);
            await assert.rejects(withTransaction(c => useRollups(c,now+300001)),RollupPending);
            invalidateWebStatistics();
            const overview = await getWebStatistics(true);
            const full = await getWebStatistics();
            assert.strictEqual(overview.snapshot.contributors.length,0);
            assert.deepStrictEqual(overview.snapshot.overview.totals,full.snapshot.overview.totals);
            assert.deepStrictEqual(overview.snapshot.overview.history,full.snapshot.overview.history);
        } finally {
            config.statistics.rollupSeedBatchSize = size;
            invalidateWebStatistics();
            await db.prepare("run", `DELETE FROM public."sponsorTimes" WHERE "UUID"=ANY(?::text[])`, [ids]);
            await db.prepare("run", "DELETE FROM private.segment_daily_stats WHERE segment_uuid=ANY(?::text[])",[ids]);
        }
    });
    it("backs off repeated worker failures without retrying faster than the regular interval", () => {
        assert.deepStrictEqual([1,2,3,4,5,6,100].map(retryDelay), [30000,60000,120000,240000,480000,900000,900000]);
    });
});
