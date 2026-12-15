-- The migration runner wraps both schemas in one transaction.
ALTER TABLE public."videoInfo" RENAME COLUMN "partTitile" TO "partTitle";

-- Published rows may still contain the previous field name. Start a new
-- replication epoch at setup and require a matching snapshot on replicas.
UPDATE private.mirror_state SET value = 'null'::jsonb WHERE key IN ('snapshot', 'replica');
INSERT INTO private.mirror_state (key, value) VALUES ('captureDisabled', 'true')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;

UPDATE public.config SET value = '48' WHERE key = 'version';
