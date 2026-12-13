WITH incoming AS (
            SELECT uuid, sum(delta) AS amount FROM jsonb_to_recordset($1::jsonb) d(uuid text, delta bigint, id bigint)
            LEFT JOIN private.mirror_view_fence f USING(uuid) WHERE d.id > COALESCE(f.through_id,0) GROUP BY uuid
        ), updated AS (
            UPDATE public."sponsorTimes" s SET views=s.views+i.amount FROM incoming i WHERE s."UUID"=i.uuid RETURNING s."userID",s.views,i.amount
        ) SELECT (SELECT count(*) FROM incoming)=(SELECT count(*) FROM updated) AS ok,
            ARRAY(SELECT DISTINCT "userID" FROM updated WHERE (views>5)<>(views-amount>5)) AS changed
