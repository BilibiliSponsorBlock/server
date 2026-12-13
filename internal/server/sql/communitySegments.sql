WITH totals AS (
    SELECT "segment_uuid", "contributor_public_id", SUM("skip_count") AS "skips", SUM("saved_ms") AS "savedMs"
    FROM private."segment_daily_stats" WHERE "stat_date"=$1 AND "service"='YouTube' AND "action_type"='skip'
    GROUP BY "segment_uuid", "contributor_public_id" HAVING SUM("skip_count") > 0
), ranked AS (
    SELECT s."UUID" AS "uuid", s."videoID", s."cid", s."startTime", s."endTime", s."category", t."skips", t."savedMs"
    FROM totals t JOIN public."sponsorTimes" s ON s."UUID"=t."segment_uuid" AND s."userID"=t."contributor_public_id"
    WHERE s."service"='YouTube' AND s."actionType"='skip' AND s."hidden"=0 AND s."shadowHidden"=0 AND s."votes">-2
    ORDER BY t."skips" DESC, t."savedMs" DESC, s."UUID" ASC LIMIT 10
) SELECT r.*, v."part", v."title" FROM ranked r LEFT JOIN public."videoInfo" v ON v."videoID"=r."videoID" AND v."cid"=r."cid"
    ORDER BY r."skips" DESC, r."savedMs" DESC, r."uuid" ASC
