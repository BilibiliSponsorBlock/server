SELECT stat_date::text AS date,personal_submissions AS count
FROM private.contributor_daily_stats WHERE user_id=$1 AND stat_date>=$2 AND stat_date<$3 AND personal_submissions>0 ORDER BY stat_date
