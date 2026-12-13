-- Keep small rankings in a single Redis sorted set. For large populations,
-- only transfer and resolve names for the requested page. The left join
-- preserves the total even when the requested page is beyond the end.
WITH totals AS MATERIALIZED (
    SELECT user_id, sum(submissions) AS submissions, sum(skips) AS skips, sum(saved_ms) AS saved_ms
    FROM private.contributor_totals
    WHERE ($1='' OR category=$1) AND length(user_id)=64 AND user_id COLLATE "C" !~ '[^a-f0-9]'
    GROUP BY user_id
), counts AS (
    SELECT count(*) AS total FROM totals
)
SELECT c.total,t.user_id AS "publicUserID",coalesce(nullif(trim(n."userName"),''),t.user_id) AS "userName",
    t.submissions,t.skips,t.saved_ms AS "savedMs"
FROM counts c LEFT JOIN LATERAL (
    SELECT * FROM totals
    ORDER BY %s DESC, user_id COLLATE "C"
    LIMIT CASE WHEN c.total <= $4::integer THEN $4::integer ELSE $2::integer END
    OFFSET CASE WHEN c.total <= $4 THEN 0 ELSE $3::integer END
) t ON true
LEFT JOIN public."userNames" n ON n."userID"=t.user_id
ORDER BY t.%s DESC,t.user_id COLLATE "C"
