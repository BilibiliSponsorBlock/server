SELECT COUNT(*) AS "count" FROM public."sponsorTimes"
WHERE "userID" = $1 AND "votes">-2 AND "shadowHidden"!=$2 AND "timeSubmitted" >= $3 AND "timeSubmitted" <= $4
