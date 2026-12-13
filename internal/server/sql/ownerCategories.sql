INSERT INTO private.contributor_daily_category_stats
SELECT contributor_public_id,stat_date,category,sum(skip_count),sum(saved_ms) FROM private.segment_daily_stats d
WHERE contributor_public_id=ANY($1::text[]) AND service='YouTube' AND action_type='skip'
    AND NOT EXISTS (SELECT 1 FROM public."sponsorTimes" s WHERE s."UUID"=d.segment_uuid AND s."shadowHidden"=1)
    AND NOT EXISTS (SELECT 1 FROM public."archivedSponsorTimes" a WHERE a."UUID"=d.segment_uuid AND a."shadowHidden"=1)
GROUP BY 1,2,3
