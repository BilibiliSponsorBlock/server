process.env.npm_lifecycle_script = require("../package.json").scripts.test;
require("ts-node/register");
const { config } = require("../src/config");
Object.assign(config, { port: 58040, mode: "test", userCounterURL: null, webhooks: [], readOnly: false });
config.redis.enabled = true;
config.redis.socket = { host: "127.0.0.1", port: 56440 };
config.crons = { enabled: false };
config.cidReplacement.enabled = false;
config.postgres = Object.assign(config.postgres || {}, {
    enabled: true,
    host: "127.0.0.1",
    port: 55440,
    user: "contributions",
    password: "local-contributions-only",
    db: "contributions",
});
config.postgresReadOnly = { enabled: false };
const today = new Date(Date.now() + 28800000).toISOString().slice(0, 10);
config.contributionStats = {
    enabled: true,
    collectionStartedAt: new Date(Date.parse(today + "T00:00:00+08:00") - 45 * 86400000 + 12 * 3600000).toISOString(),
};
const { initDb, db, privateDB } = require("../src/databases/databases");
const { getHash } = require("../src/utils/HashCacheUtil");
(async () => {
    await initDb();
    await db.prepare("run", `UPDATE "sponsorTimes" SET "service" = 'YouTube' WHERE "UUID" LIKE 'contribution-demo-%' OR "UUID" LIKE 'contribution-ranking-demo-%'`);
    await privateDB.prepare("run", `UPDATE "segment_daily_stats" SET "service" = 'YouTube' WHERE "segment_uuid" LIKE 'contribution-demo-%' OR "segment_uuid" LIKE 'contribution-ranking-demo-%'`);
    const user = getHash("00000000-0000-4000-8000-000000000001");
    await db.prepare(
        "run",
        `INSERT INTO "userNames" ("userID","userName") VALUES (?,?) ON CONFLICT ("userID") DO UPDATE SET "userName"=excluded."userName"`,
        [user, "TIME · 本地演示"],
    );
    await db.prepare("run", `INSERT INTO "videoInfo" ("videoID","cid","channelID","title","part","published")
        VALUES ('BV1xx411c7mD','1','local-demo','本地演示视频',3,0)
        ON CONFLICT ("videoID","cid") DO UPDATE SET "part" = 3, "title" = '本地演示视频'`);
    const year = Number(today.slice(0, 4));
    let id = 0;
    for (let t = Date.parse(year + "-01-01T00:00:00+08:00"); t <= Date.parse(today + "T00:00:00+08:00"); t += 86400000) {
        const day = Math.floor(t / 86400000);
        const count = day % 11 === 0 ? 14 : day % 5 === 0 ? 7 : day % 3 === 0 ? 3 : day % 2 === 0 ? 1 : 0;
        for (let n = 0; n < count; n++) {
            const uuid = "contribution-demo-" + id++;
            await db.prepare(
                "run",
                `INSERT INTO "sponsorTimes" ("videoID","cid","startTime","endTime","votes","locked","UUID","userID","timeSubmitted","views","category","actionType","service","videoDuration","shadowHidden","hidden","hashedVideoID") VALUES (?,'1',0,30,1,0,?,?,?,0,'sponsor','skip','YouTube',100,0,0,?) ON CONFLICT ("UUID") DO NOTHING`,
                [uuid, uuid, user, Math.min(t + 3600000, Date.now()), getHash(uuid, 1)],
            );
        }
    }
    for (let i = 45; i >= 0; i--) {
        const t = Date.parse(today + "T00:00:00+08:00") - i * 86400000;
        const date = new Date(t + 28800000).toISOString().slice(0, 10);
        for (const [j, category] of ["sponsor", "intro", "interaction"].entries()) {
            const skips = Math.round((120 + Math.sin(i / 3) * 70 + (45 - i) * 6) * (1 - j * 0.28));
            await privateDB.prepare(
                "run",
                `INSERT INTO "segment_daily_stats" ("stat_date","service","segment_uuid","contributor_public_id","category","action_type","skip_count","saved_ms","updated_at") VALUES (?,'YouTube',?,?,?,'skip',?,?,?) ON CONFLICT ("stat_date","service","segment_uuid","category","action_type") DO NOTHING`,
                [date, "contribution-demo-" + j, user, category, skips, skips * (j === 0 ? 53000 : 15000), t + 3600000],
            );
        }
    }
    for (let i = 0; i < 14; i++) {
        const uuid = `contribution-ranking-demo-${i}`;
        await db.prepare("run", `INSERT INTO "sponsorTimes"
            ("videoID","cid","startTime","endTime","UUID","userID","timeSubmitted","category","actionType","service","hashedVideoID","votes","locked","views","videoDuration","shadowHidden","hidden")
            VALUES ('BV1xx411c7mD','1',?,?,?, ?,?,'sponsor','skip','YouTube','demo-rank',1,0,0,1000,0,0)
            ON CONFLICT ("UUID") DO NOTHING`, [i*45, i*45+20, uuid, user, Date.now()]);
        for (let day = 0; day < 7; day++) {
            const time = Date.parse(today + "T00:00:00+08:00") - day * 86400000;
            const date = new Date(time + 28800000).toISOString().slice(0,10);
            await privateDB.prepare("run", `INSERT INTO "segment_daily_stats"
                ("stat_date","service","segment_uuid","contributor_public_id","category","action_type","skip_count","saved_ms","updated_at")
                VALUES (?,'YouTube',?,?,'sponsor','skip',?,?,?)
                ON CONFLICT ("stat_date","service","segment_uuid","category","action_type") DO NOTHING`,
            [date, uuid, user, 1000+i*100, (14-i)*10000000, time]);
        }
    }
    for (let n = 1; n <= 5; n++) {
        const publicID = getHash(`local-community-demo-${n}`);
        await db.prepare("run", `INSERT INTO "userNames" ("userID","userName") VALUES (?,?)
            ON CONFLICT ("userID") DO UPDATE SET "userName"=excluded."userName"`, [publicID, `社区演示${["甲","乙","丙","丁","戊"][n-1]}`]);
        for (let i = 0; i < 7-n; i++) {
            const uuid = `contribution-community-demo-${n}-${i}`;
            await db.prepare("run", `INSERT INTO "sponsorTimes"
                ("videoID","cid","startTime","endTime","UUID","userID","timeSubmitted","category","actionType","service","hashedVideoID","votes","locked","views","videoDuration","shadowHidden","hidden")
                VALUES (?,'1',0,30,?,?,?,'sponsor','skip','YouTube','community-demo',1,0,0,100,0,0)
                ON CONFLICT ("UUID") DO UPDATE SET "timeSubmitted"=excluded."timeSubmitted"`, [`community-video-${n}-${i%3}`,uuid,publicID,Date.now()]);
            await privateDB.prepare("run", `INSERT INTO "segment_daily_stats" VALUES (?,'YouTube',?,?,'sponsor','skip',?,?,?)
                ON CONFLICT ("stat_date","service","segment_uuid","category","action_type") DO UPDATE SET "skip_count"=excluded."skip_count", "saved_ms"=excluded."saved_ms"`,
                [today,uuid,publicID,800*n*(i+1),800*n*(i+1)*30000,Date.now()]);
        }
    }
    console.log(JSON.stringify({ demoPublicID: user, port: 58040 }));
    global.HEADCOMMIT = "local-contributions";
    require("../src/app").createServer(() => console.log("Contribution local backend ready"));
})().catch((e) => {
    console.error(e);
    process.exit(1);
});
