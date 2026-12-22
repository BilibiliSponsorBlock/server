-- Owner history replaces the user index. The other prefixes are primary keys.
DROP INDEX IF EXISTS public."sponsorTime_userID";
DROP INDEX IF EXISTS public."videoInfo_videoID";
DROP INDEX IF EXISTS public."warnings_index";
UPDATE public.config SET value='50' WHERE key='version';
