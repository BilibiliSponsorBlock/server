SELECT CAST("stat_date" AS TEXT) AS "date", "category",
SUM("skip_count") AS "skips", SUM("saved_ms") AS "savedMs"
FROM private."segment_daily_stats" WHERE "contributor_public_id" = $1 AND "service" = 'YouTube'
AND "action_type" = 'skip' AND "stat_date" >= $2 AND "stat_date" <= $3 AND "segment_uuid" NOT IN (SELECT "UUID" FROM public."sponsorTimes" WHERE "shadowHidden"=1 AND "userID"=$4 UNION ALL SELECT "UUID" FROM public."archivedSponsorTimes" WHERE "shadowHidden"=1 AND "userID"=$5)
GROUP BY "stat_date", "category" ORDER BY "stat_date", "category"
