-- public schema, version 48. New databases only.

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;
CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

-- Keep existing constraint names and unique indexes consistent with upgraded databases.
CREATE TABLE public."archivedSponsorTimes" (
    "videoID" text NOT NULL,
    "startTime" real NOT NULL,
    "endTime" real NOT NULL,
    votes numeric NOT NULL,
    locked numeric DEFAULT '0' NOT NULL,
    "incorrectVotes" numeric DEFAULT 1 NOT NULL,
    "UUID" text NOT NULL,
    "userID" text NOT NULL,
    "timeSubmitted" numeric NOT NULL,
    views numeric NOT NULL,
    category text DEFAULT 'sponsor' NOT NULL,
    service text DEFAULT 'Youtube' NOT NULL,
    "actionType" text DEFAULT 'skip' NOT NULL,
    "videoDuration" numeric DEFAULT '0' NOT NULL,
    hidden numeric DEFAULT '0' NOT NULL,
    reputation real DEFAULT '0' NOT NULL,
    "shadowHidden" numeric NOT NULL,
    "hashedVideoID" text DEFAULT '' NOT NULL,
    "userAgent" text DEFAULT '' NOT NULL,
    description text DEFAULT '' NOT NULL,
    cid text DEFAULT '' NOT NULL,
    "ytbID" text,
    "ytbSegmentUUID" text,
    "portUUID" text,
    PRIMARY KEY ("UUID")
);
ALTER TABLE public."archivedSponsorTimes" ADD UNIQUE ("UUID");

CREATE TABLE public."categoryVotes" (
    "UUID" text NOT NULL,
    category text NOT NULL,
    votes numeric DEFAULT 0 NOT NULL,
    id serial,
    PRIMARY KEY (id)
);

CREATE TABLE public."cidMigrationLog" (
    id text NOT NULL,
    "videoID" text NOT NULL,
    "oldCid" text NOT NULL,
    "newCid" text NOT NULL,
    "migratedAt" bigint NOT NULL,
    duration real NOT NULL,
    algorithm text NOT NULL,
    evidence text NOT NULL,
    segments text NOT NULL,
    PRIMARY KEY (id)
);

CREATE TABLE public.config (
    key text NOT NULL,
    value text NOT NULL,
    PRIMARY KEY (key)
);
ALTER TABLE public.config ADD UNIQUE (key);

CREATE TABLE public."extensionUpdates" (
    channel text NOT NULL,
    version text NOT NULL,
    "releaseUrl" text NOT NULL,
    "publishedAt" text NOT NULL,
    CONSTRAINT "extensionUpdates_channel_check" CHECK ((channel = 'stable'::text)),
    PRIMARY KEY (channel)
);

CREATE TABLE public."lockCategories" (
    "videoID" text CONSTRAINT "sqlb_temp_table_29_videoID_not_null" NOT NULL,
    "userID" text CONSTRAINT "sqlb_temp_table_29_userID_not_null" NOT NULL,
    "actionType" text DEFAULT 'skip' CONSTRAINT "sqlb_temp_table_29_actionType_not_null" NOT NULL,
    category text CONSTRAINT sqlb_temp_table_29_category_not_null NOT NULL,
    "hashedVideoID" text DEFAULT '' CONSTRAINT "sqlb_temp_table_29_hashedVideoID_not_null" NOT NULL,
    reason text DEFAULT '' CONSTRAINT sqlb_temp_table_29_reason_not_null NOT NULL,
    service text DEFAULT 'YouTube' CONSTRAINT sqlb_temp_table_29_service_not_null NOT NULL,
    id serial,
    cid text DEFAULT '' NOT NULL,
    PRIMARY KEY (id)
);

CREATE TABLE public."portVideo" (
    "bvID" text NOT NULL,
    "ytbID" text NOT NULL,
    "biliDuration" real NOT NULL,
    "ytbDuration" real NOT NULL,
    "UUID" text NOT NULL,
    hidden numeric DEFAULT 0 NOT NULL,
    votes numeric DEFAULT 0 NOT NULL,
    locked numeric DEFAULT 0 NOT NULL,
    "userID" text NOT NULL,
    "timeSubmitted" numeric NOT NULL,
    "hashedBvID" text NOT NULL,
    "userAgent" text,
    cid text DEFAULT '' NOT NULL,
    PRIMARY KEY ("UUID")
);

CREATE TABLE public."shadowBannedIPs" (
    "hashedIP" text NOT NULL,
    PRIMARY KEY ("hashedIP")
);

CREATE TABLE public."shadowBannedUsers" (
    "userID" text NOT NULL,
    PRIMARY KEY ("userID")
);

