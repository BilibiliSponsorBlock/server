WITH increments AS (
SELECT t.owner_id,s.category,sum(t.amount) AS n,
    sum(t.amount*round((least($1,greatest(0,s."endTime"-s."startTime"))*1000)::numeric)) AS ms
FROM stats_work t JOIN public."sponsorTimes" s ON s."UUID"=t.view_uuid
WHERE s.service='YouTube' AND s."actionType"='skip' AND s.hidden=0 AND s."shadowHidden"=0
    AND s.votes > -2 AND s."timeSubmitted"<=$2 GROUP BY 1,2)
UPDATE private.contributor_totals a SET skips=a.skips+i.n,saved_ms=a.saved_ms+i.ms FROM increments i
WHERE a.user_id=i.owner_id AND a.category=i.category
