CREATE TEMP TABLE stats_days ON COMMIT DROP AS
SELECT DISTINCT owner_id,usage_day FROM stats_work WHERE usage_day IS NOT NULL
