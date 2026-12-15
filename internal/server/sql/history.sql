SELECT stat_date::text AS date,skips,saved_ms AS "savedMs"
FROM private.dashboard_daily_stats WHERE stat_date BETWEEN $1 AND $2 AND skips IS NOT NULL
