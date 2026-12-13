INSERT INTO private.contributor_lifetime SELECT s."userID",jsonb_build_object(
'submissions',count(*),'skipSegments',count(*) FILTER(WHERE "actionType"='skip' AND "shadowHidden"!=1),
'usedSegments',count(*) FILTER(WHERE "actionType"='skip' AND "shadowHidden"!=1 AND views>0),
'skips',sum(CASE WHEN "shadowHidden"!=1 THEN views ELSE 0 END),
'savedMs',sum(CASE WHEN "shadowHidden"!=1 THEN views*least($1,greatest(0,"endTime"-"startTime"))*1000 ELSE 0 END)::numeric,
'positiveSegments',count(*) FILTER(WHERE votes>0 AND hidden=0)) FROM public."sponsorTimes" s
LEFT JOIN public."shadowBannedUsers" b USING("userID") WHERE s."userID"=ANY($2::text[]) AND s.votes > -2 AND s."shadowHidden" <> CASE WHEN b."userID" IS NULL THEN 1 ELSE 2 END GROUP BY 1
