SELECT s."videoID", (SELECT v."title" FROM "videoInfo" v WHERE v."videoID" = s."videoID" AND v."title" <> ''
ORDER BY v."part" LIMIT 1) AS "title", s."timeSubmitted" - p."published" * 1000 AS "diff"
FROM "sponsorTimes" s JOIN LATERAL (SELECT MIN(v."published") AS "published" FROM "videoInfo" v
    WHERE v."videoID" = s."videoID" AND v."published" > 0) p ON p."published" IS NOT NULL
WHERE s."userID" = $1 AND s."service" = 'YouTube' AND s."hidden" = 0 AND s."votes" > -2
    AND s."timeSubmitted" >= $2 AND s."timeSubmitted" < $3 AND s."timeSubmitted" >= p."published" * 1000
ORDER BY "diff", s."videoID" LIMIT 1
