SELECT CAST("stat_date" AS TEXT) AS "date", "category",
SUM("skip_count") AS "skips", SUM("saved_ms") AS "savedMs"
FROM private.segment_daily_stats d WHERE "contributor_public_id" = $1 AND "service" = 'YouTube'
AND "action_type" = 'skip' AND "stat_date" >= $2 AND "stat_date" <= $3
    AND NOT EXISTS (SELECT FROM public."sponsorTimes" s WHERE s."UUID"=d.segment_uuid AND s."shadowHidden"=1 AND s."userID"=$4)
    AND NOT EXISTS (SELECT FROM public."archivedSponsorTimes" s WHERE s."UUID"=d.segment_uuid AND s."shadowHidden"=1 AND s."userID"=$5)
GROUP BY "stat_date", "category" ORDER BY "stat_date", "category"
