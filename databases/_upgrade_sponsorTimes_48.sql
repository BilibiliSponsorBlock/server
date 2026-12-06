BEGIN TRANSACTION;

CREATE TABLE IF NOT EXISTS public."contentLabels" (
    "id" UUID PRIMARY KEY,
    "targetType" TEXT NOT NULL,
    "targetID" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "positiveVotes" INTEGER NOT NULL DEFAULT 0 CHECK ("positiveVotes" >= 0),
    "negativeVotes" INTEGER NOT NULL DEFAULT 0 CHECK ("negativeVotes" >= 0),
    "state" TEXT NOT NULL DEFAULT 'pending' CHECK ("state" IN ('pending', 'active', 'contested', 'rejected')),
    "source" TEXT NOT NULL DEFAULT 'community' CHECK ("source" IN ('community', 'reference')),
    "sourceRef" TEXT NOT NULL DEFAULT '',
    "createdAt" BIGINT NOT NULL,
    "updatedAt" BIGINT NOT NULL,
    UNIQUE ("targetType", "targetID", "category")
);

CREATE TABLE IF NOT EXISTS public."contentLabelEvidence" (
    "labelID" UUID NOT NULL REFERENCES public."contentLabels"("id") ON DELETE CASCADE,
    "videoID" TEXT NOT NULL,
    "addedAt" BIGINT NOT NULL,
    PRIMARY KEY ("labelID", "videoID")
);

CREATE INDEX IF NOT EXISTS "contentLabels_active_feed"
    ON public."contentLabels" ("targetType", "category", "targetID")
    WHERE "state" = 'active';
CREATE INDEX IF NOT EXISTS "contentLabelEvidence_videoID"
    ON public."contentLabelEvidence" ("videoID");

UPDATE public."config" SET "value" = 48 WHERE "key" = 'version';
COMMIT;
