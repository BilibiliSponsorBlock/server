WITH totals AS (
    SELECT "segment_uuid", SUM("skip_count") AS "skips", SUM("saved_ms") AS "savedMs"
    FROM private.segment_daily_stats WHERE "contributor_public_id" = $1 AND "service" = 'YouTube'
    AND "action_type" = 'skip' AND "stat_date" >= $2 AND "stat_date" <= $3
    GROUP BY "segment_uuid" HAVING SUM("skip_count") > 0
), ranked AS (
    SELECT s."UUID" AS "uuid", s."videoID" AS "videoID", s."cid", s."startTime" AS "startTime",
        s."endTime" AS "endTime", s."category", t."skips", t."savedMs",
        ROW_NUMBER() OVER (ORDER BY t."skips" DESC, t."savedMs" DESC, s."UUID") AS "skipRank",
        ROW_NUMBER() OVER (ORDER BY t."savedMs" DESC, t."skips" DESC, s."UUID") AS "timeRank"
    FROM totals t JOIN public."sponsorTimes" s ON s."UUID" = t."segment_uuid"
    WHERE s."userID" = $4 AND s."service" = 'YouTube' AND s."actionType" = 'skip'
    AND s."hidden" = 0 AND s."shadowHidden" = 0 AND s."votes" > -2
) SELECT "uuid", "videoID", "cid", "startTime", "endTime", "category", "skips", "savedMs"
    FROM ranked WHERE "skipRank" <= 10 OR "timeRank" <= 10
