# Test Baseline

Current goal: preserve segment API behavior while covering extracted services, multi-part video boundaries and failure paths.

## Current baseline

- The default suite uses PostgreSQL and Redis. Go and TypeScript tests share the annotated JSON5 configuration in `config/ci.json5`, targeting the isolated `bsb_test_ci` database; `TEST_POSTGRES=1` remains a compatible way to select the same configuration.
- Before initialization, the runner requires test mode, PostgreSQL enabled, and a database named `bsb_test_*`, then drops that database. Use only dedicated test services and credentials with database creation permissions.
- Historical full PostgreSQL 16 + Redis result: `844 passing`, `0 pending`, `0 failing`. This is a previous baseline, not a validation result for the current suite.
- PostgreSQL transaction, cross-schema rollback, concurrency, and migration-startup cases run unconditionally.
- PostgreSQL-only validation on 2026-12-05: Node 24.13.0, PostgreSQL 18.6, and an isolated Memurai (Redis-compatible) instance on Windows; `1177 passing`, `1 failing`. The only failure is the unchanged POSIX `0600` file-mode assertion in `cidDiskCache.ts`, which does not hold on Windows. Source and test TypeScript checks and ESLint error checks passed. Linux / Node 22 / PostgreSQL 16 validation remains to be run.
- Multi-part regressions cover cid scope, UUID boundaries, labels, port refresh, legacy cid repair, category vote locking and cache invalidation after partial writes.
- No test case file is excluded by the test runner.
- Re-run TypeScript compilation and ESLint when changing the suite; historical results do not validate the current checkout.
- The runner supports `TEST_FILE=<case file>` for focused runs.
- Redis is enabled in `config/ci.json5`; ETag, cache, lock, status, hash-cache, and TempVIP tests run in the default suite.
- Route tests use a current `getVideoDetails` fixture with `cid`; the direct Bilibili API suite still verifies the real API.
- Submit helpers live under `test/utils`; test case files no longer import `postSkipSegments.ts` for helpers.

## Removed obsolete tests

- Deleted legacy-route tests for `oldGetSponsorTime`, `oldSubmitSponsorTimes`, branding, verify-token, and token utilities because those routes/utilities no longer exist.
- Deleted Discord-specific cases because Discord integration is out of scope.
- Removed DeArrow title/thumbnail fixtures and assertions because schema upgrade 42 removed those tables.

## Migrated suites

- `getUserInfo.ts` and `shadowBanUser.ts` now use the current segment, warning, ban, and user schema.
- `voteOnSponsorTime.ts` now mocks the current `getVideoDetails` path and supplies the current `cid` fixture column; all 51 vote cases run.
- Username route tests exercise local validation, persistence, change logs, administrator locking and private-ID protection without an external review service.

## External integration notes

- The direct Bilibili API cases still require network access.
