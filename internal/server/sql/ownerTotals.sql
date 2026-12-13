INSERT INTO private.contributor_totals
SELECT s."userID",category,count(*),sum(CASE WHEN "actionType"='skip' THEN greatest(0,views) ELSE 0 END),
sum(CASE WHEN "actionType"='skip' THEN greatest(0,views)::numeric * round((least($1,greatest(0,"endTime"-"startTime"))*1000)::numeric) ELSE 0 END)
FROM public."sponsorTimes" s WHERE s.service='YouTube' AND s.hidden=0 AND s."shadowHidden"=0 AND s.votes > -2 AND s."timeSubmitted"<=$2 AND s."userID"=ANY($3::text[]) GROUP BY 1,2
