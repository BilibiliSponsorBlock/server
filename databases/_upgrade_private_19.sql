BEGIN;

-- The payload is now plain JSON text. Startup converts legacy ciphertext before
-- serving requests; preserve it here so a failed conversion can be retried.
ALTER TABLE private.mirror_outbox RENAME COLUMN encrypted TO payload;

UPDATE private.config SET value = '19' WHERE key = 'version';
COMMIT;
