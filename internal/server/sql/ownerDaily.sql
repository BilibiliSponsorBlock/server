INSERT INTO private.contributor_daily_stats
WITH submissions AS (SELECT s."userID" AS user_id,CAST(to_timestamp(s."timeSubmitted" / 1000.0) AT TIME ZONE 'Asia/Shanghai' AS date) AS stat_date,
    count(*) FILTER(WHERE s.service='YouTube' AND s.hidden=0 AND s."shadowHidden"=0 AND s.votes > -2) AS submitted,count(*) FILTER(WHERE s.votes > -2 AND s."shadowHidden" <> CASE WHEN b."userID" IS NULL THEN 1 ELSE 2 END) AS personal
    FROM public."sponsorTimes" s LEFT JOIN public."shadowBannedUsers" b USING("userID")
    WHERE s."userID"=ANY($1::text[]) AND s."timeSubmitted"<=$2 GROUP BY 1,2),
impact AS (SELECT user_id,stat_date,sum(skips) AS skips,sum(saved_ms) AS ms FROM private.contributor_daily_category_stats
    WHERE user_id=ANY($3::text[]) GROUP BY 1,2),
visible AS (SELECT d.contributor_public_id AS user_id,d.stat_date,
    sum(CASE WHEN s."UUID" IS NULL THEN 0 ELSE d.skip_count END) AS pub,
    sum(CASE WHEN s."UUID" IS NULL THEN 0 ELSE d.saved_ms END) AS pub_ms
    FROM private.segment_daily_stats d LEFT JOIN public."sponsorTimes" s ON s."UUID"=d.segment_uuid
        AND s."userID"=d.contributor_public_id AND s.service='YouTube' AND s.hidden=0 AND s."shadowHidden"=0 AND s.votes > -2 AND s."actionType"='skip' AND s."timeSubmitted"<=$4
    WHERE d.contributor_public_id=ANY($5::text[]) AND d.service='YouTube' AND d.action_type='skip'
        AND d.updated_at BETWEEN $6 AND $7 GROUP BY 1,2)
SELECT user_id,stat_date,coalesce(submitted,0),coalesce(personal,0),coalesce(skips,0),coalesce(ms,0),pub,pub_ms
    FROM submissions FULL JOIN impact USING(user_id,stat_date) FULL JOIN visible USING(user_id,stat_date)
