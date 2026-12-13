INSERT INTO private.segment_daily_stats
(stat_date, service, segment_uuid, contributor_public_id, category, action_type, skip_count, saved_ms, updated_at)
SELECT * FROM unnest($1::date[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::bigint[], $8::bigint[], $9::bigint[])
ORDER BY 1,2,3,5,6
ON CONFLICT (stat_date, service, segment_uuid, category, action_type) DO UPDATE SET
    skip_count = segment_daily_stats.skip_count + excluded.skip_count,
    saved_ms = segment_daily_stats.saved_ms + excluded.saved_ms,
    updated_at = GREATEST(segment_daily_stats.updated_at, excluded.updated_at)
