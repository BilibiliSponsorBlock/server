SELECT stat_date::text AS date,skips,saved_ms AS "savedMs"
FROM private.contributor_daily_stats WHERE user_id=$1 AND stat_date BETWEEN $2 AND $3 ORDER BY stat_date
