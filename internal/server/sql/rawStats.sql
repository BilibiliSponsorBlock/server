WITH eligible AS (
    SELECT "userID", "category", "videoID",
        CASE WHEN "timeSubmitted" >= $1 THEN
            to_char(to_timestamp("timeSubmitted" / 1000.0) AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD')
        END AS "date",
        CASE WHEN "actionType" = 'skip' THEN GREATEST(0, "views") ELSE 0 END AS "skips",
        CASE WHEN "actionType" = 'skip' THEN GREATEST(0, "views")::numeric *
            ROUND((LEAST($2, GREATEST(0, "endTime" - "startTime")) * 1000)::numeric)
            ELSE 0 END AS "savedMs"
    FROM public."sponsorTimes"
    WHERE "service" = 'YouTube' AND "hidden" = 0 AND "shadowHidden" = 0
        AND "votes" > -2 AND "timeSubmitted" <= $3
), by_user_category AS (
    SELECT "userID", "category", COUNT(*) AS "segments",
        SUM("skips") AS "skips", SUM("savedMs") AS "savedMs"
    FROM eligible GROUP BY "userID", "category"
), aggregates AS (
    SELECT 7 AS "kind", NULL::text AS "userID", NULL::text AS "category", NULL::text AS "date",
        COALESCE(SUM("segments"), 0) AS "segments",
        (SELECT COUNT(DISTINCT "videoID") FROM eligible) AS "videos",
        COALESCE(SUM("skips"), 0) AS "skips", COALESCE(SUM("savedMs"), 0) AS "savedMs"
    FROM by_user_category
    UNION ALL
    SELECT 3, "userID", NULL, NULL, SUM("segments"), 0, SUM("skips"), SUM("savedMs")
    FROM by_user_category WHERE "userID" ~ '^[a-f0-9]{64}$' GROUP BY "userID"
    UNION ALL
    SELECT 1, "userID", "category", NULL, "segments", 0, "skips", "savedMs"
    FROM by_user_category WHERE "userID" ~ '^[a-f0-9]{64}$'
    UNION ALL
    SELECT 5, NULL, "category", NULL, SUM("segments"), 0, 0, 0
    FROM by_user_category GROUP BY "category"
    UNION ALL
    SELECT 6, NULL, NULL, "date", COUNT(*), 0, 0, 0
    FROM eligible WHERE "date" IS NOT NULL GROUP BY "date"
) SELECT a.*, n."userName" FROM aggregates a LEFT JOIN public."userNames" n
    ON a."kind" IN (1, 3) AND n."userID" = a."userID"
