SELECT "UUID" AS "uuid", "videoID", "cid", "startTime", "endTime", "category", "actionType", CASE WHEN "shadowHidden"=1 THEN 0 ELSE "views" END AS "views", "votes", "hidden", "timeSubmitted"
FROM public."sponsorTimes" WHERE "userID"=$1 AND "service"='YouTube' AND "timeSubmitted"<=$2
ORDER BY "timeSubmitted" DESC, "UUID" ASC LIMIT 10
