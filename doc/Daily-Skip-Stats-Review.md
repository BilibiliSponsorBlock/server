# Daily skip collection: local review and load test

This is a historical review from 2026-10-29. Its test counts and load results describe that run, not validation of the current PostgreSQL-only implementation.

## Review result

One issue was found and fixed: the new collector uses `Postgres.transaction`, which previously bypassed `activePostgresRequests` and query timing. Moving view reports from `prepare` to this path would undercount load and weaken the existing `highLoad()` signal. Transactions now count from pool acquisition through commit/rollback, record successful or failed elapsed time, and release the active count even when acquiring a connection fails. SQLite connection code was unchanged at the time of this review; SQLite support has since been removed.

Regression tests cover commit, rollback, and pool-acquisition failure. The full PostgreSQL suite passes with 1,136 tests; TypeScript and ESLint pass. No further blocking issue was found in this local review.

The review checked migration v15 → v16 and restart behavior, primary-connection atomicity, conflict-safe increments, Beijing date boundaries, metadata snapshots, preserved unknown-ID responses, and exclusion from the repository's explicit replication/export lists. This does not verify production publication settings.

Known boundaries remain: repeated HTTP reports count repeatedly; hidden/downvoted segments retain the existing acceptance policy; a delayed transaction can finish on a later day; `updated_at` is not a commit cursor; and there is no expiry or rollup job yet. The shared transaction helper still relies on database-configured timeouts rather than the `prepare` promise timeout, so stalled database connections were not validated by this throughput test.

## Method

Run completed: 2026-10-29T13:23:53.022Z. PostgreSQL 16.15 container limited to 2 CPU and 1 GiB; fsync and synchronous_commit enabled; shared_buffers 128 MiB; primary pool size 10. Node v22.23.1 and the load generator ran in one host process, outside the database resource quota.

Used 450,000 synthetic segment rows and 600,000 historical daily rows. A minimal Express HTTP harness calls the actual compiled daily handler. The baseline uses the original SQL UPDATE through the actual adapter. Both use JSON requests and HTTP keep-alive. Tests exclude production proxies, network distance, Redis, replication and unrelated middleware/API contention. The active distributed working set is 1,000 segments; the hot set is one segment. Results mainly measure warm updates, not mass first-time daily inserts or a whole-table random workload.

Each closed-loop case sends 2,000 requests at concurrency 1, 10, 50 or 100. Baseline and daily modes alternate across three repetitions. Reported throughput and percentiles are medians of the three run-level measurements, not percentiles pooled across runs. The sustained case targets 100 requests/second for 60 seconds; its latency includes send-scheduling delay.

## Results

| Workload | Concurrency | Baseline req/s | Daily req/s | Baseline P95 ms | Daily P95 ms | Daily P99 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| spread | 1 | 359.3 | 300.6 | 3.22 | 3.83 | 4.84 |
| spread | 10 | 2232.3 | 1790.8 | 5.41 | 7.76 | 8.99 |
| spread | 50 | 2176.7 | 2105.8 | 25.27 | 28.81 | 33.94 |
| spread | 100 | 2251.9 | 2082.3 | 48.02 | 55.85 | 60.59 |
| hot | 1 | 351.2 | 283.1 | 3.74 | 4.43 | 6.23 |
| hot | 10 | 436.9 | 347.9 | 61.72 | 74.08 | 105.69 |
| hot | 50 | 437.2 | 335.4 | 152.82 | 197.14 | 225.11 |
| hot | 100 | 447.8 | 344.1 | 262.31 | 337.61 | 369.43 |

Formal cases sent 102,000 requests, excluding 1,000 warm-up requests. HTTP errors: 0; per-segment view/daily-count/saved-time mismatches: 0. Checks compare each participating segment before and after each run; daily savings must equal the accepted skip increment × 60,000 ms. Historical days are outside the update key.

Sustained hot case: 6,000 successes in 59.99 seconds, 100.0 req/s, P95 4.38 ms and P99 5.42 ms.

At concurrency 100, daily collection reduced distributed throughput by 7.5% and hot throughput by 23.2% in this environment. Same-segment updates serialize on the source row, so higher client concurrency increases queueing without proportional throughput gains.

This demonstrates correct operation at 100 concurrent clients and the tested sustained rate on this local harness. It does not establish maximum supported concurrency or production capacity. Before release, confirm live connection-pool sizes, database timeouts, replication/WAL headroom, and endpoint latency under representative mixed traffic.

WAL deltas and relation sizes are retained in the raw JSON. WAL measurements include background database activity and should not be treated as fixed bytes per skip or as an annual storage estimate.

## Reproduction and artifacts

Use the repository root in an isolated local environment. Start a fresh PostgreSQL container with the same limits and test-only credentials, mapping loopback port 55436, then run:

```sh
npm ci
npm run tsc
node scripts/benchmark-daily-skips.cjs
```

The script forces a loopback host and creates a fresh `bsb_test_daily_bench_*` database. It does not drop existing databases. `BENCH_PG_PORT`, `BENCH_REQUESTS` and `BENCH_REPETITIONS` can change the local port or closed-loop sampling. Remove only the dedicated test container after the run.

Local artifacts are under `working/load-review/`: `results.json` contains every formal run and environment settings; `summary.json` aggregates them; `report.html` displays charts; `benchmark.log`, `postgres-regression.log`, `build.log` and `lint.log` retain verification output. `preliminary-results.json` belongs to an interrupted pre-fix run and is excluded from this report.

No application deployment or production load test was performed.
