INSERT INTO private.dashboard_category_stats SELECT category,sum(submissions),sum(skips),sum(saved_ms)
FROM private.contributor_totals GROUP BY 1
