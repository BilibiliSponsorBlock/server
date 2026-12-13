DELETE FROM private.contributor_daily_category_stats t USING stats_days k
WHERE t.user_id=k.owner_id AND t.stat_date=k.usage_day
