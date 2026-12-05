\set ON_ERROR_STOP on
-- psql -d MIRROR_DB -v subscription=bsb_main_sub -v reader_role=bsb_reader -f mirror-refresh.sql
-- First import private schema DDL with cutover.cjs mirror-schema and public.extensionUpdates DDL.
-- Never run inside BEGIN.
GRANT SELECT ON public."extensionUpdates" TO :"reader_role";
-- private.config is local schema metadata; the reader still needs its version.
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO :"reader_role";
GRANT SELECT ON private."sponsorTimes", private.config TO :"reader_role";
ALTER SUBSCRIPTION :"subscription" REFRESH PUBLICATION WITH (copy_data = true);
