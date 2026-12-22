SELECT COALESCE(SUM("skip_count"),0) AS "skips",
COALESCE(SUM("saved_ms"),0) AS "savedMs", COUNT(DISTINCT CASE WHEN "contributor_public_id" ~ '^[a-f0-9]{64}$' THEN "contributor_public_id" END) AS "contributors"
FROM private.segment_daily_stats d WHERE "stat_date" = $1 AND "service" = 'YouTube'
AND "action_type" = 'skip' AND "skip_count" > 0
    AND NOT EXISTS (SELECT FROM public."sponsorTimes" s WHERE s."UUID"=d.segment_uuid AND s."shadowHidden"=1)
    AND NOT EXISTS (SELECT FROM public."archivedSponsorTimes" s WHERE s."UUID"=d.segment_uuid AND s."shadowHidden"=1)
