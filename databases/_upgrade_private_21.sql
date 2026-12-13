BEGIN;
-- Derived statistics are local to the primary. Never include these tables in mirror snapshots.
-- Current online view uploads need idempotency only at the authoritative writer.
CREATE TABLE private.statistics_view_receipts (
    node_id uuid NOT NULL, operation_id uuid NOT NULL, digest text NOT NULL,
    result text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(node_id,operation_id)
);
CREATE TABLE private.statistics_rollup_state (
    id boolean PRIMARY KEY CHECK(id), identity text NOT NULL, ready boolean NOT NULL,
    refreshed_at bigint NOT NULL DEFAULT 0, generation bigint NOT NULL DEFAULT 0
);
CREATE TABLE private.statistics_dirty_targets (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    owner_id text NOT NULL, video_id text, due_at bigint NOT NULL DEFAULT 0,
    usage_day date, view_uuid text, amount bigint, first_use boolean
);
CREATE INDEX statistics_owner ON private.statistics_dirty_targets(owner_id);
CREATE INDEX statistics_due ON private.statistics_dirty_targets(due_at,id);
CREATE TABLE private.dashboard_video_refs (video_id text PRIMARY KEY);
CREATE TABLE private.dashboard_daily_stats (
    stat_date date PRIMARY KEY, submissions bigint NOT NULL,
    skips bigint, saved_ms numeric, community_skips bigint NOT NULL,
    community_saved_ms numeric NOT NULL, contributors bigint NOT NULL
);
CREATE TABLE private.dashboard_category_stats (
    category text PRIMARY KEY, submissions bigint NOT NULL, skips numeric NOT NULL, saved_ms numeric NOT NULL
);
CREATE TABLE private.contributor_totals (
    user_id text NOT NULL, category text NOT NULL, submissions bigint NOT NULL, skips numeric NOT NULL,
    saved_ms numeric NOT NULL, PRIMARY KEY(user_id,category)
);
CREATE TABLE private.contributor_daily_category_stats (
    user_id text NOT NULL, stat_date date NOT NULL, category text NOT NULL, skips bigint NOT NULL, saved_ms numeric NOT NULL,
    PRIMARY KEY(user_id,stat_date,category)
);
CREATE TABLE private.contributor_daily_stats (
    user_id text NOT NULL, stat_date date NOT NULL, submissions bigint NOT NULL,
    personal_submissions bigint NOT NULL, skips bigint NOT NULL, saved_ms numeric NOT NULL,
    public_skips bigint, public_saved_ms numeric, PRIMARY KEY(user_id,stat_date)
);
CREATE INDEX contributor_daily_date ON private.contributor_daily_stats(stat_date);
CREATE TABLE private.contributor_lifetime (user_id text PRIMARY KEY, metrics jsonb NOT NULL);

CREATE FUNCTION private.mark_statistics_dirty() RETURNS trigger LANGUAGE plpgsql AS $$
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
        IF TG_OP <> 'INSERT' THEN INSERT INTO private.statistics_dirty_targets(owner_id,video_id) VALUES (OLD."userID",OLD."videoID"); END IF;
        IF TG_OP <> 'DELETE' THEN
            INSERT INTO private.statistics_dirty_targets(owner_id,video_id) VALUES (NEW."userID",NEW."videoID");
            IF NEW."timeSubmitted" > extract(epoch FROM clock_timestamp())*1000 THEN
                INSERT INTO private.statistics_dirty_targets(owner_id,video_id,due_at) VALUES (NEW."userID",NEW."videoID",NEW."timeSubmitted");
            END IF;
        END IF;
    ELSE
        IF TG_OP <> 'INSERT' THEN INSERT INTO private.statistics_dirty_targets(owner_id) VALUES (OLD."userID"); END IF;
        IF TG_OP <> 'DELETE' THEN INSERT INTO private.statistics_dirty_targets(owner_id) VALUES (NEW."userID"); END IF;
    END IF;
    RETURN NULL;
END $$;
UPDATE private.config SET value='21' WHERE key='version';
COMMIT;
