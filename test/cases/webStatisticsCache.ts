import assert from "assert";
import sinon from "sinon";
import { Request, Response } from "express";
import { config } from "../../src/config";
import { getOverview } from "../../src/routes/getOverview";
import { getLeaderboard } from "../../src/routes/getLeaderboard";
import { invalidateWebStatistics, WebOverview } from "../../src/service/webStatistics";
import { QueryCacher } from "../../src/utils/queryCacher";

function deferred<T>() {
    let resolve: (value: T) => void;
    let reject: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

// Exercise the real service coordinator and both HTTP handlers without a database.
// The SQL/visibility/history semantics are covered by webStatistics.ts against PostgreSQL.
describe("web statistics cache coordination", () => {
    const origin = Date.parse("2027-01-01T00:00:00Z");
    let sequence = 0;
    let now: number;
    let clock: sinon.SinonStub;
    let load: sinon.SinonStub;
    let previous: typeof config.contributionStats;
    let previousCap: number;
    let previousReadOnly: boolean;

    function snapshot(segments = 1, generatedAt = now) {
        const contributor = { publicUserID: "1".repeat(64), userName: "Public user", submissions: segments,
            skips: segments * 2, savedMs: segments * 2000 };
        const overview: WebOverview = { apiVersion: 1, generatedAt: new Date(generatedAt).toISOString(),
            totals: { contributors: 1, segments, videos: 1, skips: contributor.skips, savedMs: contributor.savedMs },
            collection: { enabled: false, startedAt: null }, history: [], categories: [{ category: "sponsor", segments }] };
        return { overview, contributors: [contributor], categoryContributors: { sponsor: [contributor] } };
    }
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
    const leaderboard = () => invoke(getLeaderboard, { category: "sponsor", sort: "saved" });
    function advance(milliseconds: number) {
        now += milliseconds;
        clock.returns(now);
    }

    beforeEach(() => {
        previous = config.contributionStats;
        previousCap = config.maxRewardTimePerSegmentInSeconds;
        previousReadOnly = config.readOnly;
        config.contributionStats = { enabled: false, collectionStartedAt: null };
        config.maxRewardTimePerSegmentInSeconds = 600;
        config.readOnly = false;
        now = origin + (++sequence) * 86400000;
        clock = sinon.stub(Date, "now").returns(now);
        load = sinon.stub(QueryCacher, "get").resolves(snapshot());
        invalidateWebStatistics();
    });
    afterEach(async () => {
        // Finish with a successful refresh so fake-time cooldowns cannot leak to other suites.
        advance(60000);
        invalidateWebStatistics();
        load.resetBehavior();
        load.resolves(snapshot());
        await overview();
        invalidateWebStatistics();
        load.restore();
        clock.restore();
        config.contributionStats = previous;
        config.maxRewardTimePerSegmentInSeconds = previousCap;
        config.readOnly = previousReadOnly;
    });

    it("shares failures across routes and windows, with cooldown measured from completion", async () => {
        advance(290000);
        const started = deferred<void>();
        const gate = deferred<ReturnType<typeof snapshot>>();
        load.callsFake(() => { started.resolve(); return gate.promise; });
        const first = overview();
        await started.promise;
        advance(10000);
        gate.reject(new Error("statement timeout"));
        const failure = await first;
        assert.equal(failure.status, 503);
        assert.equal(failure.headers["cache-control"], "no-store");
        assert.equal(failure.headers["retry-after"], "60");
        advance(20000);
        const failures = await Promise.all([overview(), leaderboard(), overview(), leaderboard()]);
        assert(failures.every(result => result.status === 503 && result.headers["retry-after"] === "40"));
        assert.equal(load.callCount, 1);
        advance(40000);
        load.resolves(snapshot());
        const recovered = await Promise.all([overview(), leaderboard(), overview(), leaderboard()]);
        assert(recovered.every(result => result.status === 200));
        assert.equal(load.callCount, 2);
    });

    it("serves bounded last-good data without renewing generatedAt or HTTP freshness", async () => {
        const initial = await overview();
        const initialRanking = await leaderboard();
        const generated = now;
        advance(300000);
        load.rejects(new Error("statement timeout"));
        const stale = await Promise.all([overview(), leaderboard()]);
        assert(stale.every(result => result.status === 200 && result.headers["cache-control"] === "no-store"));
        assert.deepEqual(stale[0].body, initial.body);
        assert.deepEqual(stale[1].body, initialRanking.body);
        assert.equal(load.callCount, 2);
        await Promise.all([overview(), leaderboard()]);
        assert.equal(load.callCount, 2);
        advance(generated + 30 * 60000 - 1000 - now);
        assert.equal((await overview()).status, 200);
        assert.equal(load.callCount, 3);
        advance(1000);
        const expired = await leaderboard();
        assert.equal(expired.status, 503);
        assert.equal(expired.headers["cache-control"], "no-store");
        assert.equal(expired.headers["retry-after"], "59");
        assert.equal(load.callCount, 3);
    });

    it("retains a successful read crossing a window and never overlaps the next window", async () => {
        advance(299000);
        const source = snapshot();
        const started = deferred<void>();
        const gate = deferred<ReturnType<typeof snapshot>>();
        load.callsFake(() => { started.resolve(); return gate.promise; });
        const first = overview();
        await started.promise;
        advance(2000);
        const second = leaderboard();
        assert.equal(load.callCount, 1);
        gate.resolve(source);
        const responses = await Promise.all([first, second]);
        assert(responses.every(result => result.status === 200 && result.headers["cache-control"] === "no-store"));
        assert(responses.every(result => result.body.generatedAt === source.overview.generatedAt));
        load.rejects(new Error("next refresh failed"));
        const fallback = await overview();
        assert.equal(fallback.status, 200);
        assert.deepEqual(fallback.body, source.overview);
        assert.equal(load.callCount, 2);
    });

    it("discards invalidated reads without releasing admission before they settle", async () => {
        await overview();
        advance(300000);
        const source = snapshot();
        const started = deferred<void>();
        const gate = deferred<ReturnType<typeof snapshot>>();
        load.callsFake(() => { started.resolve(); return gate.promise; });
        const first = overview();
        await started.promise;
        invalidateWebStatistics();
        QueryCacher.invalidatePendingReads();
        const blocked = await leaderboard();
        assert.equal(blocked.status, 503);
        assert.equal(load.callCount, 2);
        gate.resolve(source);
        assert.equal((await first).status, 503);
        load.resolves(snapshot(2));
        const refreshed = await overview();
        assert.equal(refreshed.status, 200);
        assert.equal(refreshed.body.totals.segments, 2);
        assert.equal(load.callCount, 3);
    });

    it("clears fallback on visibility invalidation without bypassing the failure cooldown", async () => {
        await overview();
        advance(300000);
        load.rejects(new Error("statement timeout"));
        assert.equal((await overview()).status, 200);
        invalidateWebStatistics();
        QueryCacher.invalidatePendingReads();
        const responses = await Promise.all([overview(), leaderboard()]);
        assert(responses.every(result => result.status === 503 && result.headers["cache-control"] === "no-store"));
        assert.equal(load.callCount, 2);
    });

    it("does not reuse fallback under a different cap or collection policy", async () => {
        await overview();
        config.maxRewardTimePerSegmentInSeconds = 10;
        load.rejects(new Error("statement timeout"));
        assert.equal((await overview()).status, 503);
        config.maxRewardTimePerSegmentInSeconds = 600;
        config.contributionStats = { enabled: true, collectionStartedAt: new Date(now).toISOString() };
        assert.equal((await leaderboard()).status, 503);
        config.readOnly = true;
        assert.equal((await overview()).status, 503);
        assert.equal(load.callCount, 2);
    });

    it("rechecks last-good age after a failed refresh finishes", async () => {
        await overview();
        advance(30 * 60000 - 1000);
        const started = deferred<void>();
        const gate = deferred<ReturnType<typeof snapshot>>();
        load.callsFake(() => { started.resolve(); return gate.promise; });
        const waiting = overview();
        await started.promise;
        advance(2000);
        gate.reject(new Error("statement timeout"));
        const response = await waiting;
        assert.equal(response.status, 503);
        assert.equal(response.headers["cache-control"], "no-store");
        assert.equal(response.headers["retry-after"], "60");
    });
});
