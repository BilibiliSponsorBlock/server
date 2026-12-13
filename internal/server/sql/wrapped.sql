SELECT s."category", COUNT(*) AS "segments", COUNT(DISTINCT s."videoID") AS "videos",
        COALESCE(SUM(CASE WHEN s."actionType" = 'skip' THEN GREATEST(0, s."views") ELSE 0 END), 0) AS "skips",
        COALESCE(SUM(CASE WHEN s."actionType" = 'skip' THEN GREATEST(0, s."views")::numeric *
            ROUND((LEAST($1, GREATEST(0, s."endTime" - s."startTime")) * 1000)::numeric) ELSE 0 END), 0) AS "savedMs"
        FROM "sponsorTimes" s WHERE s."userID" = $2 AND s."service" = 'YouTube'
AND s."hidden" = 0 AND s."votes" > -2 AND s."timeSubmitted" >= $3 AND s."timeSubmitted" < $4 GROUP BY GROUPING SETS ((), (s."category"))
