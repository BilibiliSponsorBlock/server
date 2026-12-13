SELECT 7 AS kind,NULL::text AS category,NULL::text AS date,coalesce(sum(submissions),0) AS segments,
    (SELECT count(*) FROM private.dashboard_video_refs) AS videos,
    coalesce(sum(skips),0) AS skips,coalesce(sum(saved_ms),0) AS "savedMs",
    (SELECT count(*) FROM (SELECT DISTINCT user_id FROM private.contributor_totals) AS owners
        WHERE length(user_id)=64 AND user_id COLLATE "C" !~ '[^a-f0-9]') AS contributors
FROM private.dashboard_category_stats
UNION ALL SELECT 5,category,NULL,submissions,0,0,0,NULL FROM private.dashboard_category_stats
UNION ALL SELECT 6,NULL,stat_date::text,submissions,0,0,0,NULL FROM private.dashboard_daily_stats
    WHERE stat_date BETWEEN $1 AND $2
