-- Run via psql outside a transaction. Review pg_indexes and EXPLAIN on the target database first.
CREATE INDEX CONCURRENTLY IF NOT EXISTS sponsor_times_user_time_idx ON public."sponsorTimes" ("userID", "timeSubmitted" DESC, "UUID");
CREATE INDEX CONCURRENTLY IF NOT EXISTS votes_uuid_user_idx ON private.votes ("UUID", "userID");
CREATE INDEX CONCURRENTLY IF NOT EXISTS votes_uuid_ip_idx ON private.votes ("UUID", "hashedIP");
CREATE INDEX CONCURRENTLY IF NOT EXISTS lock_categories_hash_idx ON public."lockCategories" ("hashedVideoID" text_pattern_ops);
CREATE INDEX CONCURRENTLY IF NOT EXISTS port_video_hash_idx ON public."portVideo" ("hashedBvID" text_pattern_ops) WHERE hidden=0 AND votes > -2;
CREATE INDEX CONCURRENTLY IF NOT EXISTS mirror_log_created_idx ON private.mirror_log USING BRIN (created_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS archived_shadow_owner_idx ON public."archivedSponsorTimes" ("userID","UUID") WHERE "shadowHidden"=1;
CREATE INDEX CONCURRENTLY IF NOT EXISTS sponsor_shadow_owner_idx ON public."sponsorTimes" ("userID","UUID") WHERE "shadowHidden"=1;
