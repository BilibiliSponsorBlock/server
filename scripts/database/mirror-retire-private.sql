\set ON_ERROR_STOP on
-- Run against the OLD private mirror database, only after the new subscription is ready.
-- psql -d OLD_PRIVATE_DATABASE -v subscription=OLD_PRIVATE_SUBSCRIPTION -f mirror-retire-private.sql
-- This also removes its source slot. Source must be reachable. Tables and the old database remain.
DROP SUBSCRIPTION :"subscription";
