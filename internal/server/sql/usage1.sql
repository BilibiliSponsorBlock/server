WITH increments AS (
SELECT t.owner_id,sum(t.amount) AS n,count(*) FILTER(WHERE t.first_use AND s."actionType"='skip') AS used,
    sum(t.amount*least($1,greatest(0,s."endTime"-s."startTime"))*1000) AS ms
FROM stats_work t JOIN public."sponsorTimes" s ON s."UUID"=t.view_uuid
WHERE s.votes > -2 AND s."shadowHidden"<>1 GROUP BY 1)
UPDATE private.contributor_lifetime a SET metrics=a.metrics || jsonb_build_object(
    'skips',(metrics->>'skips')::numeric+i.n,'savedMs',(metrics->>'savedMs')::numeric+i.ms,
    'usedSegments',(metrics->>'usedSegments')::bigint+i.used) FROM increments i WHERE a.user_id=i.owner_id
