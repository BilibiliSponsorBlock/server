BEGIN;
-- v3 changes both the archive whitelist and the meaning of counter events.
DROP TRIGGER IF EXISTS mirror_capture ON private.segment_daily_stats;
DROP TRIGGER IF EXISTS mirror_capture_truncate ON private.segment_daily_stats;
UPDATE private.mirror_state SET value='null'::jsonb WHERE key IN ('snapshot','replica');
INSERT INTO private.mirror_state VALUES ('captureDisabled','true') ON CONFLICT(key) DO UPDATE SET value='true';
ALTER TABLE private.mirror_capture ADD COLUMN view_uuid text, ADD COLUMN view_delta bigint;
CREATE INDEX mirror_pending_views ON private.mirror_capture (view_uuid, id DESC) WHERE view_uuid IS NOT NULL;
CREATE TABLE private.mirror_view_fence (uuid text PRIMARY KEY, through_id bigint NOT NULL);

CREATE OR REPLACE FUNCTION private.mirror_capture_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    relation_name text := TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME;
    increment bigint;
    before_data jsonb;
    after_data jsonb;
BEGIN
    IF current_setting('bsb.replication_apply', true) = 'on' THEN RETURN NULL; END IF;
    IF TG_OP = 'TRUNCATE' THEN
        INSERT INTO private.mirror_capture (table_name,action) VALUES (relation_name,TG_OP);
        RETURN NULL;
    END IF;
    IF TG_TABLE_NAME = 'config' THEN
        IF (TG_OP = 'DELETE' AND OLD.key = 'version') OR (TG_OP <> 'DELETE' AND NEW.key = 'version') THEN RETURN NULL; END IF;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL; END IF;
        IF relation_name = 'public.sponsorTimes' THEN
            increment := NEW.views - OLD.views;
            -- AFTER triggers cannot change the stored row. Test the remaining columns without serializing it.
            IF increment <> 0 THEN
                NEW.views := OLD.views;
                IF NEW IS NOT DISTINCT FROM OLD THEN
                    INSERT INTO private.mirror_capture(table_name,action,view_uuid,view_delta)
                        VALUES (relation_name,'VIEWS',NEW."UUID",increment);
                    RETURN NULL;
                END IF;
                NEW.views := OLD.views + increment;
            END IF;
        END IF;
    END IF;
    IF TG_OP <> 'INSERT' THEN before_data := to_jsonb(OLD); END IF;
    IF TG_OP <> 'DELETE' THEN after_data := to_jsonb(NEW); END IF;
    -- Existing v2 installations can still have triggers without key arguments.
    IF TG_NARGS > 0 THEN
        IF before_data IS NOT NULL THEN
            SELECT jsonb_object_agg(k,before_data->k) INTO before_data FROM unnest(TG_ARGV) AS keys(k);
        END IF;
        IF after_data IS NOT NULL THEN
            SELECT jsonb_object_agg(k,after_data->k) INTO after_data FROM unnest(TG_ARGV) AS keys(k);
        END IF;
    END IF;
    INSERT INTO private.mirror_capture(table_name,action,old_row,new_row)
    VALUES (relation_name,TG_OP,before_data::text,after_data::text);
    RETURN NULL;
END $$;
UPDATE private.config SET value = '20' WHERE key = 'version';
COMMIT;
