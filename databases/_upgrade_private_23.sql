-- Remove the legacy Node writer queue, including any queued or accepted rows.
DROP TABLE IF EXISTS private.mirror_outbox;

-- Support bounded retention deletes for mirror operation and view receipts.
CREATE INDEX IF NOT EXISTS mirror_operation_receipts_created ON private.mirror_operation_receipts USING btree (created_at);
CREATE INDEX IF NOT EXISTS statistics_view_receipts_applied ON private.statistics_view_receipts USING btree (applied_at);

UPDATE private.config SET value = '23' WHERE key = 'version';
