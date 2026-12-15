# 镜像节点、同步协议与接管

[数据范围](#角色与数据范围) · [部署](#docker-快速配置) · [鉴权](#配置与-token) · [同步](#快照与增量实现) · [写入转发](#普通操作与上游转发) · [HTTP 接口](#http-协议-v3) · [接管与回退](#手动接管与回退) · [验证](#开发验证)

## 角色与数据范围

主站使用 `mode=production`，镜像使用 `mode=mirror`。两者使用同一 CI Docker 镜像和数据库结构，每个站点独立持有 PostgreSQL。切换角色继续使用本机数据库，不连接已离线主站的数据库。

镜像完整复制以下业务表：

- public：`sponsorTimes`、`userNames`、`categoryVotes`、`lockCategories`、`warnings`、`vipUsers`、`shadowBannedUsers`、`shadowBannedIPs`、`userFeatures`、`portVideo`、`config`、`extensionUpdates`、`unlistedVideos`、`archivedSponsorTimes`、`videoInfo`、`cidMigrationLog`。
- private：`sponsorTimes`、`votes`、`categoryVotes`、`portVideo`、`portVideoVotes`、`userNameLogs`、`tempVipLog`、`config`、镜像操作回执。

每日用量明细 `private.segment_daily_stats`、dashboard 和 contributor 汇总表、统计任务状态、在线浏览量回执、许可证、OAuth 令牌、镜像鉴权记录、本机操作队列及运行状态均不分发。已有镜像上的旧统计数据保留但停止读取。数据库配置中的结构版本由协议核验，普通增量不能修改。应用配置文件和节点私钥由各站点独立保管，不经过同步接口下发。

**镜像无需配置 `globalSalt` 和 `adminUserID`。** `mode=mirror` 时服务忽略配置文件、`.env` 和进程环境中这两项的旧值。已有镜像应从本机配置和环境文件中移除这两项，避免继续保存主站凭据。镜像的 `/api/skipSegments` 直接过滤影子隐藏片段，即使请求来自提交者也不会返回。主站仍可按 IP 哈希判断可见性，投稿和投票继续由主站处理。

**默认开启 token 鉴权（`mirror_requireAuth=true`），仅允许已由主站签发 token 的可信镜像拉取上述业务表并上报普通操作**（包括 IP 哈希、投票明细、权限及封禁记录）。如需允许公开匿名镜像加入，须显式设置 `mirror_requireAuth=false`；业务表仍包含 IP 哈希等私密明细。开放匿名访问前应评估数据披露风险。所有节点均必须提供可验证的公网 HTTPS 服务，使用本机持久化签名身份。

要使用本机[管理端](Admin.md)，请为该镜像单独生成身份，将哈希填入 `mirror.adminUserID` 或 `mirror_adminUserID`。管理员可在 `/admin/` 查看快照下载进度、增量游标和待确认写入。管理请求留在本机，首次同步期间也能访问概览。

## Docker 快速配置

环境依赖：Linux、Docker Compose、有效域名及公开信任的 SSL 证书。反向代理由部署环境管理，将本节点 HTTPS 域名转发到 `http://127.0.0.1:9876`，传递 `Host`、`X-Forwarded-Proto` 并覆盖客户端传入的 `X-Forwarded-For`。为快照同步预留足够的读取超时并关闭响应缓冲，使节点在初始化阶段也能被主站访问。

1. 按[生产发布流程](Production-Deployment.md)核对目标提交、检查和 CI 产物。创建本地 `.deploy/` 目录，复制 `docker/mirror.env.example` 为 `.deploy/mirror.env`，将 `BSB_IMAGE` 设置为已经验证的镜像标签或 digest。首次配置和启动命令见 [README](../README.MD#mirror-镜像节点)。
2. 复制 `config/mirror.json5.example` 为 `.deploy/mirror.config.json5`，将 `BSB_CONFIG_PATH` 指向该文件。模板已启用镜像与 Redis，关闭独立数据库备份。只使用镜像自己的配置和环境文件。
3. 在 `.deploy/mirror.env` 中配置 `POSTGRES_PASSWORD`、`MIRROR_PRIMARY_URL`、`MIRROR_PUBLIC_URL`、`MIRROR_NAME`、`MIRROR_TOKEN`。Compose 会将数据库与 Redis 地址设置为内部服务名，并将镜像地址与令牌传入应用。Go 默认关闭 PostgreSQL TLS；需要 TLS 时，在实际使用的 `compose.mirror.yml` 中配置数据库证书和应用 CA 挂载，要求见 [Go 服务端说明](Go-Server.md#数据库与镜像)。
4. 使用已有 CI 产物。以下命令只检查 Compose 配置：

```sh
docker compose --project-directory . --env-file .deploy/mirror.env \
  -f docker/compose.mirror.yml config --quiet
```

Compose 为新节点启动 PostgreSQL 18、Redis 7 和应用，数据库及节点身份分别持久化。数据库显式保留 `PGDATA=/var/lib/postgresql/data` 和原挂载位置，避免绕过旧数据目录后误初始化空库。已有 PostgreSQL 16 卷不能直接交给 PostgreSQL 18 使用，需要先完成数据库大版本迁移；本应用更新不自动执行 `pg_upgrade`。应用只绑定宿主机回环地址，由 HTTPS 代理提供公网访问。生产应用应使用经过 CI 验证的镜像产物。

首次启动先初始化数据库结构，然后在 HTTPS 地址上提供状态与挑战接口。主站完成回源验证后，镜像下载快照、恢复、校验、追赶增量，最后 `/api/ready` 返回 200。初始化期间业务接口返回 503；不要用业务 readiness 阻断反向代理的挑战接口。

## 配置与 token

| 环境变量 | 默认值 / 说明 |
| --- | --- |
| `mode` | 主站 `production`，镜像 `mirror` |
| `mirror_enabled` | 代码缺省 `true` 保持既有镜像兼容；普通主站 Compose/示例默认 `false`，有镜像时显式开启 |
| `mirror_backupOnStartup` | 代码缺省 `true`；普通主站 Compose 默认 `false`，控制启动时缺少有效快照是否立即生成 |
| `mirror_primaryURL` | 镜像必填，上游 HTTPS origin，不包含 `/api` 路径 |
| `mirror_publicURL` | 镜像必填，本机公网 HTTPS origin |
| `mirror_name` | `Mirror` |
| `mirror_token` | 默认空。启用鉴权时，首次启动前填入主站签发的完整邀请 token，绑定后继续使用 |
| `mirror_requireAuth` | `true`；主站拉取和上报鉴权开关（默认开启，设为 `false` 才允许匿名节点） |
| `mirror_directoryEnabled` | `true`；主站镜像目录开关 |
| `mirror_intervalMs` | `300000`；五分钟同步一次，启动时立即尝试 |
| `mirror_backupSchedule` | `0 6 * * *`，Asia/Shanghai |
| `mirror_cleanupManagedBackups` | `false`，开启后仅回收当前节点登记且内容未变的过期快照 |
| `mirror_backupDays` / `mirror_logDays` | `7` / `30` |
| `mirror_queueMaxBytes` | `104857600`；遗留待处理操作的 JSON 正文容量上限 |
| `mirror_requestMaxBytes` | `1048576`；同步请求大小上限 |
| `mirror_stateDirectory` | 节点签名私钥和恢复中间文件；必须持久化 |
| `mirror_backupDirectory` | 主站内部备份与可下载业务快照；必须持久化 |

镜像节点需要本地数据库写权限，用于保存复制数据和本地队列。镜像通过路由禁止管理写入。

主站管理员在部署镜像之前签发邀请，名称用于标记待领取的邀请。通过私密渠道将命令输出的完整 token 交给镜像运营者。每个新节点单独签发一次。

```sh
# 主站签发新邀请，无需节点 UUID，名称可省略
bsb invite '镜像名称'
# 主站取消尚未使用的邀请，参数是 token 中第一个点之前的邀请 ID
bsb revoke INVITATION_UUID
# 镜像查询已有节点的 UUID 和公钥，首次部署无需此步骤
bsb identity
# 主站撤销已绑定节点，使用真实节点 UUID
bsb revoke NODE_UUID
```

首次启动前将完整邀请填入镜像的 `MIRROR_TOKEN`，只需启动一次。镜像会自动生成并持久化签名身份，随后携带 token 上报。主站验证节点 UUID 与公钥的对应关系、请求签名和 HTTPS 回源挑战。验证失败不消耗邀请。首次验证成功时，主站在一个数据库更新中将邀请绑定到该 UUID 和公钥，名称改为节点上报的名称。若两个节点同时使用同一邀请，仅首个成功绑定的节点获准接入，另一个收到 HTTP 401。

绑定发生在下载快照之前。即使下载失败或应用重启，原节点仍可用同一个 token 和原私钥重试。请保留 `MIRROR_TOKEN` 和 `node-state` 卷。丢失节点私钥时，应撤销旧 UUID 以释放原公网地址，再用新邀请部署。不要在多台机器间复制身份卷。主站只保存 token 的 SHA-256 摘要，待绑定邀请不会出现在公开目录。

**升级后，主站只接受邀请格式的 token。**旧版按 UUID 签发的 token 无法继续上报、下载快照、拉取增量或转发写入。迁移旧节点或轮换凭据时，先在主站执行 `bsb revoke NODE_UUID`，再用 `bsb invite '镜像名称'` 创建新邀请。镜像保留原 `node-state` 卷，更新 `MIRROR_TOKEN` 后重建应用容器，使用原 UUID 完成新绑定。撤销和重新邀请之间，节点无法同步。

主站应先升级到支持 `bsb invite` 的版本。此变更沿用协议 v3 与现有数据库结构。

## 快照与增量实现

主站启用镜像时使用 `mirror.backupSchedule` 统一调度，自动备份和镜像初始化共用一次完整 `pg_dump`。同时开启 `dumpDatabase.enabled` 和 `dumpDatabase.s3Upload.enabled` 时，从这份 `internal.dump` 创建带 UTC 日期的临时归档，加密为 ZIP 后上传到配置文件或环境变量指定的 HTTPS S3 兼容存储。上传成功后删除临时归档和 ZIP；上传失败时保留完整归档，并在错误中报告路径。镜像使用的 `internal.dump`、`business.sql.gz` 和清单仍保留在镜像快照目录。`mirror.cleanupManagedBackups=true` 时按照 `mirror.backupDays` 清理已登记的镜像快照，跳过当前快照、未登记的历史目录和校验失败的目录。远端 S3 归档不参与清理。

`mirror.backupOnStartup=true` 时，没有有效快照会在启动后立即生成；设为 `false` 可把首次生成留到计划时间，在快照准备好之前新镜像会等待。TRUNCATE 所要求的重建也走同一导出入口。旧 CSV/ZIP 导出及独立定时器已经删除。关闭镜像且开启 `dumpDatabase.enabled`、`dumpDatabase.s3Upload.enabled`、`crons.enabled` 时，按 `dumpDatabase.schedule` 生成完整备份并上传 S3。

没有镜像需求的主站可设置 `mirror.enabled=false`。启动时会移除业务表上的捕获触发器，不再新增捕获记录、不发布增量、不生成镜像快照；若仍启用独立备份，则保留相应 PostgreSQL 工具检查和定时备份。普通业务读写继续工作。旧业务数据、回执及队列保留。同步接口在关闭时返回 503，`/api/mirror/status` 仍可查看 `enabled` 和运行状态。镜像角色本身必须启用该开关。

重新启用后，程序在安装捕获触发器的同一事务中重置本地复制日志、epoch 和快照引用。关闭期间的数据修改无法补成旧增量，因此既有镜像必须获取新快照；不要在仍需保持增量连续性的主站关闭此开关。

节点身份和备份目录必须挂载持久卷。重建未持久化的容器会丢失身份和快照文件，导致重新初始化。停止服务时先停止后台调度，排空 HTTP 请求，再等待已开始的复制/备份任务结束，最后关闭镜像数据库池和 Redis；进程的硬退出期限仍保留。

同一 PostgreSQL 导出快照生成：

- `internal.dump`：完整内部备份，不经下载接口提供；不含挂载在文件系统的应用配置和节点私钥，需另行保管这些卷。
- `business.sql.gz`：从 `internal.dump` 的归档目录中严格筛选白名单 `TABLE DATA` 条目，使用 `pg_restore` 离线生成并以低压缩级别 gzip 打包；不包含其他表的数据、结构或可执行函数。
- `manifest.json`：协议版本 3、`format: "sql-gzip"`、源站代次、数据库结构版本、发布游标、已包含但尚未发布的事务 ID、文件 SHA-256、逐表行数和每 10,000 行一组的内容哈希。

共用的是完整归档中的数据：数据库只执行一次 `pg_dump`，但白名单行数/哈希校验仍会扫描业务表，镜像文件的筛选和压缩也仍需要 CPU/I/O。此改动不承诺备份完全没有负载。

通过临时目录完成后再原子发布，失败不会替换上一份快照。Docker 使用 PostgreSQL 18 的 `pg_dump`、`pg_restore`、`psql` 及匹配的 libpq，启动时仍检查客户端不能旧于数据库服务器。主站和镜像的备份恢复链路按 PostgreSQL 18 验证；PG18 工具生成的 SQL 不保证能恢复到 PG16/17，镜像数据库应与主站对齐。已经使用 PG18 数据库的部署只需更新应用 CI 镜像，不需要修改连接配置或迁移数据库。

触发器在业务事务内记录变更，回滚不会留下事件。单一发布者在 repeatable-read 视图中处理已经提交的事务。事务 ID 和自增分配顺序不代表提交顺序，因此发布时重新读取受影响主键的权威行状态；并发事务触及同一行时发布相同视图中的最终状态，避免旧事件覆盖新值。下发包含删除；TRUNCATE 会使原代次失效并生成新快照。

纯浏览量变化只捕获 UUID、变化量和捕获序号。业务行按表批量读取，普通更新只发布一次相同主键。完整业务行携带本次读取已覆盖的最大待发布计数序号 `through`。镜像在 `private.mirror_view_fence` 记录这个上界，跳过已计入的增量。还原快照时同时清空本地上界，快照自带的待发布事务仍按 ID 跳过。常规同步仅失效受影响的缓存键。

镜像按数值游标每次最多读取 100 笔小事务，超大事务分块下载，校验 SHA-256 后按事务原子应用数据和游标。行 JSON 与 64 位游标以字符串传输，避免 JavaScript 数字截断。快照中已包含的待发布事务按事务 ID 跳过。大事务传输分块在磁盘暂存，完整应用时仍需要与事务大小相应的内存。

恢复前保留 `before-restore.dump`。镜像校验 gzip 文件 SHA-256 后解压白名单 SQL，由 Go 解析白名单表的 COPY 数据，在同一数据库事务中清空同步表、恢复、校验及调整序列；任何失败整体回滚，不删除本机队列、身份或运维状态。游标超过 30 天保留窗口、数据代次变化或 TRUNCATE 会触发重新初始化。恢复前的本地保护备份与主站的定时导出用途不同，仍独立生成。

主站和镜像需要配套升级到协议 v3，公开 API 仍为 v1。先保留升级前的数据库、身份和配置备份。私有迁移 20 移除每日统计捕获触发器并废弃旧快照与旧副本进度。下一次启用复制会建立新 epoch，重新初始化复制日志。私有迁移 21 增加统计表。迁移 22 增加仅主站使用的回填进度字段，保留已完成的汇总。21 升至 22 不改变 v3 协议或复制白名单。主站和镜像的 schema 版本仍需一致，新镜像还原前需确认快照版本匹配。确认主站生成 v3 快照后再启动升级后的镜像。未启用 `backupOnStartup` 时，新快照需要等到下一次计划备份。旧协议不能读取新快照，旧快照也不再提供下载。

## 普通操作与上游转发

镜像提供已确认数据库的只读查询。投稿、普通/分类投票、普通用户名修改、跳过统计、搬运投稿/投票和刷新请求收到后，**不再在本地假写回传 200**，而是同步通过 `/api/mirror/upload` 转发给主站（`mirror_primaryURL`），等待主站完成业务校验与事务提交后直接返回主站真实状态与响应正文；成功时额外附带：

```text
X-Mirror-Write-Status: forwarded
X-Mirror-Operation-ID: 操作UUID
```

普通业务写入成功后，主站异步调度发布，镜像触发异步增量同步。浏览量每批最多转发 50 个原始操作，保留逐条限流和操作 ID，等待主站事务提交后返回，不等待本地增量同步。上游响应丢失时，503 表示提交结果尚未确认。客户端重新请求会获得新 ID，不能承诺跨请求去重。镜像管理接口返回 403。

镜像只代理四个公开面板 `overview`、`leaderboard`、`communityStats`、`contributionStats`。代理只传递公开参数白名单，按原始缓存窗口缓存结果。其他业务读取继续在镜像本地完成。见 [Go 统计运行说明](Go-Server.md#计数与汇总)。

主站执行转发请求时重新进行完整业务校验、权限计算以及按客户端的访问限流/VIP 例外（包括超额跳过统计沿用原接口 HTTP 200 行为）；不能从镜像直接设置 VIP、封禁、锁定字段或票数。业务写入与操作回执在同一事务提交，网络重试导致的重复 `operation_id` 返回原回执。超过 30 天的操作将被拒绝。

## 遗留队列存储升级（private schema 19）

普通新写请求继续同步转发主站，不重新启用离线排队。遗留 `private.mirror_outbox` 改为直接保存 JSON 正文：第 19 号迁移将 `encrypted` 字段改名为 `payload`，容量按 UTF-8 正文字节数计算，不再生成队列加密密钥或加密新操作。队列仍不加入镜像业务数据同步。

Go 版回放旧密文时只在内存中解密，保留 `identity.json` 的旧密钥。已经转换为 JSON 的旧请求仍可回放。缺少旧密钥或密文损坏会导致回放报错。处理完成后保留状态和回执，清空请求正文。升级前应备份数据库与对应的节点身份文件。回退到使用 `encrypted` 的版本时还需恢复配套的数据库。

## HTTP 协议 v3

所有接口位于 `/api/mirror`，禁止业务 ETag 短路及共享缓存。

| 方法 / 路径 | 行为 |
| --- | --- |
| `GET /status` | 基础依赖、角色、初始化阶段、上次同步时间 |
| `GET /challenge?nonce=...` | 节点对 nonce、ID、健康状态签名，供主站 HTTPS 回源验证 |
| `POST /report` | 节点 ID、名称、公钥、公网地址及状态；回源验证后才能同步 |
| `GET /snapshot` | 当前完整业务快照清单；未生成时 503 |
| `GET /snapshot/:id/download` | 只下载对应 `business.sql.gz`，从不下发完整归档 |
| `GET /changes?epoch=...&cursor=...&offset=...&highWater=...` | 固定高水位，普通页使用 `events` 数组，大事务使用 `event` 分块，需重建时 409 |
| `POST /upload` | `{operations:[...]}`，在线计数批次附带 `viewBatch=true`，返回按序逐项操作结果 |
| `POST /ack` | `{epoch,cursor}`，确认落库游标 |
| `GET /list` | 可用镜像地址及名称；关闭时 404 |

除基础状态、挑战和可选公开目录外，请求包含 `X-Mirror-ID`、`X-Mirror-Time`、`X-Mirror-Signature`。签名原文为 JSON 数组 `[method, pathWithQuery, timestamp, bodyOrNull]`，使用节点 Ed25519 私钥。时间窗口五分钟；操作重放再由数据库回执去重。健康验证有效十分钟，目录仅包含已就绪且最近十五分钟在线的节点。

HTTPS 回源校验证书并固定 DNS 解析结果，拒绝内网、回环、保留地址和重定向。目录不会暴露 token、公钥、数据库凭据或内部健康细节。公网入口需要允许初始化阶段的挑战访问。

## 手动接管与回退

1. 核对最近一次成功同步时间、队列积压和本机数据库健康，隔离旧主站写入口。同步周期不是零数据丢失承诺；未下发的数据无法凭空恢复。
2. 保留当前数据库、配置、节点身份卷和原 CI 镜像引用。只有在节点获授权接管主站时，才为新的主站配置原主站的 `globalSalt`，以便匹配历史 IP 哈希。需要管理员时再配置 `adminUserID`。
3. 按正常配置发布流程，将 `BSB_MODE` 改为 `production` 并重建应用容器，保留所有数据卷。
4. 服务核对已初始化状态，停止上游同步，调整序列、处理本机剩余队列、建立新代次并启用主站每日备份。无法重验的请求保留重试。
5. 验证 `/api/ready`、`/api/status` 角色、关键读写和依赖。其他镜像修改上游地址后按新代次重新初始化。镜像 token 不复制；新主站开启鉴权时，须在新主站为其他节点签发 token。
6. 原主站重新加入时以镜像运行并从新主站初始化；不自动合并两个主站的写入。

镜像接管后，累计浏览量以最后成功同步的状态为准。统计接口继续开放，只使用本地已有的每日记录。镜像不复制每日明细，缺失的历史无法从累计浏览量还原。需要完整历史时，应恢复并核对原主站的统计备份。

回退 v2 必须恢复配套的升级前数据库和配置，不能只切换应用镜像。第 47 号历史迁移仍删除旧 `public.mirrors`；新实现使用第 18 号私有迁移建立的独立表，不复用旧协议。

## 开发验证

按[隔离测试步骤](Go-Server.md#隔离测试)准备回环 PostgreSQL、Redis 和 `BSB_GO_TEST=1`，执行 `make check-go`。后端、镜像和 HTTP 测试均使用 Go，不再运行 TypeScript 兼容套件。测试会创建和修改 `bsb_test_*` 数据库，必须使用专用服务与可丢弃数据。`pg_dump`、`pg_restore`、`psql` 必须在 PATH 中且版本兼容。

`internal/server/mirror_test.go` 的 `TestMirrorTLS` 使用两个 Go 服务和本机测试证书，覆盖快照初始化、签名写入转发、重复操作与冲突、增量同步、鉴权撤销及接管后的历史禁用。`TestMirrorRollback` 与 `TestMirrorReceiptRollback` 检查禁止表回放和回执失败的事务回滚。`service_test.go` 的快照用例覆盖恢复流程。这些用例不等同于生产证书、Docker 网络与反向代理部署验证，也不代表旧演练中的离线投稿、重启恢复和全部鉴权组合已经逐项移植。详见 [TEST_BASELINE](../test/TEST_BASELINE.md)。

以下是旧版记录，未覆盖 v3。历史验证使用 Node 22.23.2、Windows、PostgreSQL 18.3 与隔离 Redis。镜像 10 项、统计 12 项及双数据库演练通过；TypeScript 与 lint 无错误。完整回归 1201 项通过、3 项既有 CID 文件缓存测试失败（POSIX 权限断言、并发文件操作超时及清理）；独立重跑 CID 用例为 6 通过、1 项 Windows 无法表达的 `0600` 权限断言失败。旧版本地 Redis 的客户端追踪与延迟保护仅在测试环境中调整。Linux PostgreSQL 16 / Redis 7 回归已加入 CI，尚未运行；本机无可用 Docker，尚未验证容器构建与启动。
