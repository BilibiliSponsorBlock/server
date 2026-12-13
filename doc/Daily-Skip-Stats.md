# Daily skip collection

The existing `GET` and `POST /api/viewedVideoSponsorTime` endpoint now records daily
skip counts alongside cumulative segment views. The extension request format is
unchanged: send a segment UUID through the query string or POST body.

The primary aggregates usage into dashboard and contributor tables. Only changes to
cumulative segment views are sent to mirrors. See [Statistics runtime](Statistics-Runtime.md).

## Storage

Private schema migration 16 creates `private.segment_daily_stats`. PostgreSQL
keeps it in the same database as `public.sponsorTimes`, in both production and tests.

Each row contains:

- `stat_date`: the request's server receipt date in `Asia/Shanghai`, stored as DATE.
- `service`, `segment_uuid`: the existing service and segment identifiers.
- `contributor_public_id`: the segment owner's stored public ID, never the viewer's ID.
- `category`, `action_type`: segment metadata when the report was processed.
- `skip_count`: the number of accepted reports for a `skip` action in this group.
- `saved_ms`: the sum of estimated saved milliseconds credited by these reports.
- `updated_at`: the greatest receipt timestamp observed in this group, in Unix
  milliseconds. This is diagnostic metadata, not a reliable commit-order cursor.

The primary key is `(stat_date, service, segment_uuid, category, action_type)`.
Multiple skips of the same group update one row. Counts and duration use BIGINT.
The primary key begins with the date to support later day-based rollups.

The collector snapshots ownership and metadata without a cascading foreign key to
`sponsorTimes`. Deleting a segment therefore leaves its collected history intact.
Ownership is assumed to be fixed for a segment UUID. Any future
reassignment feature must explicitly handle this assumption.

The table is absent from the repository's public export lists. It must remain
excluded from them. No viewer IDs, IP addresses,
client event timestamps or per-view logs are stored.

## Counting rules

An existing segment still receives `views + 1` for every accepted report. Only an
`actionType` of `skip` also enters daily statistics. `mute`, `full` and `poi` retain
legacy cumulative views but do not earn daily skips or saved time.

For each skip, saved milliseconds are calculated as:

```text
round(max(0, min(endTime - startTime, maxRewardTimePerSegmentInSeconds)) * 1000)
```

Nonfinite duration or reward limit earns zero time. This estimates the benefit
from the stored segment length; the client does not report the actual seconds
saved. A later duration edit affects future reports only. A category edit creates
a new daily group instead of reclassifying earlier reports.

Existing acceptance behavior for hidden and downvoted segments is preserved.
The collector does not add eligibility filtering or retract historical credits.
These counts can therefore differ from totals computed over currently eligible
segments.

An unknown UUID still returns 200 without creating a statistics row. Missing,
empty or non-string IDs return 400. Clients cannot supply a date or contributor ID.
A report received before Beijing midnight remains on that day even if the write
waits until after midnight.

## Atomicity and retries

The primary batches reports in memory for up to 50 ms before dispatch when idle.
PostgreSQL locks matching UUIDs in order, updates views with `UPDATE ... RETURNING`, then
upserts all daily groups on the same transaction connection. The batch uses segment
metadata at database processing time and dates at receipt time. A successful counted
report waits for commit. Once the queue reaches capacity, new reports receive 503 with
`Retry-After`. Uncommitted reports are not durable across process crashes. A failure in either write
rolls back both. An unknown UUID changes neither table. The source row lock and
atomic upsert prevent lost increments under concurrent reports.

Tests use PostgreSQL to exercise actual database errors on daily inserts and
updates and verify rollback. Run `npm test` with PostgreSQL and Redis available;
see the [README](../README.MD#目录结构) for the default test connection.

Repeated HTTP requests count repeatedly, as before. The request contains no unique
event ID, so the endpoint does not promise replay deduplication.

## Startup and retention

Migration 16 starts the daily table empty. Existing cumulative views are not
assigned to today's date, and past daily activity cannot be reconstructed from
those totals. Normal startup creates the table for a new database and upgrades an
existing private schema at version 15. No manual production change is required
before the normal application migration process.

This stage uses a regular table with its primary-key index. It does not create
partitions or run automatic expiry. Daily partition management and the proposed
30-day retention belong to the later rollup stage, which must confirm durable
publication before deleting source data. Until then, include this table in private
backups and monitor its size; collection continues to accumulate history.

Rollup workers should recompute complete dates and overwrite their published
aggregates idempotently. They must account for in-flight requests around midnight;
`updated_at` alone is not a safe high-water mark. Future submission or vote metrics
can be added through a migration without changing the client skip request.
