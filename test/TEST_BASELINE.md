# Test Baseline

Current goal: preserve segment API behavior while covering extracted services, multi-part video boundaries and failure paths.

## Current baseline

- Latest full SQLite + Redis run: `844 passing`, `0 pending`, `0 failing`.
- Latest full PostgreSQL 16 + Redis run: `844 passing`, `0 pending`, `0 failing`.
- Multi-part regressions cover cid scope, UUID boundaries, labels, port refresh, legacy cid repair, category vote locking and cache invalidation after partial writes.
- No test case file is excluded by the test runner.
- TypeScript compilation and ESLint complete with no errors; two existing unused-import warnings remain.
- The runner supports `TEST_FILE=<case file>` for focused runs.
- Redis is enabled in `config/test.json`; ETag, cache, lock, status, hash-cache, and TempVIP tests run in the default suite.
- Route tests use a current `getVideoDetails` fixture with `cid`; the direct Bilibili API suite still verifies the real API.
- Submit helpers live under `test/utils`; test case files no longer import `postSkipSegments.ts` for helpers.

## Removed obsolete tests

- Deleted legacy-route tests for `oldGetSponsorTime`, `oldSubmitSponsorTimes`, branding, verify-token, and token utilities because those routes/utilities no longer exist.
- Deleted Discord-specific cases because Discord integration is out of scope.
- Removed DeArrow title/thumbnail fixtures and assertions because schema upgrade 42 removed those tables.

## Migrated suites

- `getUserInfo.ts` and `shadowBanUser.ts` now use the current segment, warning, ban, and user schema.
- `voteOnSponsorTime.ts` now mocks the current `getVideoDetails` path and supplies the current `cid` fixture column; all 51 vote cases run.
- Username route tests stub moderation for deterministic behavior; the API adapter has separate OpenAI-compatible SSE contract tests.

## External integration notes

- The configured OpenAI-compatible endpoint can be checked explicitly with:

  ```powershell
  $env:TEST_FILE='UsernameModerationApi.ts'
  $env:TEST_USERNAME_MODERATION_INTEGRATION='1'
  npm test
  ```

  It is not registered in the default suite because the remote service has intermittently returned HTTP 502.
- The direct Bilibili API cases still require network access.
- Missing Ali ContentModeration credentials currently produce a startup log message in test mode, but do not fail the suite.
