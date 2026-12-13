INSERT INTO private.dashboard_video_refs SELECT DISTINCT s."videoID" FROM public."sponsorTimes" s
WHERE s.service='YouTube' AND s.hidden=0 AND s."shadowHidden"=0 AND s.votes > -2 AND s."timeSubmitted"<=$1 AND s."videoID"=ANY($2::text[])