CREATE TABLE public."sponsorTimes" (
    "videoID" text CONSTRAINT "sqlb_temp_table_19_videoID_not_null" NOT NULL,
    "startTime" real CONSTRAINT "sqlb_temp_table_19_startTime_not_null" NOT NULL,
    "endTime" real CONSTRAINT "sqlb_temp_table_19_endTime_not_null" NOT NULL,
    votes numeric CONSTRAINT sqlb_temp_table_19_votes_not_null NOT NULL,
    locked numeric DEFAULT '0' CONSTRAINT sqlb_temp_table_19_locked_not_null NOT NULL,
    "incorrectVotes" numeric DEFAULT '1' CONSTRAINT "sqlb_temp_table_19_incorrectVotes_not_null" NOT NULL,
    "UUID" text CONSTRAINT "sqlb_temp_table_19_UUID_not_null" NOT NULL,
    "userID" text CONSTRAINT "sqlb_temp_table_19_userID_not_null" NOT NULL,
    "timeSubmitted" numeric CONSTRAINT "sqlb_temp_table_19_timeSubmitted_not_null" NOT NULL,
    views numeric CONSTRAINT sqlb_temp_table_19_views_not_null NOT NULL,
    category text DEFAULT 'sponsor' CONSTRAINT sqlb_temp_table_19_category_not_null NOT NULL,
    "actionType" text DEFAULT 'skip' CONSTRAINT "sqlb_temp_table_19_actionType_not_null" NOT NULL,
    service text DEFAULT 'YouTube' CONSTRAINT sqlb_temp_table_19_service_not_null NOT NULL,
    "videoDuration" real DEFAULT '0' CONSTRAINT "sqlb_temp_table_19_videoDuration_not_null" NOT NULL,
    hidden numeric DEFAULT '0' CONSTRAINT sqlb_temp_table_19_hidden_not_null NOT NULL,
    reputation real DEFAULT 0 CONSTRAINT sqlb_temp_table_19_reputation_not_null NOT NULL,
    "shadowHidden" numeric CONSTRAINT "sqlb_temp_table_19_shadowHidden_not_null" NOT NULL,
    "hashedVideoID" text DEFAULT '' CONSTRAINT "sqlb_temp_table_19_hashedVideoID_not_null" NOT NULL,
    "userAgent" text DEFAULT '' NOT NULL,
    description text DEFAULT '' NOT NULL,
    "ytbID" text,
    "ytbSegmentUUID" text,
    "portUUID" text,
    cid text DEFAULT '' NOT NULL,
    PRIMARY KEY ("UUID")
);
ALTER TABLE public."sponsorTimes" ADD CONSTRAINT "sqlb_temp_table_19_UUID_key" UNIQUE ("UUID");

CREATE TABLE public."unlistedVideos" (
    "videoID" text NOT NULL,
    year text NOT NULL,
    views text NOT NULL,
    "channelID" text NOT NULL,
    "timeSubmitted" numeric NOT NULL,
    service text DEFAULT 'YouTube' NOT NULL,
    id serial,
    PRIMARY KEY (id)
);

CREATE TABLE public."userFeatures" (
    "userID" text NOT NULL,
    feature numeric NOT NULL,
    "issuerUserID" text NOT NULL,
    "timeSubmitted" numeric NOT NULL,
    PRIMARY KEY ("userID", feature)
);

CREATE TABLE public."userNames" (
    "userID" text CONSTRAINT "sqlb_temp_table_13_userID_not_null" NOT NULL,
    "userName" text CONSTRAINT "sqlb_temp_table_13_userName_not_null" NOT NULL,
    locked numeric DEFAULT '0' CONSTRAINT sqlb_temp_table_13_locked_not_null NOT NULL,
    PRIMARY KEY ("userID")
);
ALTER TABLE public."userNames" ADD UNIQUE ("userID");

CREATE TABLE public."videoInfo" (
    "videoID" text CONSTRAINT "sqlb_temp_table_43_videoID_not_null" NOT NULL,
    cid text DEFAULT '' CONSTRAINT sqlb_temp_table_43_cid_not_null NOT NULL,
    "channelID" text CONSTRAINT "sqlb_temp_table_43_channelID_not_null" NOT NULL,
    title text CONSTRAINT sqlb_temp_table_43_title_not_null NOT NULL,
    part numeric DEFAULT 0 CONSTRAINT sqlb_temp_table_43_part_not_null NOT NULL,
    "partTitle" text,
    published numeric CONSTRAINT sqlb_temp_table_43_published_not_null NOT NULL,
    CONSTRAINT sqlb_temp_table_43_pkey PRIMARY KEY ("videoID", cid)
);

CREATE TABLE public."vipUsers" (
    "userID" text NOT NULL,
    PRIMARY KEY ("userID")
);

CREATE TABLE public.warnings (
    "userID" text CONSTRAINT "sqlb_temp_table_17_userID_not_null" NOT NULL,
    "issueTime" numeric CONSTRAINT "sqlb_temp_table_17_issueTime_not_null" NOT NULL,
    "issuerUserID" text CONSTRAINT "sqlb_temp_table_17_issuerUserID_not_null" NOT NULL,
    enabled numeric CONSTRAINT sqlb_temp_table_17_enabled_not_null NOT NULL,
    reason text DEFAULT '' CONSTRAINT sqlb_temp_table_17_reason_not_null NOT NULL,
    type numeric DEFAULT 0,
    PRIMARY KEY ("userID", "issueTime")
);

CREATE INDEX "cidMigrationLog_video_pair" ON public."cidMigrationLog" USING btree ("videoID", "oldCid", "newCid", "migratedAt");

INSERT INTO public.config (key, value) VALUES ('version', '48');
