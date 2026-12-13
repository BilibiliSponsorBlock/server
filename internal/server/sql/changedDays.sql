-- A structural edit can cause an author's entire history to be rebuilt.
-- Compare only the inputs used by dashboardDays, preserving NULL vs zero.
SELECT DISTINCT coalesce(a.stat_date,b.stat_date)::text AS day
FROM stats_previous_days a
FULL JOIN (SELECT * FROM private.contributor_daily_stats WHERE user_id=ANY($1::text[])) b
    ON a.user_id=b.user_id AND a.stat_date=b.stat_date
WHERE a.user_id IS NULL OR b.user_id IS NULL
    OR (a.submissions,a.public_skips,a.public_saved_ms,a.skips,a.saved_ms)
       IS DISTINCT FROM (b.submissions,b.public_skips,b.public_saved_ms,b.skips,b.saved_ms)
