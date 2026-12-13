SELECT stat_date::text AS date,category,skips,saved_ms AS "savedMs"
FROM private.contributor_daily_category_stats WHERE user_id=$1 AND stat_date BETWEEN $2 AND $3 ORDER BY stat_date,category
