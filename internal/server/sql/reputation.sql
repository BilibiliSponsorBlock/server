SELECT a."userID", COUNT(*) AS "totalSubmissions",
    SUM(CASE WHEN "votes" < 0 AND "views" > 5 THEN 1 ELSE 0 END) AS "downvotedSubmissions",
    SUM(CASE WHEN "votes" < 0 AND "views" > 5 AND NOT EXISTS
        (SELECT 1 FROM "sponsorTimes" as b
            WHERE b."userID" = a."userID"
                AND b."votes" > 0 AND b."category" = "a"."category" AND b."videoID" = "a"."videoID" LIMIT 1)
        THEN 1 ELSE 0 END) AS "nonSelfDownvotedSubmissions",
    SUM(CASE WHEN "timeSubmitted" > 1596240000000 THEN "votes" ELSE 0 END) AS "votedSum",
    SUM(locked) AS "lockedSum",
    SUM(CASE WHEN "timeSubmitted" < $1 AND "timeSubmitted" > 1596240000000 AND "votes" > 0 THEN 1 ELSE 0 END) AS "semiOldUpvotedSubmissions",
    SUM(CASE WHEN "timeSubmitted" < $2 AND "timeSubmitted" > 1596240000000 AND "votes" > 0 THEN 1 ELSE 0 END) AS "oldUpvotedSubmissions",
    SUM(CASE WHEN "votes" > 0
        AND EXISTS (
            SELECT * FROM "lockCategories" as l
            WHERE l."videoID" = "a"."videoID" AND l."service" = "a"."service" AND l."category" = "a"."category" LIMIT 1)
        AND ("locked" > 0 OR NOT EXISTS (
            SELECT * FROM "sponsorTimes" as c
            WHERE (c."votes" > "a"."votes" OR  c."locked" > "a"."locked") AND
                c."videoID" = "a"."videoID" AND
                c."category" = "a"."category" LIMIT 1) )
        THEN 1 ELSE 0 END) AS "mostUpvotedInLockedVideoSum"
FROM "sponsorTimes" as "a" WHERE "userID" = ANY($3::text[]) AND "actionType" != 'full' GROUP BY a."userID"
