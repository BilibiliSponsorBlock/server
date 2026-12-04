# Contribution dashboard API

`GET /api/contributionStats?publicUserID=<64 lowercase hex characters>&year=2026`

Primary only. Enable explicitly with `contributionStats.enabled=true` and an ISO `contributionStats.collectionStartedAt` timestamp describing the actual beginning of continuous collection. Defaults are disabled/null. Missing configuration and read-only/mirror roles return 503, not fabricated zeroes. Do not set the timestamp to an earlier date to manufacture history.

The versioned response (`apiVersion: 1`) contains `todaySubmissions` independently of the selected calendar year, a year of sparse submission counts, 90 calendar days of skips and saved milliseconds, and seven days of category totals. Dates use Asia/Shanghai. `generatedAt` is the snapshot generation time; `today`, `detailStart`, `collectionStartedAt`, `submissionBasis` and daily `status` describe coverage. Before collection starts, values are null. The first date and today are partial. Missing rows inside configured coverage are zero. The requested public-user dashboard also returns `topSegments.bySkips` and `topSegments.bySavedMs`: separately ranked seven-day Top 10 lists. Each includes UUID, video ID, CID, current segment range/category and period skip/saved-ms totals. Stored videoInfo metadata supplies the title and part number in one bounded lookup; missing metadata returns null, never an assumed first part. Viewer identity and private user tokens are never returned.

Submissions count existing Bilibili rows by timeSubmitted, using the popup eligibility rules for segmentCount. Deleted submissions cannot be reconstructed. Daily impact comes from skip-action collection snapshots, so deleting or editing a segment does not erase earlier impact. These measures must not be reconciled by subtracting legacy lifetime totals.

## Query and cache strategy

The Bilibili deployment stores segments with the legacy service value `YouTube`. All submission, impact and ranking queries use that value; fixtures now match production. Private migration 17 adds a contributor/service/date index. The API reads one selected submission year and at most 90 impact days using indexed per-user ranges. PostgreSQL uses a repeatable-read, read-only transaction and a three-second statement timeout. The seven-day candidate aggregate is computed once; two window rankings return the union of both Top 10 lists, at most twenty rows.

Cache the complete response on demand through the existing `QueryCacher.get` and Redis wrapper. There is no dashboard-specific LRU, refresh worker, distributed lock, stale-response queue or daily full-user warmup. Redis-disabled environments still serve bounded database reads. Redis read failures follow the existing QueryCacher fallback; overload errors do not bypass safeguards.

Keys include version, legacy service, public user ID, requested year, the five-minute time window and the collection-start timestamp. A new window forces a new key, including at Beijing midnight. Entries expire at the end of the window. This also bounds the age of the Redis wrapper's existing process cache. All displayed values, including visibility-filtered rankings, can lag until the next window; this first version does not add per-vote/deletion purge fanout.

Requests for the same key share one in-flight promise per process. At most four database computations run per process; cache hits do not consume those slots. The pending map is capped at 256. The route uses the shared proxy-aware rateLimitMiddleware with its own Redis prefix and a 60 requests/minute/IP limit. For this read-only route only, a rate-limit store error permits fallback; the database admission guard remains active. Other routes retain their existing fail-closed behavior. Overload and query failure return 503 with Retry-After; no error results are cached. Client refresh does not bypass Redis.

Successful responses use the existing `cloudflareCache.ts` header helper:

- `Cache-Control: public, max-age=min(60, remaining), s-maxage=remaining`
- `Cloudflare-CDN-Cache-Control: public, max-age=remaining, must-revalidate`

Here remaining is the number of seconds until the original five-minute window ends, calculated after the query. It is not reset to 300 on a cache hit. Browser and edge caches therefore cannot add another full window to old data. If a query crosses the boundary, return its result with no-store. Validation errors, unavailable configuration, 429 and 503 responses receive both no-store headers. The route bypasses the unrelated segment ETag middleware.

