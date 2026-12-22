-- sponsorTimes

CREATE INDEX IF NOT EXISTS "privateDB_sponsorTimes_v4"
    ON "sponsorTimes" USING btree
    ("videoID" ASC NULLS LAST, "cid" ASC NULLS LAST, service COLLATE pg_catalog."default" ASC NULLS LAST, "timeSubmitted" ASC NULLS LAST);

-- votes

CREATE INDEX IF NOT EXISTS "votes_userID"
    ON votes USING btree
    ("UUID" COLLATE pg_catalog."default" ASC NULLS LAST)
    TABLESPACE pg_default;

-- categoryVotes

CREATE INDEX IF NOT EXISTS "categoryVotes_UUID"
    ON "categoryVotes" USING btree
    ("UUID" COLLATE pg_catalog."default" ASC NULLS LAST, "userID" COLLATE pg_catalog."default" ASC NULLS LAST, "hashedIP" COLLATE pg_catalog."default" ASC NULLS LAST, category COLLATE pg_catalog."default" ASC NULLS LAST)
    TABLESPACE pg_default;

-- portVideoVotes

CREATE INDEX IF NOT EXISTS "portVideoVotes_UUID"
    ON "portVideoVotes" USING btree ("UUID", "userID");

CREATE INDEX IF NOT EXISTS votes_by_user ON private.votes ("userID", "UUID");
CREATE INDEX IF NOT EXISTS dirty_owner_due ON private.statistics_dirty_targets (due_at,owner_id)
    WHERE view_uuid IS NULL AND usage_day IS NULL;
CREATE INDEX IF NOT EXISTS mirror_directory ON private.mirror (created_at DESC,id);
