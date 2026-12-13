SELECT d."contributor_public_id" AS "publicUserID",
SUM(d."skip_count") AS "skips", SUM(d."saved_ms") AS "savedMs"
FROM private."segment_daily_stats" d JOIN public."sponsorTimes" s ON s."UUID" = d."segment_uuid"
AND s."userID" = d."contributor_public_id" AND s."service" = d."service"
WHERE d."stat_date" = $1 AND d."service" = 'YouTube' AND d."action_type" = 'skip'
AND d."contributor_public_id" ~ '^[a-f0-9]{64}$'
AND d."skip_count" > 0 AND s."actionType" = 'skip' AND s."hidden" = 0
AND s."shadowHidden" = 0 AND s."votes" > -2
GROUP BY d."contributor_public_id"
ORDER BY "savedMs" DESC, "skips" DESC, "publicUserID" ASC LIMIT 5
