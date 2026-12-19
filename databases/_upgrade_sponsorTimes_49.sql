-- Preserve primary keys and remove only their redundant secondary indexes.
ALTER TABLE public."archivedSponsorTimes" DROP CONSTRAINT IF EXISTS "archivedSponsorTimes_UUID_key";
ALTER TABLE public."sponsorTimes" DROP CONSTRAINT IF EXISTS "sqlb_temp_table_19_UUID_key";
ALTER TABLE public.config DROP CONSTRAINT IF EXISTS config_key_key;
ALTER TABLE public."userNames" DROP CONSTRAINT IF EXISTS "userNames_userID_key";
DROP INDEX IF EXISTS public."sponsorTimes_UUID";
DROP INDEX IF EXISTS public."userNames_userID";
DROP INDEX IF EXISTS public."vipUsers_index";
DROP INDEX IF EXISTS public."shadowBannedUsers_index";
DROP INDEX IF EXISTS public."userFeatures_userID";
UPDATE public.config SET value='49' WHERE key='version';
