BEGIN TRANSACTION;

DROP TABLE IF EXISTS public."mirrors";
DELETE FROM public."config" WHERE "key" = 'mirrorHeartbeat';

UPDATE public."config" SET "value" = 47 WHERE "key" = 'version';
COMMIT;
