CREATE OR REPLACE FUNCTION private.mark_statistics_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF current_setting('bsb.replication_apply',true) = 'on' THEN RETURN NULL; END IF;
    IF TG_OP = 'TRUNCATE' THEN
        UPDATE private.statistics_rollup_state SET identity='',ready=false;
        RETURN NULL;
    END IF;
    IF TG_TABLE_NAME='segment_daily_stats' THEN
        IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND (OLD.stat_date,OLD.contributor_public_id) IS DISTINCT FROM (NEW.stat_date,NEW.contributor_public_id)) THEN
            INSERT INTO private.statistics_dirty_targets(owner_id,usage_day) VALUES (OLD.contributor_public_id,OLD.stat_date);
        END IF;
        IF TG_OP <> 'DELETE' THEN
            INSERT INTO private.statistics_dirty_targets(owner_id,usage_day) VALUES (NEW.contributor_public_id,NEW.stat_date);
        END IF;
    ELSIF TG_TABLE_NAME='sponsorTimes' THEN
        IF TG_OP='UPDATE' AND NEW.views > OLD.views AND OLD.views>=0 AND NEW."UUID"=OLD."UUID"
            AND NEW."videoID"=OLD."videoID" AND NEW."userID"=OLD."userID" AND NEW.hidden=OLD.hidden
            AND NEW."shadowHidden"=OLD."shadowHidden" AND NEW.votes=OLD.votes AND NEW.service=OLD.service
            AND NEW."timeSubmitted"=OLD."timeSubmitted" AND NEW.category=OLD.category AND NEW."actionType"=OLD."actionType"
            AND NEW."startTime"=OLD."startTime" AND NEW."endTime"=OLD."endTime" THEN
            INSERT INTO private.statistics_dirty_targets(owner_id,view_uuid,amount,first_use)
                VALUES (NEW."userID",NEW."UUID",NEW.views-OLD.views,OLD.views=0);
            RETURN NULL;
        END IF;
        IF TG_OP='DELETE' OR (TG_OP='UPDATE' AND (OLD."userID",OLD."videoID") IS DISTINCT FROM (NEW."userID",NEW."videoID")) THEN
            INSERT INTO private.statistics_dirty_targets(owner_id,video_id) VALUES (OLD."userID",OLD."videoID"); END IF;
        IF TG_OP <> 'DELETE' THEN
            INSERT INTO private.statistics_dirty_targets(owner_id,video_id) VALUES (NEW."userID",NEW."videoID");
            IF NEW."timeSubmitted" > extract(epoch FROM clock_timestamp())*1000 THEN
                INSERT INTO private.statistics_dirty_targets(owner_id,video_id,due_at) VALUES (NEW."userID",NEW."videoID",NEW."timeSubmitted");
            END IF;
        END IF;
    ELSE
        IF TG_OP='DELETE' OR (TG_OP='UPDATE' AND OLD."userID" IS DISTINCT FROM NEW."userID") THEN
            INSERT INTO private.statistics_dirty_targets(owner_id) VALUES (OLD."userID"); END IF;
        IF TG_OP <> 'DELETE' THEN INSERT INTO private.statistics_dirty_targets(owner_id) VALUES (NEW."userID"); END IF;
    END IF;
    RETURN NULL;
END $$;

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
            ELSIF NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL;
            END IF;
        ELSIF NEW IS NOT DISTINCT FROM OLD THEN RETURN NULL;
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

UPDATE private.config SET value='24' WHERE key='version';
