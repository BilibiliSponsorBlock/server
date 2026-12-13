SELECT COUNT(*) AS "submissions",
COALESCE(SUM(CASE WHEN "actionType"='skip' AND "shadowHidden"!=1 THEN 1 ELSE 0 END),0) AS "skipSegments",
COALESCE(SUM(CASE WHEN "actionType"='skip' AND "shadowHidden"!=1 AND "views">0 THEN 1 ELSE 0 END),0) AS "usedSegments",
COALESCE(SUM(CASE WHEN "shadowHidden"!=1 THEN "views" ELSE 0 END),0) AS "skips",
COALESCE(SUM(CASE WHEN "shadowHidden"!=1 THEN "views"*(CASE WHEN "endTime" < "startTime" THEN 0 WHEN "endTime"-"startTime">$1 THEN $2 ELSE "endTime"-"startTime" END)*1000 ELSE 0 END),0) AS "savedMs",
COALESCE(SUM(CASE WHEN "votes">0 AND "hidden"=0 THEN 1 ELSE 0 END),0) AS "positiveSegments"
FROM public."sponsorTimes" WHERE "userID"=$3 AND "votes">-2 AND "shadowHidden"!=$4
