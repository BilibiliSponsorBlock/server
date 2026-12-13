SELECT COALESCE(SUM("skip_count"),0) AS "skips",
COALESCE(SUM("saved_ms"),0) AS "savedMs", COUNT(DISTINCT CASE WHEN "contributor_public_id" ~ '^[a-f0-9]{64}$' THEN "contributor_public_id" END) AS "contributors"
FROM private."segment_daily_stats" WHERE "stat_date" = $1 AND "service" = 'YouTube'
AND "action_type" = 'skip' AND "skip_count" > 0 AND "segment_uuid" NOT IN (SELECT "UUID" FROM public."sponsorTimes" WHERE "shadowHidden"=1 UNION ALL SELECT "UUID" FROM public."archivedSponsorTimes" WHERE "shadowHidden"=1)
