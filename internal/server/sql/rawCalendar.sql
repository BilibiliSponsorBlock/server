SELECT to_char(to_timestamp("timeSubmitted" / 1000.0) AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS "date", COUNT(*) AS "count"
FROM public."sponsorTimes" WHERE "userID" = $1 AND "votes">-2 AND "shadowHidden"!=$2
AND "timeSubmitted" >= $3 AND "timeSubmitted" < $4
GROUP BY 1 ORDER BY 1
