BEGIN;
-- Existing v21 rows have already finished the source scans, even when owner work is pending.
ALTER TABLE private.statistics_rollup_state
    ADD COLUMN phase text NOT NULL DEFAULT 'drain' CHECK (phase IN ('owners','videos','drain','days','active')),
    ADD COLUMN page_cursor text,
    ADD COLUMN seed_until bigint;
UPDATE private.statistics_rollup_state SET phase='active' WHERE ready;
UPDATE private.config SET value='22' WHERE key='version';
COMMIT;
