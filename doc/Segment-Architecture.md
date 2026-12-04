# Segment architecture

Segment code uses a small functional layering model. It does not use controller classes, dependency injection, an ORM, or generic repositories.

## Dependency direction

```text
routes -> application services -> repositories and gateways
                            \-> pure policies
```

- `src/routes`: parse HTTP input and map service results to HTTP responses.
- `src/service/segment`: segment query, submission, visibility, duration, label, and cache behavior.
- `src/service/vote`: segment vote orchestration and pure vote calculations.
- `src/dao`: named public/private database operations. SQL for the main segment and vote flows belongs here.

Routes must not call other route files. Repositories must not import routes.

## Query flow

`segmentQuery.ts` performs the following steps:

1. Load the shared candidate set through `segmentCache.ts`.
2. Group candidates by video and cid.
3. Resolve normal and submitter-only visibility.
4. Select overlap winners with the pure functions in `segmentSelection.ts`.
5. Filter the selected segments by requested category and action type.
6. Map database rows to the public response DTO.

Segment time ranges, duplicate checks, duration checks and submission coverage are scoped to `service + videoID + cid`. Numeric submission cids are normalized to decimal strings. Without a cid, submission resolves a single-page video and rejects a multi-page video; query returns every page. Labels select a winner independently for each cid.

Hash prefixes must contain 4 to 32 characters. Candidate caches always use the first four characters, and longer requested prefixes are filtered after the shared candidate set is loaded.

Responses that can differ by requester IP must not be stored in a shared CDN cache. Video labels use only publicly visible full-video segments and reuse the same candidate cache and public visibility rule. Four-character label responses also use a dedicated Redis cache; longer prefixes are filtered from the shared candidate cache. Cloudflare retains the full request URL and tags responses by the underlying four-character bucket.

If ETag validation cannot read its cache, the request continues through the normal query. It must not return a 304 without validation, or turn a cache outage into a query failure. Failures in the actual database query still return an error.

Candidate, segment-group and hash-label caches each expire after five minutes. Writes still invalidate caches immediately, but an in-flight read may briefly restore old data. Redis expiry and a five-minute process-local cache limit provide eventual convergence, including on mirrors with independent Redis instances. Cache layers and CDN freshness windows can add together; five minutes is a per-layer TTL, not an end-to-end freshness guarantee. Existing keys keep their previous TTL until replaced or expired.

## Submission flow

`submitSegmentInput.ts` parses and normalizes HTTP input without modifying the request body. `segmentSubmission.ts` then:

1. Resolves cid and acquires the video/cid submission lock.
2. Checks the official video duration and independently invalidates stale data when the video changed.
3. Applies request, permission, warning, category-lock, segment, duplicate, and automatic moderation rules.
4. Writes all accepted new segments and their private submission records in one PostgreSQL transaction.
5. Commits, then invalidates Redis caches before returning. Cloudflare tag purges remain queued and asynchronous.

New submission and port UUIDs hash a JSON array of fields, including cid, so adjacent numeric fields cannot collide by concatenation. Existing stored UUIDs remain valid and are not rewritten.

The `public` and `private` schemas share one PostgreSQL database. If any new segment or private submission insert fails, the entire batch rolls back. Video metadata updates and duration housekeeping remain independent. An exact duplicate full-video submission still invokes its own vote before the new-segment batch; the request does not wrap that vote in the batch transaction.

## Vote flow

`voteService.ts` owns normal and category vote orchestration. `votePolicy.ts` contains the pure vote increment and category threshold calculations. `voteRepository.ts` owns vote SQL.

Submission forwards an exact duplicate full-video segment to `voteService.ts`; it never calls the vote HTTP route.

Each vote transaction locks its segment row with `FOR UPDATE`, rereads the segment and previous vote from the primary, then writes through the same connection. This serializes votes on a segment even if the Redis lock expires. Ordinary vote details, public score changes and VIP approval, visibility and duration updates commit together. Category totals, private category votes, the submitter baseline and the segment category also commit together.

Permission prechecks and remote video lookups run before the transaction. Cache invalidation and the background duration check run after commit. A cache invalidation failure is logged and does not turn a committed write into an HTTP failure. Mirrors and caches retain eventual consistency.

`withTransaction` supplies a small query executor to participating repository functions. Those functions use explicitly qualified schema names. Every database operation inside the callback must use that executor; calling the default database adapters would use another connection. Individual statements are not retried inside a transaction. Errors propagate to roll back the whole transaction.

This requires the existing single-database schema layout, with no new schema migration. The legacy SQLite test path retains independent writes and does not provide cross-schema atomicity. Existing historical discrepancies are not repaired by enabling transactions.

## Port submission

`postPortVideo.ts` rejects an unavailable or non-array upstream segment response before writing a binding. A valid empty array still permits a binding without segments. New public/private bindings and their imported public/private segment records share one PostgreSQL transaction; any insert failure rolls back the four groups and returns an error.

External lookups and row preparation happen before the transaction. Binding and segment caches are invalidated after commit; cache failure does not turn a committed submission into an HTTP failure. Video metadata and confirmed outdated-binding cleanup remain independent. Duplicate-binding votes retain their behavior after a successful upstream lookup; upstream failure now rejects even an exact duplicate before it can vote. Existing incomplete bindings are not automatically repaired. Port voting and port refresh transactions remain separate work.

## Video duration

Only the official video API can confirm that a video duration changed. A client duration may determine the stored precision or request a fresh lookup, but it cannot by itself hide old segments.

A confirmed duration change is independent of the new submission result: old segments and category locks stay invalidated even if the submitted segment later receives a 4xx response.

Segment shift accepts an optional cid. If stored segments contain multiple cids, the caller must specify one; writes and cache invalidation then affect the requested page. A zero start time is valid. Purge-all and category locks retain their existing video-wide meaning.

Port refresh compares the official duration for its bound cid and does not hide segments on other pages. Binding lookup accepts an optional cid; the legacy lookup without cid still returns one binding. New port UUIDs include cid. The legacy cid repair job assigns multi-page rows only when their stored duration matches one page uniquely; ambiguous rows stay unassigned. Full-video labels and rows with unknown duration are not hidden merely because their duration differs.

Shadow ownership lookups include cid for records that have it. Private rows with an empty or missing cid retain the legacy video/time lookup for compatibility.

Category locks remain video-wide, so a confirmed page duration change still clears the video-level locks. Changing that requires a separate schema and API decision.

## Testing

API tests cover transport contracts and complete workflows. Pure policy modules should be tested without Express or database setup. Tests that simulate data-source failures mock repository or cache boundaries instead of matching SQL strings.

`segmentTransactions.ts` runs only on PostgreSQL. It injects SQL failures after real writes to check rollback, retries, VIP approval, category baselines and batch submissions. It also verifies row-lock waits without Redis locking, concurrent votes, CID isolation and cache invalidation after commit.

`portSubmissionTransactions.ts` covers upstream failure, valid empty lists, initial vote/VIP defaults, CID isolation and cache failure after commit. PostgreSQL triggers inject failures into each of the four insert groups to verify rollback and a successful retry.