This is not the long-term aggregation and retention worker. No rows are deleted. Before retention is enabled, publish durable per-user daily aggregates and prove those survive source expiry. Keep private segment details excluded from bulk public exports/replication. The mirror Nginx example now routes GET/HEAD contributionStats to primary. Applying it to the actual mirror remains part of deployment.

## Cloudflare rule extension (not applied to production)

Extend the existing public API Cache Rule, or add a path-specific rule for GET/HEAD `/api/contributionStats`:

1. Mark this route eligible for cache. JSON is not cached by Cloudflare by default.
2. Respect origin cache-control / Cloudflare-CDN-Cache-Control. Do not force an edge TTL or stale serving that overrides the response headers.
3. Keep the full query string in the cache key, especially `publicUserID` and `year`. Do not use Ignore Query String or a path-only key. Redis normalizes absent year to the current year; edge entries for absent/explicit year may be separate, which is harmless.
4. Respect browser Cache-Control. Do not override no-store for validation, rate-limit, or unavailable responses.
5. On deployment, verify CF-Cache-Status/Age on repeated requests, compare two different public IDs and years, verify 400/503 are not cached, and verify a new Beijing day is not served from yesterday's cache.

No new Worker, KV store, purge token or credential is needed. These instructions extend existing rule behavior; response headers alone do not prove the live CF rule matches this route.

