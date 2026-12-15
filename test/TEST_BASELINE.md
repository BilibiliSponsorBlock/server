# Test baseline

The backend and its tests use Go. TypeScript is limited to the `web/` frontend. The former TypeScript backend, Mocha/ts-node runner, in-process mocks and Node compatibility harness have been removed; their historical test counts do not describe the current suite.

## Running the suite

From the repository root:

```sh
# Native tests and CLI checks that need no PostgreSQL or Redis
make test-go
```

`make test-go` runs `go test -race -count=1 ./cmd/... ./internal/... ./test/...`. Race detection requires CGO and a supported C compiler; without that toolchain, `go test ./cmd/... ./internal/... ./test/...` still runs the non-race suite. Tests requiring PostgreSQL or Redis skip unless `BSB_GO_TEST=1` is set. The CLI tests build and launch a Go executable without requiring Node.js.

For full integration checks, prepare disposable loopback PostgreSQL and Redis, then follow [Go test setup](../doc/Go-Server.md#隔离测试):

```sh
make web
export BSB_GO_TEST=1
export postgres_host=127.0.0.1 postgres_port=55439 postgres_db=bsb_test_go
export redis_socket_host=127.0.0.1 redis_socket_port=56443
make check-go
```

The ports above are examples for dedicated test services. `config/ci.json5` supplies annotated defaults; `postgres_user` and `postgres_password` can override its test credentials. Configuration must point to loopback IPs and a `bsb_test_*` database. PostgreSQL credentials need database creation permission. Native fixtures create separate test databases and use Redis DB 9 when needed. The black-box fixture creates a unique `bsb_test_http_*` database and drops it during cleanup. It requires an empty, reserved Redis DB 11, configurable with `BSB_TEST_REDIS_DB`, and cleans up its reserved test data. Use a dedicated Redis instance.

`make check-go` builds the server, verifies Go modules, runs `go vet`, and runs the Go suite with race detection. Black-box HTTP integration requires a real prebuilt `web/dist`, copies it into a temporary working directory, and never invokes npm itself. `make web` installs only `web/` dependencies and builds the frontend; Node.js 26 or newer is needed for that step. There is no root npm project.

Use Go's `-run` for focused tests, for example:

```sh
go test ./internal/server -run '^TestInstallPage$' -count=1
go test ./test -run '^TestCLIConfiguration$' -count=1
go test -race ./test -run '^TestGoHTTP$' -count=1
```

The last command needs the full integration environment above. `BSB_TEST_BINARY` can supply an existing server executable; otherwise `test/` builds one in a temporary directory. Large backfill tests additionally require `BSB_GO_SCALE=1` and a suitable timeout, as shown in the Go setup guide.

## Current coverage

| Area | Go tests and scope |
| --- | --- |
| Configuration | `internal/server/config_test.go` checks JSON5 parsing, invalid input, default-path selection and configuration examples. `server_test.go` checks defaults and schema/protocol expectations. |
| Submission and selection policies | `submission_test.go` checks malformed inputs, decimal and CID boundaries, query filters, coverage calculations and user-agent handling. `selection_test.go` checks competing owners and bounded reputation queries. |
| Process and HTTP contracts | `test/process_test.go` checks CLI help, configuration failures and healthcheck exit status. `test/http_test.go` exercises a real Go process over TCP: initialization, readiness, routes, submissions and reads, filters, ETags, votes, users, permissions, locks, warnings/bans, persistence and new submissions after restart. |
| Website hosting | `web_test.go` checks `/install` with temporary files. Black-box HTTP tests use the real frontend build to check SPA routes, resources, HEAD, unknown paths and private-file boundaries. |
| Cache and identity | `cache_test.go` checks expiry/eviction, concurrent cache reads, invalidation during a load, failure recovery, hashing, TTL selection and local rate-limit concurrency. `readers_test.go` checks binary LZ4 frames, invalid cache values, invalidation and replica routing. |
| API workflows | `service_test.go` covers native reads, submissions, ordinary/category votes, category locks and extension release publication. `server_test.go` checks submitter-only visibility, cache invalidation and controlled upstream adapters. |
| Usage and statistics | `TestViewRollups` checks concurrent view reports and agreement between raw and rolled-up panels. `TestMidnightRollback` checks Shanghai midnight and failed-write rollback. `rollup_test.go` covers backfill, recovery, busy instances and changed-day refresh; `integration_test.go` covers Redis ranking and large-page boundaries. |
| CID migration | `TestPreviewBoundaries` uses synthetic RGB previews for match/source/duration checks. `TestCIDReport` uses local metadata and cached previews to check authorization, successful migration, idempotence and public/private CID updates. |
| Mirror protocol | `identity_test.go` checks persisted identities, an RFC 8032 signature vector, signed request fields, tampering and authorization windows. `mirror_test.go` uses Go services with local TLS for snapshot initialization, forwarding, replay deduplication/conflicts, incremental sync, revocation, promotion boundaries and transaction rollback. `TestSnapshots` checks snapshot restore. |
| Backups and external services | `backup_test.go` checks encrypted backups and managed retention. `service_client_test.go` checks configured HTTPS destinations and controlled integrations. PostgreSQL backup tools must be available for the relevant integration tests. |
| Database schema | `db_test.go` covers fresh initialization, restart, version rejection and preservation of part titles when upgrading public 47 to 48. Mirror tests cover the renamed field in snapshots and incremental updates. |

Files without a directory prefix in this table are under `internal/server/`. External API behavior is exercised with local HTTP/TLS fixtures or controlled transports; the standard suite does not require live Bilibili, SponsorBlock, GitHub or CDN requests.

## Migration boundaries

The Go suite replaces the old runner with native behavior and process tests. It is not a one-for-one translation of every old assertion. In particular:

- The former segment/port transaction suites' complete matrix of injected insert failures, retries, lock waits, multipart isolation and concurrent votes is not established by the general read/write workflows alone.
- CID crop variants, all semantic boundaries, partial migration, candidate changes, lease expiry and disk-cache failure/permission combinations are not all represented by the current core migration tests.
- The old contribution/web-statistics suites' full date-coverage, null-versus-zero, per-user isolation and cache-error matrices are not implied by rollup and ranking coverage.
- Node-to-Go runtime interoperability is no longer tested by launching Node. Go protocol tests and fixed vectors cover the retained format; real deployments still need matching protocol/schema versions.
- The previous Node load benchmarks and mirror rehearsals are not current test entry points. Native mirror tests cover selected v3 workflows, and do not certify every offline/restart/authentication scenario or production networking.

When extending these areas, add the missing behavioral regression to Go tests and record the checks actually run. A skipped integration suite is not a successful database, Redis or process-integration validation. Dated validation below applies only to that local run; later changes need fresh checks.

## Go migration validation — 2026-12-15

Local validation used Go 1.26.0 on Windows, a newly initialized PostgreSQL 18.6 cluster and a separate Memurai instance bound to loopback. No production services or data were used.

- `go mod verify`, `go vet ./cmd/... ./internal/... ./test/...`, `go build ./cmd/...` and `git diff --check` passed.
- `npm --prefix web run build` passed using only frontend dependencies.
- With the isolated integration environment enabled, `go test -json ./cmd/... ./internal/... ./test/... -skip '^TestGoHTTP/frontend$' -count=1 -timeout 10m` passed: 267 test/subtest pass events, no failures. The optional large backfill case and the Windows signal helper's normal standalone invocation skipped. The frontend subtest was explicitly excluded from this final command.
- A full HTTP run retained all frontend assertions. Exact SPA byte equality failed because local AdGuard injected two `local.adguard.org` script tags into responses. API, assets, HEAD, private-file protection, restart and graceful shutdown checks passed. The byte-integrity assertions remain enabled in CI; no machine filtering settings were changed.
- The JSON5 default-value test now isolates `postgres_db` from integration environment overrides. Functional test Redis reads use a 3-second timeout to avoid local scheduling failures; production defaults remain unchanged.
- The Go database tool completed a separate synthetic merge, duplicate-merge refusal, rollback and table/sequence verification rehearsal.
- Linux amd64 test-package cross-compilation passed. Linux execution and race detection were not validated locally: this Windows environment has CGO disabled and no C compiler. CI retains `make check-go` with `-race` and the frontend subtest enabled.

## Historical results

The former TypeScript suite recorded `844 passing`, `0 pending`, `0 failing` on an earlier PostgreSQL 16 + Redis run. A later Windows run on 2026-12-05 used Node 24.13.0, PostgreSQL 18.6 and isolated Memurai: `1177 passing`, `1 failing`. That failure was a POSIX `0600` permission assertion unsupported by Windows; TypeScript and ESLint checks passed at the time. These results are retained as history only and cannot be compared directly to the number of Go tests or used to validate this migration.

Legacy routes, Discord integration and DeArrow tables had already been removed before the Go-only test migration; their obsolete tests are not restoration targets.
