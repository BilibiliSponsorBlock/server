WITH daily AS MATERIALIZED (
    SELECT d.*,s."UUID" IS NOT NULL AND s."userID"=d.contributor_public_id AND s.service=d.service
        AND s."actionType"='skip' AND s.hidden=0 AND s."shadowHidden"=0 AND s.votes > -2 AND s."timeSubmitted"<=$1 AS visible,
        NOT EXISTS(SELECT 1 FROM public."archivedSponsorTimes" a WHERE a."UUID"=d.segment_uuid AND a."shadowHidden"=1)
        AND coalesce(s."shadowHidden",0)<>1 AS attributed, d.updated_at BETWEEN $2 AND $3 AS covered
    FROM stats_days k JOIN private.segment_daily_stats d ON k.owner_id=d.contributor_public_id AND k.usage_day=d.stat_date
    LEFT JOIN public."sponsorTimes" s ON s."UUID"=d.segment_uuid WHERE d.service='YouTube' AND d.action_type='skip'
), categories AS (
    INSERT INTO private.contributor_daily_category_stats
    SELECT contributor_public_id,stat_date,category,sum(skip_count),sum(saved_ms) FROM daily WHERE attributed
    GROUP BY contributor_public_id,stat_date,category
) INSERT INTO private.contributor_daily_stats
    SELECT k.owner_id,k.usage_day,0,0,coalesce(sum(skip_count) FILTER(WHERE attributed),0),
        coalesce(sum(saved_ms) FILTER(WHERE attributed),0),
        sum(CASE WHEN visible THEN skip_count ELSE 0 END) FILTER(WHERE covered),
        sum(CASE WHEN visible THEN saved_ms ELSE 0 END) FILTER(WHERE covered)
    FROM stats_days k LEFT JOIN daily d ON k.owner_id=d.contributor_public_id AND k.usage_day=d.stat_date
    GROUP BY 1,2 ON CONFLICT(user_id,stat_date) DO UPDATE SET skips=excluded.skips,saved_ms=excluded.saved_ms,
        public_skips=excluded.public_skips,public_saved_ms=excluded.public_saved_ms