References: [Cloudflare default behavior](https://developers.cloudflare.com/cache/concepts/default-cache-behavior/), [cache keys](https://developers.cloudflare.com/cache/how-to/cache-keys/), [cache-control](https://developers.cloudflare.com/cache/concepts/cache-control/).

## Local demo

Use an isolated local PostgreSQL database, not production:

```sh
docker run -d --name bsb-contributions-dev-pg \
  -p 127.0.0.1:55440:5432 --memory=512m \
  -e POSTGRES_USER=contributions -e POSTGRES_PASSWORD=local-contributions-only \
  -e POSTGRES_DB=contributions postgres:16.15-bookworm
docker run -d --name bsb-contributions-dev-redis \
  -p 127.0.0.1:56440:6379 redis:7.4.11-alpine \
  --save '' --appendonly no --maxmemory 64mb --maxmemory-policy allkeys-lru
node scripts/contributions-dev.cjs
```

The script uses the repository test configuration, disables crons and external webhooks, uses the dedicated loopback Redis on port 56440, and explicitly selects loopback PostgreSQL port 55440/database contributions. It seeds synthetic data and starts the normal API on port 58040. It does not load production credentials. The synthetic account is labeled “TIME · 本地演示”. The client test uses private test ID `00000000-0000-4000-8000-000000000001`; only its existing public hash reaches the statistics API.

The normal test runner supports `TEST_FILE=contributionStats.ts` for API tests. Use a separate disposable database for that runner because it resets test tables. Test cases cover Beijing midnight, null versus zero, partial dates, contributor isolation, bounded inputs, cache behavior and errors. Existing viewedVideoSponsorTime tests cover collection atomicity.

## Seven-day segment ranking

The window includes today and the previous six Beijing calendar dates, clamped to collection coverage. Aggregate all categories/dates of each segment UUID before ordering; sort ties by the other metric and then UUID for deterministic results. PostgreSQL joins current metadata, excludes deleted, hidden, shadow-hidden, low-vote (votes <= -2) and non-skip segments, then applies LIMIT 10. It also verifies current ownership and service. Daily impact excludes shadow-hidden segments in both the active and archive tables. SQLite CI combines its existing separate in-memory handles without changing connection behavior.

## Release checks

The feature remains disabled by default. A release must use the normal CI image workflow and satisfy all of these checks before enabling the extension entry for users:

- Verify migration 17 and the contributor/service/date index are valid. For a large populated table, the same named index may be created CONCURRENTLY before application restart; inspect `pg_index.indisvalid` before proceeding. Migration 17 uses IF NOT EXISTS and preserves all collected data. Do not treat an existing invalid index as success.
- Set contributionStats.enabled and a timezone-qualified, nonfuture collectionStartedAt from the actual collection rollout record. Do not infer an earlier start from lifetime counters. Keep the existing Redis disableOfflineQueue=true configuration so store failure rejects rather than waiting indefinitely.
- Apply the mirror primary routing rule and the CF rule extension above. Confirm the new endpoint on primary and mirror with the same public ID/year, and ensure another ID/year cannot hit the wrong edge response.
- Validate first-day partial coverage, an empty user, a heavy contributor, metadata missing a part number, both Top 10 orders, and HTTP error no-store headers against the deployed image.
- Observe origin readiness, core skip/query latency, DB pool waits and statistics 429/503 rates under natural traffic. Do not generate production skip reports as a load test.
- Roll back the application image or disable contributionStats if origin pressure is excessive. Keep schema 17 and all collected rows. Edge responses can remain visible only until their current five-minute deadline; explicitly purge the endpoint if immediate disappearance is required.

No seven-day deletion task is enabled. The existing-record submission calendar and estimated savings semantics are intentional and stated in the UI. Enabling source retention later requires durable user/day aggregates first.


## Community today API

`GET /api/communityStats` is a separate public, primary-only dashboard using the same feature gate and coverage validation. It accepts no identity or date selector. All visitors share a fixed five-minute Redis key, including coverage configuration; simultaneous misses are coalesced per process. At most one community calculation runs per process, with a full-pool admission check, read-only snapshot and three-second statement timeout. Errors are no-store, cache headers expire at the same window boundary, and midnight creates a new key. It uses a dedicated 60/minute/IP limiter. No new schema or SQLite connection changes are needed.

The versioned response contains today/timezone/generatedAt/collectionStartedAt, totals (skips, savedMs, contributors), topSaved (publicUserID, userName, skips, savedMs) topSubmissions (publicUserID, userName, submissions, videos), and topSegments (UUID, video/part metadata, category, segment range, skips and savedMs). User rankings are capped at five; topSegments contains the ten most skipped public segments today, ordered by skips, savedMs and UUID. Category snapshots are combined per segment before ranking, and videoInfo is joined only after limiting the PostgreSQL candidates to ten. Imported segments remain eligible for the segment ranking, but internal submitter IDs are excluded from user rankings. Saved-time ties use skips then public ID; submission ties use distinct video count then public ID. Names are read in one bounded lookup. No external video or user service is called.

Totals exclude active and archived shadow-hidden segments, while preserving other recorded skips including removed segments. Contributors counts owners with positive skip counts today. Public rankings filter current hidden, shadow-hidden and low-vote segments; saved ranking additionally checks skip action and ownership/service. The submission ranking counts retained current public submissions within today's Beijing midnight-to-snapshot range. No per-viewer identity is collected. No retention or deletion is introduced.

The mirror example routes this endpoint to primary, and the endpoint bypasses the segment ETag middleware. Deployment must additionally bypass inherited Nginx caches that ignore origin TTLs, and extend the existing CF eligibility rules while honoring no-store and the origin deadline. Neither live gateway nor CF configuration is changed by this local implementation.

## Lifetime and submission feedback

The personal response also contains lifetime (retained submission count, skip-eligible and used segment counts, cumulative skips, estimated savedMs and positively rated visible segments), ten recentSubmissions with current metadata and feedback, and historicalTopSegments for both sort orders. User/service indexes bound the reads; ranking is performed before limiting, and video metadata is fetched for at most thirty candidates. The response uses the existing five-minute cache and concurrency guard with a v7 key. No event table, schema migration, scheduled aggregation or deletion is added.

Lifetime skips and saved time follow the popup totals. Shadow-hidden segments earn no usage, skips or time, even for a banned contributor. Submission counts retain the popup eligibility rules. Recent submissions can still include their metadata. Reports received while a segment is shadow-hidden add neither views nor daily stats. Existing daily rows without surviving active or archived metadata retain their historical impact.


fullCollectionStart identifies the first complete Shanghai collection date. The API retains the existing ninety-point response for compatibility; the client begins its single-series chart on fullCollectionStart and treats later covered dates normally. Today and the submission calendar are collapsed by default, with daily highlight thresholds controlled in the extension model.
