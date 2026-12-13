INSERT INTO private.dashboard_daily_stats
SELECT stat_date,sum(submissions),sum(public_skips),sum(public_saved_ms),sum(skips),sum(saved_ms),
count(*) FILTER(WHERE skips>0 AND length(user_id)=64 AND user_id COLLATE "C" !~ '[^a-f0-9]') FROM private.contributor_daily_stats
WHERE stat_date=ANY($1::date[]) GROUP BY stat_date
