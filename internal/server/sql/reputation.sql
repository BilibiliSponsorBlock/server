SELECT a."userID", COUNT(*) AS "totalSubmissions",
    COUNT(*) FILTER (WHERE "votes" < 0 AND "views" > 5) AS "downvotedSubmissions",
    COUNT(*) FILTER (WHERE "votes" < 0 AND "views" > 5 AND NOT EXISTS
        (SELECT 1 FROM "sponsorTimes" as b
            WHERE b."userID" = a."userID"
                AND b."votes" > 0 AND b."category" = "a"."category" AND b."videoID" = "a"."videoID")) AS "nonSelfDownvotedSubmissions",
    SUM(CASE WHEN "timeSubmitted" > 1596240000000 THEN "votes" ELSE 0 END) AS "votedSum",
    SUM(locked) AS "lockedSum",
    COUNT(*) FILTER (WHERE "timeSubmitted" < $1 AND "timeSubmitted" > 1596240000000 AND "votes" > 0) AS "semiOldUpvotedSubmissions",
    COUNT(*) FILTER (WHERE "timeSubmitted" < $2 AND "timeSubmitted" > 1596240000000 AND "votes" > 0) AS "oldUpvotedSubmissions",
    COUNT(*) FILTER (WHERE "votes" > 0
        AND EXISTS (
            SELECT 1 FROM "lockCategories" as l
            WHERE l."videoID" = "a"."videoID" AND l."service" = "a"."service" AND l."category" = "a"."category")
        AND ("locked" > 0 OR NOT EXISTS (
            SELECT 1 FROM "sponsorTimes" as c
            WHERE (c."votes" > "a"."votes" OR  c."locked" > "a"."locked") AND
                c."videoID" = "a"."videoID" AND
                c."category" = "a"."category") )) AS "mostUpvotedInLockedVideoSum"
FROM "sponsorTimes" as "a" WHERE "userID" = ANY($3::text[]) AND "actionType" != 'full' GROUP BY a."userID"
