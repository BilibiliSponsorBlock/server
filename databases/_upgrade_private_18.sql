BEGIN TRANSACTION;

CREATE TABLE IF NOT EXISTS private."contentLabelVotes" (
    "labelID" UUID NOT NULL REFERENCES public."contentLabels"("id") ON DELETE CASCADE,
    "userID" TEXT NOT NULL,
    "hashedIP" TEXT NOT NULL,
    "type" SMALLINT NOT NULL CHECK ("type" IN (-1, 1)),
    "timeSubmitted" BIGINT NOT NULL,
    PRIMARY KEY ("labelID", "userID")
);

CREATE TABLE IF NOT EXISTS private."contentLabelEvidenceSubmissions" (
    "labelID" UUID NOT NULL REFERENCES public."contentLabels"("id") ON DELETE CASCADE,
    "videoID" TEXT NOT NULL,
    "userID" TEXT NOT NULL,
    "hashedIP" TEXT NOT NULL,
    "timeSubmitted" BIGINT NOT NULL,
    PRIMARY KEY ("labelID", "videoID", "userID")
);

CREATE INDEX IF NOT EXISTS "contentLabelVotes_userID"
    ON private."contentLabelVotes" ("userID", "timeSubmitted");
CREATE INDEX IF NOT EXISTS "contentLabelEvidenceSubmissions_userID"
    ON private."contentLabelEvidenceSubmissions" ("userID", "timeSubmitted");

UPDATE private."config" SET "value" = 18 WHERE "key" = 'version';
COMMIT;
