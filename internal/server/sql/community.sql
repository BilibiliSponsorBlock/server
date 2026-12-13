SELECT community_skips AS skips,community_saved_ms AS "savedMs",contributors
FROM private.dashboard_daily_stats WHERE stat_date=$1
