SELECT s."videoID", MAX((SELECT v."title" FROM "videoInfo" v WHERE v."videoID" = s."videoID" AND v."title" <> ''
    ORDER BY v."part" LIMIT 1)) AS "title",
        SUM(CASE WHEN s."actionType" = 'skip' THEN GREATEST(0, s."views") ELSE 0 END) AS "skips"
    FROM "sponsorTimes" s WHERE s."userID" = $1 AND s."service" = 'YouTube'
AND s."hidden" = 0 AND s."votes" > -2 AND s."timeSubmitted" >= $2 AND s."timeSubmitted" < $3 GROUP BY s."videoID" HAVING SUM(CASE WHEN s."actionType" = 'skip' THEN GREATEST(0, s."views") ELSE 0 END) > 0
    ORDER BY "skips" DESC, s."videoID" LIMIT 3
