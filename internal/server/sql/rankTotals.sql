-- Empty category holds the cross-category total. Full owner rebuilds already
-- removed old rows. View-only batches update just the counters that changed.
INSERT INTO private.rank_totals AS r (user_id,category,submissions,skips,saved_ms)
SELECT user_id,coalesce(category,''),sum(submissions),sum(skips),sum(saved_ms)
FROM private.contributor_totals
WHERE user_id=ANY($1::text[]) AND length(user_id)=64 AND user_id COLLATE "C" !~ '[^a-f0-9]'
GROUP BY GROUPING SETS ((user_id,category),(user_id))
ON CONFLICT (user_id,category) DO UPDATE SET
    submissions=excluded.submissions,skips=excluded.skips,saved_ms=excluded.saved_ms
WHERE (r.submissions,r.skips,r.saved_ms) IS DISTINCT FROM (excluded.submissions,excluded.skips,excluded.saved_ms)
