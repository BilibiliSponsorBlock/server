\set ON_ERROR_STOP on
-- psql -d MAIN_DB -v publication=bsb_publication -v replication_role=bsb_repl -f mirror-publish.sql
-- Run after private schema migration and public migration 46, before refreshing any subscriber.
GRANT SELECT ON public."extensionUpdates" TO :"replication_role";
SELECT format('ALTER PUBLICATION %I ADD TABLE public."extensionUpdates"', :'publication')
WHERE NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = :'publication' AND schemaname = 'public' AND tablename = 'extensionUpdates'
)
\gexec
GRANT USAGE ON SCHEMA private TO :"replication_role";
GRANT SELECT ON private."sponsorTimes" TO :"replication_role";
-- Schema versions are maintained locally with mirror DDL, not replicated.
SELECT format('ALTER PUBLICATION %I DROP TABLE private.config', :'publication')
WHERE EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = :'publication' AND schemaname = 'private' AND tablename = 'config'
)
\gexec
REVOKE ALL PRIVILEGES ON private.config FROM :"replication_role";
SELECT format('ALTER PUBLICATION %I ADD TABLE private.%I', :'publication', t.name)
FROM (VALUES ('sponsorTimes')) AS t(name)
WHERE NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
    WHERE pubname = :'publication' AND schemaname = 'private' AND tablename = t.name
)
\gexec
