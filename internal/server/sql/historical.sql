WITH base AS (
    SELECT "UUID" AS "uuid", "videoID", "cid", "startTime", "endTime", "category", "views" AS "skips", "views"*(CASE WHEN "endTime" < "startTime" THEN 0 WHEN "endTime"-"startTime">$1 THEN $2 ELSE "endTime"-"startTime" END)*1000 AS "savedMs"
    FROM public."sponsorTimes" WHERE "userID"=$3 AND "service"='YouTube' AND "actionType"='skip' AND "views">0
    AND "hidden"=0 AND "shadowHidden"=0 AND "votes">-2 AND "timeSubmitted"<=$4
), ranked AS (SELECT *, ROW_NUMBER() OVER(ORDER BY "skips" DESC,"savedMs" DESC,"uuid") AS "skipRank",
    ROW_NUMBER() OVER(ORDER BY "savedMs" DESC,"skips" DESC,"uuid") AS "timeRank" FROM base)
    SELECT "uuid","videoID","cid","startTime","endTime","category","skips","savedMs" FROM ranked WHERE "skipRank"<=10 OR "timeRank"<=10
