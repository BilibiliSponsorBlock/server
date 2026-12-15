-- private schema, version 22. New databases only.

CREATE TABLE private."categoryVotes" (
    "UUID" text NOT NULL,
    "userID" text NOT NULL,
    "hashedIP" text NOT NULL,
    category text NOT NULL,
    "timeSubmitted" numeric NOT NULL,
    id serial,
    PRIMARY KEY (id)
);

CREATE TABLE private.config (
    key text NOT NULL,
    value text NOT NULL,
    PRIMARY KEY (key)
);

CREATE TABLE private.contributor_daily_category_stats (
    user_id text NOT NULL,
    stat_date date NOT NULL,
    category text NOT NULL,
    skips bigint NOT NULL,
    saved_ms numeric NOT NULL,
    PRIMARY KEY (user_id, stat_date, category)
);

CREATE TABLE private.contributor_daily_stats (
    user_id text NOT NULL,
    stat_date date NOT NULL,
    submissions bigint NOT NULL,
    personal_submissions bigint NOT NULL,
    skips bigint NOT NULL,
    saved_ms numeric NOT NULL,
    public_skips bigint,
    public_saved_ms numeric,
    PRIMARY KEY (user_id, stat_date)
);

CREATE TABLE private.contributor_lifetime (
    user_id text NOT NULL,
    metrics jsonb NOT NULL,
    PRIMARY KEY (user_id)
);

CREATE TABLE private.contributor_totals (
    user_id text NOT NULL,
    category text NOT NULL,
    submissions bigint NOT NULL,
    skips numeric NOT NULL,
    saved_ms numeric NOT NULL,
    PRIMARY KEY (user_id, category)
);

CREATE TABLE private.dashboard_category_stats (
    category text NOT NULL,
    submissions bigint NOT NULL,
    skips numeric NOT NULL,
    saved_ms numeric NOT NULL,
    PRIMARY KEY (category)
);

CREATE TABLE private.dashboard_daily_stats (
    stat_date date NOT NULL,
    submissions bigint NOT NULL,
    skips bigint,
    saved_ms numeric,
    community_skips bigint NOT NULL,
    community_saved_ms numeric NOT NULL,
    contributors bigint NOT NULL,
    PRIMARY KEY (stat_date)
);

CREATE TABLE private.dashboard_video_refs (
    video_id text NOT NULL,
    PRIMARY KEY (video_id)
);

CREATE TABLE private."licenseKeys" (
    "licenseKey" text NOT NULL,
    "time" numeric NOT NULL,
    type text NOT NULL,
    PRIMARY KEY ("licenseKey")
);

CREATE TABLE private.mirror (
    id uuid NOT NULL,
    name text NOT NULL,
    token text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    public_key text,
    url text,
    verified_at timestamp with time zone,
    last_seen timestamp with time zone,
    status jsonb DEFAULT '{}'::jsonb NOT NULL,
    acknowledged_cursor text DEFAULT '0' NOT NULL,
    PRIMARY KEY (id),
    UNIQUE (token),
    UNIQUE (url)
);

CREATE TABLE private.mirror_capture (
    id bigint GENERATED ALWAYS AS IDENTITY,
    transaction_id text DEFAULT pg_current_xact_id()::text NOT NULL,
    table_name text NOT NULL,
    action text NOT NULL,
    old_row text,
    new_row text,
    view_uuid text,
    view_delta bigint,
    PRIMARY KEY (id)
);

CREATE TABLE private.mirror_log (
    sequence bigint NOT NULL,
    transaction_id text NOT NULL,
    payload text NOT NULL,
    digest text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (sequence),
    UNIQUE (transaction_id)
);

CREATE TABLE private.mirror_operation_receipts (
    node_id uuid NOT NULL,
    operation_id uuid NOT NULL,
    digest text NOT NULL,
    result text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (node_id, operation_id)
);

CREATE TABLE private.mirror_outbox (
    "position" bigint GENERATED ALWAYS AS IDENTITY,
    id uuid NOT NULL,
    payload text CONSTRAINT mirror_outbox_encrypted_not_null NOT NULL,
    bytes bigint NOT NULL,
    status text DEFAULT 'queued' NOT NULL,
    result jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT mirror_outbox_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'accepted'::text, 'applied'::text, 'rejected'::text]))),
    UNIQUE (id),
    PRIMARY KEY ("position")
);

CREATE TABLE private.mirror_state (
    key text NOT NULL,
    value jsonb NOT NULL,
    PRIMARY KEY (key)
);

CREATE TABLE private.mirror_view_fence (
    uuid text NOT NULL,
    through_id bigint NOT NULL,
    PRIMARY KEY (uuid)
);

CREATE TABLE private."oauthLicenseKeys" (
    "licenseKey" text NOT NULL,
    "accessToken" text NOT NULL,
    "refreshToken" text NOT NULL,
    "expiresIn" numeric NOT NULL,
    PRIMARY KEY ("licenseKey")
);

