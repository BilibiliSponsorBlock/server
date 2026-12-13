SELECT CAST(d."stat_date" AS TEXT) AS "date",
COALESCE(SUM(CASE WHEN s."UUID" IS NOT NULL THEN d."skip_count" ELSE 0 END), 0) AS "skips",
COALESCE(SUM(CASE WHEN s."UUID" IS NOT NULL THEN d."saved_ms" ELSE 0 END), 0) AS "savedMs"
FROM private."segment_daily_stats" d LEFT JOIN public."sponsorTimes" s
    ON s."UUID" = d."segment_uuid" AND s."userID" = d."contributor_public_id"
    AND s."service" = d."service" AND s."actionType" = 'skip'
    AND s."hidden" = 0 AND s."shadowHidden" = 0 AND s."votes" > -2 AND s."timeSubmitted" <= $1
WHERE d."service" = 'YouTube' AND d."action_type" = 'skip'
    AND d."stat_date" >= $2 AND d."stat_date" >= $3 AND d."stat_date" <= $4
    AND d."updated_at" >= $5 AND d."updated_at" <= $6
GROUP BY d."stat_date"
