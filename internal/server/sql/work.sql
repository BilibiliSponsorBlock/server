CREATE TEMP TABLE stats_work(owner_id text,video_id text,usage_day date,
view_uuid text,amount bigint,first_use boolean) ON COMMIT DROP
