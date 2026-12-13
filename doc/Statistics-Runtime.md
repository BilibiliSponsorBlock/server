# 使用量批处理与面板统计

## 请求与持久化

`GET` 和 `POST /api/viewedVideoSponsorTime` 沿用 `UUID`。每个进程拥有一个有界内存队列。正在写入的批次也占用容量。相同 UUID 按批合并，按收到请求的上海日期拆分每日统计。每次节省时间先取整到毫秒，再乘以次数。按数据库处理时的元数据计算。客户端无需提供计数或时间戳。

正常计数请求等待 PostgreSQL 提交。未命中 UUID、影藏记录和限流忽略上报沿用原行为。排队超限返回 503。HTTP 连接排空会等待请求对应的事务，强制退出时内存队列无法恢复。连接中断时，客户端不能仅凭超时判断事务是否提交。独立重复 HTTP 请求仍可能重复计数。

| 配置 | 默认值 | 作用 |
|---|---:|---|
| `statistics.batchWriteEnabled` | `true` | 主站直接上报的内存合并，关闭后单请求提交 |
| `statistics.flushIntervalMs` | 50 | 空闲时的首个合并窗口，单位为毫秒。队列等待和数据库耗时另计 |
| `statistics.maxBatchEvents` | 500 | 主站单批事件上限，镜像单次上传最多 50 项 |
| `statistics.maxPendingEvents` | 20000 | 进程内每条上报队列的容量 |
| `statistics.rollupEnabled` | `true` | 生产主站增量汇总和读取开关 |
| `statistics.rollupIntervalMs` | 30000 | 正常刷新间隔，积压期间更快继续处理 |
| `statistics.redisLeaderboardEnabled` | `true` | 使用 Redis 分页榜单，故障时使用进程内排序 |
| `redis.clientCacheSize` | 33554432 | 每进程 Redis 本地缓存值的 UTF-8 字节预算，最多 20000 项。旧配置优先 |

环境变量使用下划线连接层级，例如 `statistics_flushIntervalMs`。贡献面板原有的 `contributionStats.enabled` 和 `collectionStartedAt` 仍独立控制公开历史数据。旧数据不能用于推造过去的每日次数。

## 汇总与读取

私有迁移 21 建立主站汇总表和变更队列。生产主站安装变更触发器，镜像不运行汇总。首次启动、配置中的统计起始时间或奖励上限变化、重新开启汇总会触发重建。首次扫描提取用户和视频基线，之后在同一个可重复读事务里领取一批用户、重算受影响的数据并完成确认。事务回滚会保留待处理记录。结构变更重算相应用户，普通上报增补累计指标并更新对应用户日期。多实例使用 PostgreSQL 事务锁协调。

`dashboard_daily_stats` 和 `dashboard_category_stats` 供站点读取。`contributor_daily_stats`、`contributor_daily_category_stats`、`contributor_totals` 和 `contributor_lifetime` 分开保存历史影响、公开排名和个人累计口径。`dashboard_video_refs` 对视频去重。七日热门分段仍从分段每日记录取数。个人面板和社区面板结果使用 Redis 固定五分钟缓存。尚未完成首次回填或汇总超过五分钟没有刷新时会回到原查询。主站原始 `segment_daily_stats` 始终保留。

镜像只回源四个公开面板，不转发私密用户令牌或浏览器请求头。概览和排行榜可以在故障期间返回原始生成时间不超过 30 分钟的最近有效结果，响应带 `no-store`。个人贡献和今日社区无有效缓存时返回 503。主站故障时其他镜像本地只读查询独立可用。

## 升级、备份与验证

1. 保留升级前的主站和镜像数据库、配置与节点身份。使用匹配的 CI 产物升级主站和镜像。私有版本升至 21，公有仍为 47。首次启用镜像 v3 需要新的快照和 epoch，详见 [镜像协议](Mirror.md)。
2. 使用主站已有完整备份任务保存每日历史和内部回执。明确启用 `dumpDatabase.enabled`、配置持久化导出目录和所需的异地备份。仅开启镜像时，`internal.dump` 随镜像快照目录轮换。`business.sql.gz` 不含每日历史。需要小时级恢复点时应由数据库备份系统配置 WAL 归档，并在隔离库演练恢复。
3. 镜像提升后先核实同步游标。需要恢复历史时，在隔离库恢复主站备份，核对停写时间、最后可信日期和接管后新增明细，按日期及分段主键对账。避免重复合并同一事件。确认连续覆盖后由运维将 `private.mirror_state` 中 `historyIncomplete` 置为 JSON 布尔值 `false`，使 `private.statistics_rollup_state` 的 `identity` 失效，再按配置流程重启。历史无法确认时保留标记，禁止补零。
4. `/api/status` 增加 `statistics.views`、`statistics.rollups` 和 `mirrorPool`。检查 `pending`、`failed`、`rejected`、`lastDurationMs`、`lastSuccess` 和连接等待。镜像还应比较 `/api/mirror/status` 的 `cursor`、`highWater` 和上次成功时间。回执表未设置自动删除任务，需要跟踪磁盘增长。
5. 可选索引脚本位于 `scripts/database/performance-indexes.sql`。核对已有索引和真实执行计划，逐条独立运行合适的并发建索引语句。脚本不会在启动迁移里执行。
6. 在隔离 PostgreSQL 和 Redis 上执行 `npm test`、`npm run test:mirror` 和 `npm run lint`。测试会重建测试数据库并清空测试 Redis。`npm run tsc` 后可在专用本机数据库运行 `node scripts/benchmark-daily-skips.cjs`，对照裸 UPDATE、单笔日统计、批量日统计的延迟、进程 CPU、WAL、批次数和计数一致性。该脚本不启动完整镜像网络，镜像吞吐应另行测量。
