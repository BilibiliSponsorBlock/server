WITH amounts AS (
    SELECT * FROM unnest($1::text[], $2::bigint[]) AS a(uuid, amount)
), locked AS MATERIALIZED (
    SELECT s."UUID", a.amount FROM public."sponsorTimes" s JOIN amounts a ON s."UUID"=a.uuid
    WHERE s."shadowHidden" != 1 ORDER BY s."UUID" FOR UPDATE OF s
)
UPDATE public."sponsorTimes" s SET views = s.views + l.amount FROM locked l WHERE s."UUID"=l."UUID"
RETURNING s."UUID", s."userID", s.service, s.category, s."actionType", s."startTime", s."endTime",
    (s.views > 5 AND s.views - l.amount <= 5) AS crossed
