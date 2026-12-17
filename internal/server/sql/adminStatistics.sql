-- The service has no sign-up event. Count contributors by their first stored
-- submission, including hidden segments but excluding synthetic owners like PORT.
WITH owners AS (
    SELECT "userID" AS uid, min("timeSubmitted") AS first_ms, count(*) AS segments
    FROM public."sponsorTimes" WHERE service='YouTube' AND "timeSubmitted" <= $2::numeric
    GROUP BY "userID"
), firsts AS MATERIALIZED (
    SELECT first_ms, segments, length(uid)=64 AND uid COLLATE "C" !~ '[^a-f0-9]' AS valid
    FROM owners
), recent AS MATERIALIZED (
    SELECT floor("timeSubmitted"/3600000)::bigint*3600000 AS hour, "userID" AS uid
    FROM public."sponsorTimes"
    WHERE service='YouTube' AND "timeSubmitted" BETWEEN $1::numeric AND $2::numeric
), voters AS MATERIALIZED (
    SELECT hour_ms AS hour, user_id AS uid, votes FROM private.admin_vote_activity
    WHERE hour_ms BETWEEN $1::bigint AND $2::bigint
), activity AS MATERIALIZED (
    SELECT hour, uid FROM recent WHERE length(uid)=64 AND uid COLLATE "C" !~ '[^a-f0-9]'
    UNION SELECT hour, uid FROM voters
), series AS (
    SELECT hour, coalesce(s.n,0) AS "newSegments", coalesce(u.n,0) AS "newUsers",
           coalesce(a.n,0) AS "activeUsers", coalesce(v.n,0) AS "voteActions"
    FROM generate_series($1::bigint,$2::bigint,3600000::bigint) AS h(hour)
    LEFT JOIN (SELECT hour, count(*) AS n FROM recent GROUP BY hour) s USING(hour)
    LEFT JOIN (SELECT floor(first_ms/3600000)::bigint*3600000 AS hour, count(*) AS n
               FROM firsts WHERE valid AND first_ms >= $1::numeric GROUP BY 1) u USING(hour)
    LEFT JOIN (SELECT hour, count(*) AS n FROM activity GROUP BY hour) a USING(hour)
    LEFT JOIN (SELECT hour, sum(votes) AS n FROM voters GROUP BY hour) v USING(hour)
)
SELECT coalesce(sum(segments),0) AS "totalSegments", count(*) FILTER (WHERE valid) AS "totalUsers",
    (SELECT count(DISTINCT uid) FROM activity) AS "activeUsers",
    (SELECT count(*) FROM private.votes) +
    (SELECT count(*) FROM private."categoryVotes" WHERE "hashedIP" <> 'unknown') +
    (SELECT count(*) FROM private."portVideoVotes") AS "voteRecords",
    (SELECT json_agg(series ORDER BY hour) FROM series) AS hourly
FROM firsts
