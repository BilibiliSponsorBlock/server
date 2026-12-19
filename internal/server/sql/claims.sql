SELECT count(*) AS n,
array_agg(DISTINCT usage_day::text) FILTER(WHERE usage_day IS NOT NULL) AS days,
array_agg(DISTINCT owner_id) FILTER(WHERE usage_day IS NULL AND view_uuid IS NULL) AS owners,
array_agg(DISTINCT video_id) FILTER(WHERE video_id IS NOT NULL) AS videos,
array_agg(DISTINCT owner_id) FILTER(WHERE usage_day IS NULL) AS ranked FROM stats_work
