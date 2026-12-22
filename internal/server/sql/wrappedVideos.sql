WITH top AS (
    SELECT "videoID", sum(views) AS skips FROM "sponsorTimes"
    WHERE "userID"=$1 AND service='YouTube' AND hidden=0 AND votes > -2
        AND "timeSubmitted">=$2 AND "timeSubmitted"<$3 AND "actionType"='skip' AND views>0
    GROUP BY "videoID" ORDER BY skips DESC, "videoID" LIMIT 3
)
SELECT t."videoID", (SELECT title FROM "videoInfo" v WHERE v."videoID"=t."videoID" AND title<>''
    ORDER BY part LIMIT 1) AS title, skips
FROM top t ORDER BY skips DESC, t."videoID"
