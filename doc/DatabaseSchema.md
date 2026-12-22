# 数据库结构与每日跳过统计

[公共表](#公共表) · [私有表](#私有表) · [每日跳过统计](#每日跳过统计) · [历史压测](#附录历史压测)

`public` 和 `private` 是同一 PostgreSQL 数据库中的两个 schema。以下按用途列出主要表和字段，实际结构以 [SQL 初始化与迁移脚本](../databases/) 为准。镜像同步范围以[业务表白名单](../internal/server/tables.go)为准，不能仅凭 schema 判断是否分发。

## 公共表

[vipUsers](#vipusers) · [sponsorTimes](#sponsortimes) · [userNames](#usernames) · [categoryVotes](#categoryvotes) · [lockCategories](#lockcategories) · [warnings](#warnings) · [shadowBannedUsers](#shadowbannedusers) · [videoInfo](#videoinfo) · [cidMigrationLog](#cidmigrationlog) · [unlistedVideos](#unlistedvideos) · [config](#config) · [archivedSponsorTimes](#archivedsponsortimes)

### vipUsers
| Name | Type | |
| -- | :--: | -- |
| userID | TEXT | not null |

| index | field |
| -- | :--: |
| vipUsers_pkey | userID |

### sponsorTimes

| Name | Type | |
| -- | :--: | -- |
| videoID | TEXT | not null |
| startTime | REAL | not null |
| endTime | REAL | not null |
| votes | INTEGER | not null |
| locked | INTEGER | not null, default '0' |
| incorrectVotes | INTEGER | not null, default 1 |
| UUID | TEXT | not null, unique |
| userID | TEXT | not null |
| timeSubmitted | INTEGER | not null |
| views | INTEGER | not null |
| category | TEXT | not null, default 'sponsor' |
| actionType | TEXT | not null, default 'skip' |
| service | TEXT | not null, default 'YouTube' |
| videoDuration | INTEGER | not null, default '0' |
| hidden | INTEGER | not null, default '0' |
| reputation | REAL | not null, default '0' |
| shadowHidden | INTEGER | not null |
| hashedVideoID | TEXT | not null, default '', sha256 |
| userAgent | TEXT | not null, default '' |
| description | TEXT | not null, default '' |

| index | field |
| -- | :--: |
| sponsorTime_timeSubmitted | timeSubmitted |
| sponsorTime_userID | userID |
| sponsorTimes_pkey | UUID |
| sponsorTimes_hashedVideoID | hashedVideoID, category |
| sponsorTimes_videoID | videoID, service, category, timeSubmitted |

### userNames

| Name | Type | |
| -- | :--: | -- |
| userID | TEXT | not null |
| userName | TEXT | not null |
| locked | INTEGER | not nul, default '0' |

| index | field |
| -- | :--: |
| userNames_pkey | userID |

### categoryVotes

| Name | Type | |
| -- | :--: | -- |
| UUID | TEXT | not null |
| category | TEXT | not null |
| votes | INTEGER | not null, default 0 |

| index | field |
| -- | :--: |
| categoryVotes_UUID_public | UUID, category |

### lockCategories

| Name | Type | |
| -- | :--: | -- |
| videoID | TEXT | not null |
| userID | TEXT | not null |
| actionType | TEXT | not null, default 'skip' |
| category | TEXT | not null |
| hashedVideoID | TEXT | not null, default '' |
| reason | TEXT | not null, default '' |
| service | TEXT | not null, default 'YouTube' |

| index | field |
| -- | :--: |
| lockCategories_videoID | videoID, service, category |

### warnings

| Name | Type | |
| -- | :--: | -- |
| userID | TEXT | not null |
| issueTime | INTEGER | not null |
| issuerUserID | TEXT | not null |
| enabled | INTEGER | not null |
| reason | TEXT | not null, default '' |

| index | field |
| -- | :--: |
| warnings_index | userID |
| warnings_issueTime | issueTime |

### shadowBannedUsers

| Name | Type | |
| -- | :--: | -- |
| userID | TEXT | not null |

| index | field |
| -- | :--: |
| shadowBannedUsers_pkey | userID |

### videoInfo

[第 49 号迁移](../databases/_upgrade_sponsorTimes_49.sql)移除重复索引，保留主键和唯一性。[公开库迁移 50](../databases/_upgrade_sponsorTimes_50.sql) 调整索引，[私有库迁移 24](../databases/_upgrade_private_24.sql) 减少重复统计任务及镜像行比较。新库直接创建 `public 50` 和 `private 24`。已有 `public 47` 数据库通过[第 48 号迁移](../databases/_upgrade_sponsorTimes_48.sql)原地重命名分 P 标题列，保留原值。

| Name | Type | |
| -- | :--: | -- |
| videoID | TEXT | primary key with cid |
| cid | TEXT | primary key with videoID |
| channelID | TEXT | not null |
| title | TEXT | not null |
| part | NUMERIC | not null, default 0 |
| partTitle | TEXT | nullable |
| published | NUMERIC | not null |

| index | field |
| -- | :--: |
| videoInfo_videoID | videoID |
| videoInfo_channelID | channelID |

### cidMigrationLog

`public.cidMigrationLog` records successful CID migrations. A successful transaction updates the verified `sponsorTimes.cid` values and their private submission indexes, and inserts this log together. UUIDs, votes, views and hidden flags remain unchanged.

| Column | Type | Meaning |
| --- | --- | --- |
| `id` | TEXT PRIMARY KEY | Migration event UUID |
| `videoID`, `oldCid`, `newCid` | TEXT NOT NULL | BV and the source/destination CIDs |
| `migratedAt` | BIGINT NOT NULL | Event time in Unix milliseconds |
| `algorithm` | TEXT NOT NULL | Verification policy version |
| `duration` | REAL NOT NULL | Verified current video duration |
| `evidence` | TEXT NOT NULL | JSON comparison evidence, including original-source checks |
| `segments` | TEXT NOT NULL | JSON list of migrated UUIDs, original CIDs, ranges, categories, actions, durations and submission times |

Index: `cidMigrationLog_video_pair(videoID, oldCid, newCid, migratedAt)`. Failed checks and fingerprints use bounded local files with expiration; worker leases use expiring Redis keys. Playback queries do not read this table. See [the API contract](Segment-Architecture.md#cid-替换与片段迁移).

### unlistedVideos

| Name | Type | |
| -- | :--: | -- |
| videoID | TEXT | not null |
| year | TEXT | not null |
| views | TEXT | not null |
| channelID | TEXT | not null |
| timeSubmitted | INTEGER | not null |
| service | TEXT | not null, default 'YouTube' |

### config

| Name | Type | |
| -- | :--: | -- |
| key | TEXT | not null, unique |
| value | TEXT | not null |

### archivedSponsorTimes

| Name | Type | |
| -- | :--: | -- |
| videoID | TEXT | not null |
| startTime | REAL | not null |
| endTime | REAL | not null |
| votes | INTEGER | not null |
| locked | INTEGER | not null, default '0' |
| incorrectVotes | INTEGER | not null, default 1 |
| UUID | TEXT | not null, unique |
| userID | TEXT | not null |
| timeSubmitted | INTEGER | not null |
| views | INTEGER | not null |
| category | TEXT | not null, default 'sponsor' |
| actionType | TEXT | not null, default 'skip' |
| service | TEXT | not null, default 'YouTube' |
| videoDuration | INTEGER | not null, default '0' |
| hidden | INTEGER | not null, default '0' |
| reputation | REAL | not null, default '0' |
| shadowHidden | INTEGER | not null |
| hashedVideoID | TEXT | not null, default '', sha256 |
| userAgent | TEXT | not null, default '' |

## 私有表

[镜像复制表](#镜像复制表) · [segment_daily_stats](#segment_daily_stats) · [votes](#votes) · [private.categoryVotes](#privatecategoryvotes) · [private.sponsorTimes](#privatesponsortimes) · [private.config](#privateconfig) · [tempVipLog](#tempviplog) · [userNameLogs](#usernamelogs)

### private.admin_credentials

[管理端](Admin.md)按节点角色 `role` 与管理员 ID 哈希 `id_hash` 的联合主键保存随机盐 `salt`、Argon2id 密码哈希 `password_hash` 和创建时间 `created_at`。服务启动时检查并创建本地表。该表不参与镜像快照和增量复制，镜像恢复时保留本地记录。首次验证凭据和登录会话只存入 Redis。

### 管理端小时统计

`private.admin_traffic` 按节点和整点毫秒时间保存本地 API 请求计数及该小时首次采集时间，不记录 IP、请求参数或用户标识。`private.admin_vote_activity` 按小时和已哈希的用户 ID 汇总投票写入次数，供主站统计跨小时去重的活跃人数。两表启动时自动创建，每小时清理超过 7 天的小时记录。完整私有备份包含这两张表，镜像业务快照、恢复和增量复制均不涉及它们。详见[管理端统计口径](Admin.md#统计数据)。

### 镜像复制表

`private.mirror` stores `id`, `name`, token digest, `created_at`, enablement, public key,
public HTTPS URL, verification/heartbeat timestamps, service state and acknowledged cursor.
A pending invitation uses a temporary UUID, `enabled=false`, a unique token digest, a null public key and `status.invited=true`.
The first verified report atomically replaces the temporary UUID with the node UUID, stores the public key, enables the node and replaces the pending status. Only invitation tokens are accepted. The primary must revoke old credentials before enrolling the same node with a new invitation.
`mirror_capture`, `mirror_log` and `mirror_state` are local replication state. The primary retains published changes for `mirror.logDays` (default 7 days).

`mirror_operation_receipts` is replicated with business data so retries remain idempotent after promotion. `statistics_view_receipts` is local to the primary. The primary expires both by their respective `created_at` and `applied_at` timestamps after `mirror.receiptDays` (default and minimum 31 days). This does not expire daily statistics.

[Private migration 23](../databases/_upgrade_private_23.sql) adds receipt expiration indexes and drops `private.mirror_outbox` including all legacy rows. Back up the database and resolve any outstanding legacy requests before upgrading.

Credentials, node registration and online view receipts are excluded from mirror downloads.
See [Mirror protocol and operations](Mirror.md).

### segment_daily_stats

`private.segment_daily_stats` stores daily skip counts and is excluded from public exports. See [每日跳过统计](#每日跳过统计)
for counting, transaction and retention rules.

| Name | Type | Description |
| -- | -- | -- |
| stat_date | DATE | Server receipt date in Asia/Shanghai |
| service | TEXT | Service identifier |
| segment_uuid | TEXT | Existing segment UUID |
| contributor_public_id | TEXT | Stored segment owner; not a viewer ID |
| category | TEXT | Category at collection time |
| action_type | TEXT | Action at collection time |
| skip_count | BIGINT | Nonnegative accepted skip count |
| saved_ms | BIGINT | Nonnegative estimated saved milliseconds |
| updated_at | BIGINT | Latest receipt time in Unix milliseconds |

All columns are NOT NULL. The composite primary key is
`(stat_date, service, segment_uuid, category, action_type)`. No foreign key cascades
from the live segment table, and collection does not automatically expire rows.

### votes

| Name | Type | |
| -- | :--: | -- |
| UUID | TEXT | not null |
| userID | TEXT | not null |
| hashedIP | TEXT | not null |
| type | INTEGER | not null |
| originalVoteType | INTEGER | not null | # Since type was reused to also specify the number of votes removed when less than 0, this is being used for the actual type

| index | field |
| -- | :--: |
| votes_userID | UUID |

### private.categoryVotes

| Name | Type | |
| -- | :--: | -- |
| UUID | TEXT | not null |
| userID | TEXT | not null |
| hashedIP | TEXT | not null |
| category | TEXT | not null |
| timeSubmitted | INTEGER | not null |

| index | field |
| -- | :--: |
| categoryVotes_UUID | UUID, userID, hasedIP, category |

### private.sponsorTimes

| Name | Type | |
| -- | :--: | -- |
| videoID | TEXT | not null |
| hashedIP | TEXT | not null |
| timeSubmitted | INTEGER | not null |
| service | TEXT | not null, default 'YouTube' |

| index | field |
| -- | :--: |
| sponsorTimes_hashedIP | hashedIP |
| privateDB_sponsorTimes_videoID_v2 | videoID, service |

### private.config

| Name | Type | |
| -- | :--: | -- |
| key | TEXT | not null |
| value | TEXT | not null |

### tempVipLog
| Name | Type | |
| -- | :--: | -- |
| issuerUserID | TEXT | not null |
| targetUserID | TEXT | not null |
| enabled | BOOLEAN | not null |
| updatedAt | INTEGER | not null |

### userNameLogs

| Name | Type | |
| -- | :--: | -- |
| userID | TEXT | not null |
| newUserName | TEXT | not null |
| oldUserName | TEXT | not null |
| updatedByAdmin | BOOLEAN | not null |
| updatedAt | INTEGER | not null |

## 每日跳过统计

`GET` 和 `POST /api/viewedVideoSponsorTime` 沿用片段 UUID 上报格式，分别从查询参数或请求体读取。主站同时维护 `public.sponsorTimes.views` 和 [private.segment_daily_stats](#segment_daily_stats)。镜像只同步累计值的变化，不同步每日明细。队列容量、批处理频率和面板汇总见 [Go 服务端：计数与汇总](Go-Server.md#计数与汇总)。

### 计数规则

- 每次接受对已知片段的上报时，累计 `views` 加一。只有 `actionType=skip` 同时增加每日跳过次数和节省时间。`mute`、`full`、`poi` 只增加累计值。
- 按服务端收到请求时的上海日期分组。午夜前收到、午夜后提交的请求仍计入前一天。投稿者、分类、动作和时长取自数据库处理时的片段，不接受客户端提供的日期、投稿者或节省时间。
- 同一主键的上报累加到一行。`updated_at` 取组内最大的接收时间，不代表提交顺序。分类改变后新上报进入新分组，时长修改只影响后续上报。默认同一 UUID 的归属不变；若将来允许更换投稿者，必须单独处理历史归属。
- 隐藏或被点踩的片段沿用原有上报规则，不额外过滤或撤销历史贡献。删除片段不级联删除统计，按现有可见片段计算的合计可能不同。
- UUID 缺失、为空或非字符串时返回 400；未知 UUID 返回 200，不写入任何计数。接口没有唯一事件 ID，重复 HTTP 上报会重复计数。

每次跳过按存储的片段长度估算节省毫秒数。时长或奖励上限不是有限数时，计为零。

```text
round(max(0, min(endTime - startTime, maxRewardTimePerSegmentInSeconds)) * 1000)
```

### 事务与保留

主站批量处理上报。PostgreSQL 按 UUID 顺序锁定命中行，用 `UPDATE ... RETURNING` 更新累计值，并在同一事务、同一连接上合并写入每日分组。行锁和原子 upsert 防止并发丢计数。任一写入失败则两者回滚，计数成功须等待提交。队列已满时返回 503 和 `Retry-After`，进程崩溃可能丢失尚未提交的上报。

`private` 初始化时创建空表。不能用已有累计值倒推每日历史，也不把累计值记在升级当天。日期是主键首列，便于按日汇总。汇总应能按完整日期幂等重算，并考虑跨午夜的在途请求，不能只凭 `updated_at` 判断数据已经落齐。

每日表不记录观看者 ID、IP、客户端事件时间或逐次浏览日志，不得加入公开导出。应纳入私有备份并监控表大小。采集层不自动分区或过期，曾提出的 30 天保留期不是现行清理策略；清理前必须确认汇总已持久化。

按[隔离测试](Go-Server.md#隔离测试)运行 `make check-go`。`internal/server/server_test.go` 的 `TestMidnightRollback` 和 `internal/server/service_test.go` 的 `TestViewRollups` 覆盖跨日、每日写入失败回滚、并发计数与汇总一致性。

## 附录：历史压测

> 2026-10-29 的评审和数据来自已移除的 TypeScript 后端，仅供历史对照，不代表当前 Go 服务端的性能或生产容量。

### 评审结果

One issue was found and fixed: the new collector uses `Postgres.transaction`, which previously bypassed `activePostgresRequests` and query timing. Moving view reports from `prepare` to this path would undercount load and weaken the existing `highLoad()` signal. Transactions now count from pool acquisition through commit/rollback, record successful or failed elapsed time, and release the active count even when acquiring a connection fails. SQLite connection code was unchanged at the time of this review; SQLite support has since been removed.

Regression tests at that time covered commit, rollback, and pool-acquisition failure. The historical PostgreSQL suite passed with 1,136 tests; TypeScript and ESLint passed. No further blocking issue was found in that local review. These are results for the former TypeScript backend, whose tests have since been removed.

The review checked migration v15 → v16 and restart behavior, primary-connection atomicity, conflict-safe increments, Beijing date boundaries, metadata snapshots, preserved unknown-ID responses, and exclusion from the repository's explicit replication/export lists. This does not verify production publication settings.

Known boundaries remain: repeated HTTP reports count repeatedly; hidden/downvoted segments retain the existing acceptance policy; a delayed transaction can finish on a later day; `updated_at` is not a commit cursor; and there is no expiry or rollup job yet. The shared transaction helper still relies on database-configured timeouts rather than the `prepare` promise timeout, so stalled database connections were not validated by this throughput test.

### 实验条件

Run completed: 2026-10-29T13:23:53.022Z. PostgreSQL 16.15 container limited to 2 CPU and 1 GiB; fsync and synchronous_commit enabled; shared_buffers 128 MiB; primary pool size 10. Node v22.23.1 and the load generator ran in one host process, outside the database resource quota.

Used 450,000 synthetic segment rows and 600,000 historical daily rows. A minimal Express HTTP harness calls the actual compiled daily handler. The baseline uses the original SQL UPDATE through the actual adapter. Both use JSON requests and HTTP keep-alive. Tests exclude production proxies, network distance, Redis, replication and unrelated middleware/API contention. The active distributed working set is 1,000 segments; the hot set is one segment. Results mainly measure warm updates, not mass first-time daily inserts or a whole-table random workload.

Each closed-loop case sends 2,000 requests at concurrency 1, 10, 50 or 100. Baseline and daily modes alternate across three repetitions. Reported throughput and percentiles are medians of the three run-level measurements, not percentiles pooled across runs. The sustained case targets 100 requests/second for 60 seconds; its latency includes send-scheduling delay.

### 测试结果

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

### 历史测试工具与产物

The original harness used the compiled TypeScript backend and an isolated PostgreSQL container on loopback port 55436. It created a fresh `bsb_test_daily_bench_*` database and allowed the request count and repetition count to vary. That backend and its test tooling have been removed, so the old Node benchmark commands do not run against this checkout.

Current correctness checks use Go tests with isolated PostgreSQL and Redis; follow [Go test setup](Go-Server.md#隔离测试). The native tests verify concurrent view collection, midnight boundaries, rollback and rollup recovery. They do not reproduce the throughput measurements above. A new load harness and a recorded environment are required before comparing the current Go implementation's performance.

Local artifacts are under `working/load-review/`: `results.json` contains every formal run and environment settings; `summary.json` aggregates them; `report.html` displays charts; `benchmark.log`, `postgres-regression.log`, `build.log` and `lint.log` retain verification output. `preliminary-results.json` belongs to an interrupted pre-fix run and is excluded from this report.

No application deployment or production load test was performed.

### 节点本地统计汇总

主站统计任务增量维护 `private.admin_owner_summary` 和 `private.rank_totals`。前者按投稿人统计首次投稿时间和片段数，包含隐藏片段。后者仅统计公开有效片段，空分类表示全部分类，按提交数、跳过数、节省时间分别建索引。同分时按用户 ID 升序排列。

这些表不参与镜像业务快照。首次启用新版汇总时会自动重建，在完成前公共统计接口可能暂时返回 503，管理后台使用原始数据查询。
