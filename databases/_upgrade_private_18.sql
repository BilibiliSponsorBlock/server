BEGIN;

CREATE TABLE "mirror" (
    id uuid PRIMARY KEY,
    name text NOT NULL,
    token text UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    enabled boolean NOT NULL DEFAULT true,
    public_key text,
    url text UNIQUE,
    verified_at timestamptz,
    last_seen timestamptz,
    status jsonb NOT NULL DEFAULT '{}',
    acknowledged_cursor text NOT NULL DEFAULT '0'
);
CREATE TABLE "mirror_state" (
    key text PRIMARY KEY,
    value jsonb NOT NULL
);
CREATE TABLE "mirror_capture" (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    transaction_id text NOT NULL DEFAULT pg_current_xact_id()::text,
    table_name text NOT NULL,
    action text NOT NULL,
    old_row text,
    new_row text
);
CREATE INDEX mirror_capture_transaction ON "mirror_capture" (transaction_id, id);
CREATE TABLE "mirror_log" (
    sequence bigint PRIMARY KEY,
    transaction_id text NOT NULL UNIQUE,
    payload text NOT NULL,
    digest text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE "mirror_outbox" (
    position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    id uuid NOT NULL UNIQUE,
    encrypted text NOT NULL,
    bytes bigint NOT NULL,
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'accepted', 'applied', 'rejected')),
    result jsonb,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mirror_outbox_pending ON "mirror_outbox" (position) WHERE status = 'queued';
CREATE TABLE "mirror_operation_receipts" (
    node_id uuid NOT NULL,
    operation_id uuid NOT NULL,
    digest text NOT NULL,
    result text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (node_id, operation_id)
);

CREATE FUNCTION "mirror_capture_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF current_setting('bsb.replication_apply', true) = 'on' THEN RETURN NULL; END IF;
    IF TG_OP = 'TRUNCATE' THEN
        INSERT INTO private.mirror_capture (table_name,action) VALUES (TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME,TG_OP);
        RETURN NULL;
    END IF;
    IF TG_TABLE_NAME = 'config' THEN
        IF (TG_OP = 'DELETE' AND OLD.key = 'version') OR (TG_OP <> 'DELETE' AND NEW.key = 'version') THEN
            RETURN NULL;
        END IF;
    END IF;
    INSERT INTO private.mirror_capture (table_name, action, old_row, new_row)
    VALUES (TG_TABLE_SCHEMA || '.' || TG_TABLE_NAME, TG_OP,
        CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN to_jsonb(OLD)::text ELSE NULL END,
        CASE WHEN TG_OP IN ('UPDATE', 'INSERT') THEN to_jsonb(NEW)::text ELSE NULL END);
    RETURN NULL;
END;
$$;

UPDATE "config" SET value = '18' WHERE key = 'version';
COMMIT;
