-- sponsorTimes

CREATE INDEX IF NOT EXISTS "sponsorTime_timeSubmitted"
    ON public."sponsorTimes" USING btree
    ("timeSubmitted" ASC NULLS LAST)
    TABLESPACE pg_default;

CREATE INDEX IF NOT EXISTS "sponsorTimes_hashedVideoID"
    ON public."sponsorTimes" USING btree
    (service COLLATE pg_catalog."default" ASC NULLS LAST, "hashedVideoID" text_pattern_ops ASC NULLS LAST, "startTime" ASC NULLS LAST)
    TABLESPACE pg_default;

CREATE INDEX IF NOT EXISTS "sponsorTimes_videoID"
    ON public."sponsorTimes" USING btree
    (service COLLATE pg_catalog."default" ASC NULLS LAST, "videoID" COLLATE pg_catalog."default" ASC NULLS LAST, "startTime" ASC NULLS LAST)
    TABLESPACE pg_default;

CREATE INDEX IF NOT EXISTS "sponsorTimes_videoID_category"
    ON public."sponsorTimes" USING btree
    ("videoID" COLLATE pg_catalog."default" ASC NULLS LAST, "category" COLLATE pg_catalog."default" ASC NULLS LAST)
    TABLESPACE pg_default;

CREATE INDEX IF NOT EXISTS "sponsorTimes_description_gin"
    ON public."sponsorTimes" USING gin
    ("description" COLLATE pg_catalog."default" gin_trgm_ops, category COLLATE pg_catalog."default" gin_trgm_ops)
    TABLESPACE pg_default;

CREATE INDEX IF NOT EXISTS "sponsorTimes_portUUID"
    ON "sponsorTimes" USING btree ("portUUID" ASC);

-- warnings

CREATE INDEX IF NOT EXISTS "warnings_issueTime"
    ON public.warnings USING btree
    ("issueTime" ASC NULLS LAST)
    TABLESPACE pg_default;

-- lockCategories

CREATE INDEX IF NOT EXISTS "lockCategories_videoID"
    ON public."lockCategories" USING btree
    ("videoID" COLLATE pg_catalog."default" ASC NULLS LAST, service COLLATE pg_catalog."default" ASC NULLS LAST, category COLLATE pg_catalog."default" ASC NULLS LAST)
    TABLESPACE pg_default;

-- categoryVotes

CREATE INDEX IF NOT EXISTS "categoryVotes_UUID_public"
    ON public."categoryVotes" USING btree
    ("UUID" COLLATE pg_catalog."default" ASC NULLS LAST, category COLLATE pg_catalog."default" ASC NULLS LAST)
    TABLESPACE pg_default;

-- videoInfo
CREATE INDEX IF NOT EXISTS "videoInfo_channelID"
    ON public."videoInfo" USING btree
    ("channelID" COLLATE pg_catalog."default" ASC NULLS LAST)
    TABLESPACE pg_default;

-- portVideo

CREATE INDEX IF NOT EXISTS "portVideo_bvid"
    ON "portVideo" USING btree ("bvID" ASC, "hidden" ASC, "votes" ASC);

CREATE INDEX IF NOT EXISTS "portVideo_ytbid"
    ON "portVideo" USING btree ("ytbID" ASC, "hidden" ASC, "votes" ASC);

-- Owner history, prefix reads, and literal substring searches.
CREATE INDEX IF NOT EXISTS sponsor_owner_time ON public."sponsorTimes" ("userID", "timeSubmitted" DESC);
CREATE INDEX IF NOT EXISTS sponsor_shadow_owner ON public."sponsorTimes" ("userID", "UUID") WHERE "shadowHidden"=1;
CREATE INDEX IF NOT EXISTS archive_shadow_owner ON public."archivedSponsorTimes" ("userID", "UUID") WHERE "shadowHidden"=1;
CREATE INDEX IF NOT EXISTS port_hash_visible ON public."portVideo" ("hashedBvID" text_pattern_ops) WHERE hidden=0 AND votes > -2;
CREATE INDEX IF NOT EXISTS video_title_search ON public."videoInfo" USING gin (lower(title) gin_trgm_ops);
CREATE INDEX IF NOT EXISTS user_name_search ON public."userNames" USING gin (lower("userName") gin_trgm_ops);