CREATE TABLE private."portVideo" (
    "bvID" text NOT NULL,
    "UUID" text NOT NULL,
    "hashedIP" text NOT NULL,
    "timeSubmitted" numeric NOT NULL,
    cid text DEFAULT '' NOT NULL,
    PRIMARY KEY ("UUID")
);

CREATE TABLE private."portVideoVotes" (
    id serial,
    "bvID" text NOT NULL,
    "UUID" text NOT NULL,
    type numeric NOT NULL,
    "originalType" numeric,
    "originalVotes" numeric,
    "userID" text NOT NULL,
    "hashedIP" text NOT NULL,
    "timeSubmitted" numeric NOT NULL,
    PRIMARY KEY (id)
);

CREATE TABLE private.segment_daily_stats (
    stat_date date NOT NULL,
    service text NOT NULL,
    segment_uuid text NOT NULL,
    contributor_public_id text NOT NULL,
    category text NOT NULL,
    action_type text NOT NULL,
    skip_count bigint NOT NULL,
    saved_ms bigint NOT NULL,
    updated_at bigint NOT NULL,
    CONSTRAINT segment_daily_stats_saved_ms_check CHECK ((saved_ms >= 0)),
    CONSTRAINT segment_daily_stats_skip_count_check CHECK ((skip_count >= 0)),
    PRIMARY KEY (stat_date, service, segment_uuid, category, action_type)
);

CREATE TABLE private."sponsorTimes" (
    "videoID" text NOT NULL,
    "hashedIP" text NOT NULL,
    "timeSubmitted" numeric NOT NULL,
    service text DEFAULT 'YouTube' NOT NULL,
    cid text DEFAULT '' NOT NULL,
    id serial,
    PRIMARY KEY (id)
);

CREATE TABLE private.statistics_dirty_targets (
    id bigint GENERATED ALWAYS AS IDENTITY,
    owner_id text NOT NULL,
    video_id text,
    due_at bigint DEFAULT 0 NOT NULL,
    usage_day date,
    view_uuid text,
    amount bigint,
    first_use boolean,
    PRIMARY KEY (id)
);

CREATE TABLE private.statistics_rollup_state (
    id boolean NOT NULL,
    identity text NOT NULL,
    ready boolean NOT NULL,
    refreshed_at bigint DEFAULT 0 NOT NULL,
    generation bigint DEFAULT 0 NOT NULL,
    phase text DEFAULT 'drain' NOT NULL,
    page_cursor text,
    seed_until bigint,
    CONSTRAINT statistics_rollup_state_id_check CHECK (id),
    CONSTRAINT statistics_rollup_state_phase_check CHECK ((phase = ANY (ARRAY['owners'::text, 'videos'::text, 'drain'::text, 'days'::text, 'active'::text]))),
    PRIMARY KEY (id)
);

CREATE TABLE private.statistics_view_receipts (
    node_id uuid NOT NULL,
    operation_id uuid NOT NULL,
    digest text NOT NULL,
    result text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL,
    PRIMARY KEY (node_id, operation_id)
);

CREATE TABLE private."tempVipLog" (
    "issuerUserID" text NOT NULL,
    "targetUserID" text NOT NULL,
    enabled boolean NOT NULL,
    "updatedAt" numeric NOT NULL,
    id serial,
    PRIMARY KEY (id)
);

CREATE TABLE private."userNameLogs" (
    "userID" text NOT NULL,
    "newUserName" text NOT NULL,
    "oldUserName" text NOT NULL,
    "updatedByAdmin" boolean NOT NULL,
    "updatedAt" numeric NOT NULL,
    id serial,
    PRIMARY KEY (id)
);

CREATE TABLE private.votes (
    "UUID" text NOT NULL,
    "userID" text NOT NULL,
    "hashedIP" text NOT NULL,
    type numeric NOT NULL,
    "normalUserID" text DEFAULT '' NOT NULL,
    "originalType" numeric DEFAULT -1 NOT NULL,
    id serial,
    PRIMARY KEY (id)
);

CREATE INDEX contributor_daily_date ON private.contributor_daily_stats USING btree (stat_date);

CREATE INDEX mirror_capture_transaction ON private.mirror_capture USING btree (transaction_id, id);

CREATE INDEX mirror_outbox_pending ON private.mirror_outbox USING btree ("position") WHERE (status = 'queued'::text);

CREATE INDEX mirror_pending_views ON private.mirror_capture USING btree (view_uuid, id DESC) WHERE (view_uuid IS NOT NULL);

CREATE INDEX segment_daily_stats_contributor_date ON private.segment_daily_stats USING btree (contributor_public_id, service, stat_date);

CREATE INDEX statistics_due ON private.statistics_dirty_targets USING btree (due_at, id);

CREATE INDEX statistics_owner ON private.statistics_dirty_targets USING btree (owner_id);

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

CREATE FUNCTION private.mirror_capture_change() RETURNS trigger LANGUAGE plpgsql AS $$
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

INSERT INTO private.mirror_state (key, value) VALUES ('captureDisabled', 'true');

INSERT INTO private.config (key, value) VALUES ('version', '22');
