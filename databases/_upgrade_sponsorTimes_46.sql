BEGIN TRANSACTION;

CREATE TABLE "extensionUpdates" (
    "channel" TEXT PRIMARY KEY CHECK ("channel" = 'stable'),
    "version" TEXT NOT NULL,
    "releaseUrl" TEXT NOT NULL,
    "publishedAt" TEXT NOT NULL
);

UPDATE "config" SET value = 46 WHERE key = 'version';
COMMIT;
