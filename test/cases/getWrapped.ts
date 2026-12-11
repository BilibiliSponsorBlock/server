import assert from "assert";
import sinon from "sinon";
import { config } from "../../src/config";
import { db } from "../../src/databases/databases";
import { taipeiYear, buildWrapped } from "../../src/routes/getWrapped";
import { HashedUserID } from "../../src/types/user.model";
import { client } from "../utils/httpClient";
import { genUser } from "../utils/genUser";

describe("getWrapped", () => {
    const endpoint = "/api/wrapped";
    const user = genUser("getWrapped", "main");
    const other = genUser("getWrapped", "other");
    const empty = genUser("getWrapped", "empty");
    const year = 2025;
    // Taipei time: 2025-01-01T00:00:00+08:00 is 2024-12-31T16:00:00Z.
    const at = (iso: string) => Date.parse(iso);
    let sequence = 0;
    let previousCap: number;

    async function segment(userID: string, videoID: string, timeSubmitted: number, options: Record<string, unknown> = {}) {
        const row = { videoID, startTime: 0, endTime: 30, votes: 0, views: 1, category: "sponsor", actionType: "skip",
            service: "YouTube", hidden: 0, shadowHidden: 0, ...options,
            UUID: `wrapped-${++sequence}-${Math.random()}`, userID, timeSubmitted, locked: 0 };
        const columns = Object.keys(row);
        await db.prepare("run", `INSERT INTO "sponsorTimes" (${columns.map(key => `"${key}"`).join(",")})
            VALUES (${columns.map(() => "?").join(",")})`, Object.values(row));
    }
    async function video(videoID: string, title: string, published: number, cid = "1", part = 1) {
        await db.prepare("run", `INSERT INTO "videoInfo" ("videoID", "cid", "channelID", "title", "part", "partTitile", "published")
            VALUES (?, ?, 'channel', ?, ?, '', ?)`, [videoID, cid, title, part, published]);
    }

    before(async () => {
        previousCap = config.maxRewardTimePerSegmentInSeconds;
        await db.prepare("run", `INSERT INTO "userNames" ("userID", "userName") VALUES (?, ?)`, [user.pubID, "  Wrapper  "]);
        await video("BVwrapA", "Video A", at("2025-03-01T00:00:00Z") / 1000);
        await video("BVwrapA", "", at("2025-03-01T00:00:00Z") / 1000, "2", 2);
        await video("BVwrapB", "Video B", at("2025-06-01T00:00:00Z") / 1000);

        // In 2025 (Taipei): the first second of the year counts, the last millisecond of 2024 does not.
        await segment(user.pubID, "BVwrapA", at("2024-12-31T16:00:00Z"), { views: 10, endTime: 20 });
        await segment(user.pubID, "BVwrapA", at("2024-12-31T15:59:59.999Z"), { views: 999 });
        await segment(user.pubID, "BVwrapA", at("2025-03-01T00:10:00Z"), { views: 5, category: "intro", endTime: 10 });
        await segment(user.pubID, "BVwrapB", at("2025-06-03T02:00:00Z"), { views: 7 });
        await segment(user.pubID, "BVwrapB", at("2025-06-03T03:00:00Z"), { views: 0, category: "poi_highlight", actionType: "poi" });
        await segment(user.pubID, "BVwrapC", at("2025-06-03T04:00:00Z"), { views: 3, actionType: "mute" });
        // Shadow-hidden still counts (never reveals a shadow ban); hidden and downvoted do not.
        await segment(user.pubID, "BVwrapC", at("2025-08-01T00:00:00Z"), { views: 2, shadowHidden: 1 });
        await segment(user.pubID, "BVwrapC", at("2025-08-01T00:00:00Z"), { views: 500, hidden: 1 });
        await segment(user.pubID, "BVwrapC", at("2025-08-01T00:00:00Z"), { views: 500, votes: -2 });
        await segment(user.pubID, "BVwrapC", at("2025-08-01T00:00:00Z"), { views: 500, service: "PeerTube" });
        // 2026 (Taipei) begins at 2025-12-31T16:00:00Z.
        await segment(user.pubID, "BVwrapA", at("2025-12-31T16:00:00Z"), { views: 999 });
        await segment(other.pubID, "BVwrapA", at("2025-05-01T00:00:00Z"), { views: 999 });
    });
    beforeEach(() => { config.maxRewardTimePerSegmentInSeconds = 600; });
    after(() => { config.maxRewardTimePerSegmentInSeconds = previousCap; });

    it("summarises one Taipei calendar year of the user's own visible submissions", async () => {
        const result = await buildWrapped(user.pubID as HashedUserID, year);
        assert.equal(result.apiVersion, 1);
        assert.equal(result.year, year);
        assert.equal(result.userName, "Wrapper");
        assert.equal(result.submissions, 6);
        assert.equal(result.videos, 3);
        // Skips only count skip segments: 10 + 5 + 7 + 2.
        assert.equal(result.skips, 24);
        // 10 x 20s + 5 x 10s + 7 x 30s + 2 x 30s.
        assert.equal(result.savedMs, (200 + 50 + 210 + 60) * 1000);
        assert.deepEqual(result.categories, [
            { category: "sponsor", segments: 4 }, { category: "intro", segments: 1 }, { category: "poi_highlight", segments: 1 },
        ]);
        assert.deepEqual(result.months, [1, 0, 1, 0, 0, 3, 0, 1, 0, 0, 0, 0]);
        assert.deepEqual(result.busiestDay, { date: "2025-06-03", submissions: 3 });
        assert.equal(result.firstSubmission, "2025-01-01");
        assert.deepEqual(result.topVideos, [
            { videoID: "BVwrapA", title: "Video A", skips: 15 },
            { videoID: "BVwrapB", title: "Video B", skips: 7 },
            { videoID: "BVwrapC", title: null, skips: 2 },
        ]);
        assert.deepEqual(result.fastest, { videoID: "BVwrapA", title: "Video A", afterPublishMs: 600000 });
    });

    it("applies the reward cap to saved time", async () => {
        config.maxRewardTimePerSegmentInSeconds = 10;
        const result = await buildWrapped(user.pubID as HashedUserID, year);
        assert.equal(result.savedMs, (10 + 5 + 7 + 2) * 10 * 1000);
    });

    it("returns an honest empty year", async () => {
        const result = await buildWrapped(empty.pubID as HashedUserID, year);
        assert.deepEqual(result, {
            apiVersion: 1, year, userName: null, submissions: 0, videos: 0, skips: 0, savedMs: 0, categories: [],
            months: Array(12).fill(0), busiestDay: null, firstSubmission: null, topVideos: [], fastest: null,
        });
    });

    it("serves the summary for a private userID only", async () => {
        const res = await client.get(endpoint, { params: { userID: user.privID, year: String(year) } });
        assert.equal(res.status, 200);
        assert.equal(res.data.submissions, 6);
        assert.equal(res.headers["cache-control"], "private, no-store");
        // The public ID is a different (unknown) private ID, so it reveals nothing.
        const byPublic = await client.get(endpoint, { params: { userID: user.pubID, year: String(year) } });
        assert.equal(byPublic.status, 200);
        assert.equal(byPublic.data.submissions, 0);
    });

    it("defaults to the previous Taipei year and rejects invalid queries", async () => {
        const clock = sinon.useFakeTimers({ now: at("2025-12-31T16:30:00Z"), toFake: ["Date"] });
        try {
            assert.equal(taipeiYear(), 2026);
            const res = await client.get(endpoint, { params: { userID: user.privID } });
            assert.equal(res.status, 200);
            assert.equal(res.data.year, 2025);
            for (const params of [{ year: "2025" }, { userID: user.privID, year: "2019" },
                { userID: user.privID, year: "2027" }, { userID: user.privID, year: "25" }]) {
                assert.equal((await client.get(endpoint, { params })).status, 400, JSON.stringify(params));
            }
        } finally { clock.restore(); }
    });
});
