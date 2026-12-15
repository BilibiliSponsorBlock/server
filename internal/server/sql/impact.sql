SELECT d.stat_date::text AS date, coalesce(c.skips, 0) AS skips, coalesce(c.saved_ms, 0) AS "savedMs"
FROM private.dashboard_daily_stats d
LEFT JOIN private.contributor_daily_stats c ON c.user_id=$1 AND c.stat_date=d.stat_date
WHERE d.stat_date BETWEEN $2 AND $3 AND d.skips IS NOT NULL
ORDER BY d.stat_date
