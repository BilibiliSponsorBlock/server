SELECT "userID" AS "publicUserID", COUNT(*) AS "submissions",
COUNT(DISTINCT "videoID") AS "videos" FROM public."sponsorTimes"
WHERE "service"='YouTube' AND "timeSubmitted">=$1 AND "timeSubmitted"<=$2
AND "hidden"=0 AND "shadowHidden"=0 AND "votes">-2
AND "userID" ~ '^[a-f0-9]{64}$'
GROUP BY "userID" ORDER BY "submissions" DESC, "videos" DESC, "publicUserID" ASC LIMIT 5
