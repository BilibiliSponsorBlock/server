-- Keep small rankings in a single Redis sorted set. For large populations,
-- only transfer and resolve names for the requested page. The left join
-- preserves the total even when the requested page is beyond the end.
WITH counts AS (
    SELECT count(*) AS total FROM private.rank_totals WHERE category=$1
)
SELECT c.total,t.user_id AS "publicUserID",coalesce(nullif(trim(n."userName"),''),t.user_id) AS "userName",
    t.submissions,t.skips,t.saved_ms AS "savedMs"
FROM counts c LEFT JOIN LATERAL (
    SELECT * FROM private.rank_totals WHERE category=$1
    ORDER BY %s DESC, user_id COLLATE "C"
    LIMIT CASE WHEN c.total <= $4::integer THEN $4::integer ELSE $2::integer END
    OFFSET CASE WHEN c.total <= $4 THEN 0 ELSE $3::integer END
) t ON true
LEFT JOIN public."userNames" n ON n."userID"=t.user_id
ORDER BY t.%s DESC,t.user_id COLLATE "C"
