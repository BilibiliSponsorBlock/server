# Web statistics API

The primary uses [local statistics rollups](Statistics-Runtime.md) after backfill. While enabled rollups are initializing or stale, cache misses use the bounded fallback described below. Source-table queries remain available for deployments that explicitly disable rollups. Mirrors proxy the public results within the same cache window.

These public endpoints expose the website's community statistics without user credentials.

## `GET /api/overview`

The response is versioned and contains `generatedAt`, lifetime `totals`, collection metadata, a fourteen day Beijing calendar, and category counts. The example abbreviates `history`; a real response always contains fourteen entries:

```json
{
  "apiVersion": 1,
  "generatedAt": "2026-11-20T03:00:00.000Z",
  "totals": { "contributors": 12, "segments": 345, "videos": 290, "skips": 9000, "savedMs": 360000000 },
  "collection": { "enabled": true, "startedAt": "2026-11-01T00:00:00.000Z" },
  "history": [{ "date": "2026-11-07", "submissions": 4, "skips": null, "savedMs": null }],
  "categories": [{ "category": "sponsor", "segments": 200 }]
}
```

`totals` and `categories` use existing public segments that are valid for public statistics: `hidden = 0`, `shadowHidden = 0`, and `votes > -2`. They use `service = 'YouTube'`, the service identifier used by the existing Bilibili statistics endpoints, and exclude future submissions. `videos` counts distinct `videoID` values, not separate CIDs. Deleted or archived segments are not reconstructed, so these totals can decrease following moderation or deletion.

Contributors and leaderboard rows are restricted to lowercase hexadecimal 64 character public IDs; internal IDs such as `PORT` are excluded from user counts and rankings. Valid imported segments still contribute to overview segment, video, category and impact totals. `segments` and `submissions` count valid submitted segments of all action types, while `skips` and `savedMs` count only `actionType = 'skip'`. Saved time uses nonnegative `views` multiplied by the nonnegative segment duration, capped by `maxRewardTimePerSegmentInSeconds` (600 seconds if not finite). Duration is rounded to integer milliseconds per skip, matching the daily collector. All returned counts are JSON numbers; `savedMs` is milliseconds, not seconds or minutes. Categories are ordered by count descending, then category ascending.

`history` always contains the most recent fourteen Beijing dates, including today, ordered oldest first. Submission counts come from the same public segment population and may be zero. Daily impact reads `private.segment_daily_stats` and joins the current valid segment and its matching owner and service; deleted, hidden, downvoted, owner-mismatched and non-skip segments contribute no daily impact.

Daily `skips` and `savedMs` are `null` unless collection configuration is valid, the date begins on or after collection started, and a daily skip record exists with `updated_at` between the collection start and snapshot time. The initial partial collection day is always `null`; an exact Beijing-midnight start permits that date. A date with no trustworthy daily row is `null`, even when collection is configured. A collected date whose recorded segments are now all excluded returns zero. Today's non-null values describe the observations so far. Daily `savedMs` retains the stored collection-time duration cap and does not recompute historical events using today's cap.

There is no daily coverage or uptime ledger in the existing schema. Non-null daily values are observed counts, not proof of uninterrupted collection; absence cannot establish a zero day. `collection.enabled` indicates effective availability: `enabled === true`, a valid explicit-timezone `collectionStartedAt` no later than now, and read-only mode disabled. Otherwise `collection` is `{ "enabled": false, "startedAt": null }`, all daily impact fields are `null`, and the public lifetime and submission statistics remain available. Enabling collection never backfills missed days.

## `GET /api/leaderboard`

Query parameters:

- `sort`: `submissions` (default), `saved`, or `skips`
- `page`: positive integer, default `1`, maximum `10000`
- `limit`: integer from `1` through `50`, default `20`

Example:

```json
{
  "apiVersion": 1,
  "generatedAt": "2026-11-20T03:00:00.000Z",
  "sort": "saved",
  "rows": [{
    "rank": 1,
    "publicUserID": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "userName": "Example",
    "submissions": 20,
    "skips": 5000,
    "savedMs": 300000000
  }],
  "pagination": { "page": 1, "limit": 20, "total": 12, "totalPages": 1 }
}
```

All sorting is descending by the selected metric and then ascending by `publicUserID`, so ties are stable. `rank` is the one-based rank in the complete result set and remains stable across pages within one snapshot. `saved` orders by `savedMs`. Blank or missing usernames fall back to the public ID. Pagination beyond the last page returns `rows: []` with the actual total; an empty ranking has `totalPages: 0`.

Invalid, repeated, array, fractional, zero, negative, or over-limit parameters return HTTP 400 with `{ "error": "invalid_leaderboard_query" }` and `Cache-Control: no-store`. Integers must use decimal digits without leading zeroes or whitespace. Both endpoints ignore unrelated query parameters and never use a supplied identity to personalize statistics.

Both endpoints use fixed five-minute windows. With production rollups enabled, overview reads counts, categories and dates independently of the leaderboard. It does not materialize contributor lists. Each endpoint can have its own generation time. Other modes share a server snapshot. Redis sorted sets are built lazily per immutable snapshot, category and metric. An unavailable Redis falls back to sorting the requested list locally. The public aggregate computes user/category totals once, derives contributor/category/global summaries from them, and performs distinct-video counting only for the global total. Recent submission dates reuse the eligible rows; daily impact adds one bounded date query when enabled. Reads normally run in a PostgreSQL repeatable-read, read-only transaction, with a ten-second statement timeout. In a read-only deployment the database wrapper disallows transactions; the service executes its single public aggregation statement directly and keeps daily collection disabled. Each snapshot has one in-flight refresh across categories, pages and window boundaries, and new calculations are rejected when the database pool is saturated. Invalidation does not free the admission slot until the old work settles, and obsolete results cannot become the next cache. Memory scales with contributor/category summaries and ranking references, not requested pages.

HTTP cache headers use the existing `setContributionCacheHeaders`: browser max-age is at most sixty seconds, shared-cache max-age at most three hundred seconds, and both expire at the original snapshot window boundary. Redis misses or ordinary Redis failures fall back to the guarded database calculation. A failed refresh starts a sixty-second cooldown for that snapshot. A pending rollup uses a five-second retry interval instead. Only the actual failed refresh logs a warning. During refresh failure or cooldown, a compatible last-good snapshot may be returned for at most thirty minutes from its original `generatedAt`, with `Cache-Control: no-store`. Repeated failures never extend that bound. Invalidation and incompatible collection/cap/read-only settings prevent fallback to old data. Without a usable snapshot, responses remain HTTP 503 with the existing `{ "error": "web_stats_temporarily_unavailable" }` body and `Retry-After` set to the remaining cooldown; errors never become fabricated zero statistics. Fresh and stale snapshots retain their original timestamp and expiry. These coordination limits are per process, not a distributed lock across multiple servers.

The exported handlers are `getOverview` and `getLeaderboard`. Route registration belongs to the application integration. Regression coverage is in `test/cases/webStatistics.ts`; it uses the project's isolated PostgreSQL test runner and independent fixture tables without external API requests.