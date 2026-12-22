WITH impact AS (
    SELECT stat_date, sum(skip_count) AS skips, sum(saved_ms) AS saved_ms
    FROM private.segment_daily_stats d
    WHERE contributor_public_id=$1 AND service='YouTube' AND action_type='skip'
        AND stat_date BETWEEN $2 AND $3
    AND NOT EXISTS (SELECT FROM public."sponsorTimes" s WHERE s."UUID"=d.segment_uuid AND s."shadowHidden"=1 AND s."userID"=$1)
    AND NOT EXISTS (SELECT FROM public."archivedSponsorTimes" s WHERE s."UUID"=d.segment_uuid AND s."shadowHidden"=1 AND s."userID"=$1)
    GROUP BY stat_date
)
-- A missing contributor means zero only on days with recorded usage.
SELECT ($2::date + n)::text AS date, coalesce(i.skips, 0) AS skips, coalesce(i.saved_ms, 0) AS "savedMs"
FROM generate_series(0, $3::date - $2::date) AS days(n)
LEFT JOIN impact i ON i.stat_date=$2::date + n
WHERE EXISTS (
    SELECT 1 FROM private.segment_daily_stats d
    WHERE d.stat_date=$2::date + n AND d.service='YouTube' AND d.action_type='skip'
)
