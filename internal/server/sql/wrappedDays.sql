SELECT to_char(to_timestamp(s."timeSubmitted" / 1000.0) AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS "date", COUNT(*) AS "segments" FROM "sponsorTimes" s WHERE s."userID" = $1 AND s."service" = 'YouTube'
AND s."hidden" = 0 AND s."votes" > -2 AND s."timeSubmitted" >= $2 AND s."timeSubmitted" < $3 GROUP BY 1
