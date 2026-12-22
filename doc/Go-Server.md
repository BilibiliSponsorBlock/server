# Go 服务端

[本地启动](#本地启动) · [配置](#配置) · [数据库与镜像](#数据库与镜像) · [计数与汇总](#计数与汇总) · [隔离测试](#隔离测试) · [切换前核对](#切换前核对)

Go 服务端保留公开 API v1 和镜像协议 v3。`cmd/bsb` 构建一个 Go 可执行文件，使用 `net/http` 接收请求，通过 `database/sql` 和 `lib/pq` 连接 PostgreSQL，通过 `go-redis` 访问 Redis。`internal/server/sql` 的业务查询嵌入二进制。迁移文件仍从 `databases/` 读取。后端和测试均使用 Go，`internal/server/` 放置原生测试，`test/` 放置黑盒 HTTP 与进程测试。TypeScript 仅保留在 `web/`，React 网页由 Node.js 构建、Go 托管。

## 本地启动

需要 Go 1.27.5 或更新版本、PostgreSQL 18、启用 Redis 时可用的 Redis 实例。镜像和备份还需 PATH 中的 `pg_dump`、`pg_restore` 与 PostgreSQL 服务器版本兼容。只有构建网页需要 Node.js 26 或更高版本和 npm；Go 后端与测试不依赖 Node.js 或根目录 `node_modules`。

从仓库根目录运行。可直接通过环境变量配置，也可按下面的文件示例将 `config/config.json5.example` 复制为本地 `config.json5` 并替换占位符，注释可直接保留。只在专用的本地回环数据库上使用下面的无 TLS 示例。不要使用测试盐值处理真实流量。

```json
{
  "mode": "development",
  "port": 9876,
  "globalSalt": "replace-with-local-random-salt",
  "postgres": {
    "host": "127.0.0.1", "port": 5432, "user": "bsb_app",
    "password": "replace-with-local-password", "db": "bsb_dev", "sslmode": "disable"
  },
  "redis": { "enabled": true, "socket": { "host": "127.0.0.1", "port": 6379 } },
  "mirror": { "enabled": false },
  "dumpDatabase": { "enabled": false }
}
```

```sh
make build-go
make web
mode=init-db-and-exit ./dist/bsb -config config.json5
./dist/bsb -config config.json5
```

仅使用 API 时可省略 `make web`。网页入口为 `/`、`/rank`、`/community` 和 `/install`，均支持直接访问和刷新。

`listenHost` 默认值为空，监听所有网络接口。本机调试可在 `.env` 中设置 `listenHost=127.0.0.1`，或在 JSON5 中设置 `listenHost: '::1'` 仅允许本机 IPv6 访问。只填写 IP 地址或主机名，端口由 `port` 单独设置。使用 Docker 端口映射时，容器内应保持默认监听地址，在宿主机侧限制映射范围。

另一个终端可运行 `./dist/bsb -config config.json5 -healthcheck`。该命令访问监听地址的 `/api/ready`，监听所有接口时使用对应的回环地址，仅 HTTP 200 表示成功。SIGTERM 和 SIGINT 触发 HTTP 优雅退出，最长等待活动 HTTP 请求 15 秒，然后停止后台任务并关闭依赖连接。

### 配置

`internal/server/defaults.json` 提供内置默认值。`-config` 指定的配置文件使用 JSON5，支持行注释、块注释、单引号、未加引号的键名和尾逗号，也兼容普通 JSON。不传 `-config` 时，若工作目录有 `config.json5` 则加载它，缺失时使用内置默认值、`.env` 和进程环境变量。不会回退到 `config.json`。显式指定的文件缺失、文件不可读或格式错误都会阻止启动。配置文件覆盖默认值，已知标量键可用非空的同名环境变量覆盖，嵌套键使用下划线连接，如 `postgres_host`、`redis_socket_port`、`mirror_enabled`、`statistics_flushIntervalMs`。键名区分大小写。Redis 地址使用 `redis.socket` 和 `redisRead.socket`，分类覆盖使用 `categories`。主库和只读库各自使用单个数据库，配置 `privateDB` 会阻止启动。`UPDATE_PUBLISH_KEY` 单独由环境提供。

服务每次加载配置时都会读取**配置文件所在目录**的可选 `.env`。例如 `-config ./local/config.json5` 对应 `./local/.env`。复制 [`.env.example`](../.env.example) 为 `.env` 并按需取消注释。没有指定配置文件时，`.env` 从工作目录读取。非空标量的优先级为进程环境变量、`.env`、配置文件、内置默认值。进程已定义的空值会屏蔽 `.env` 的同名项，保留配置文件值。内置分类单独合并，`categories` 中显式指定的属性优先于环境变量，数组仍在 JSON5 中设置。

原生运行支持单行 `KEY=value`、可选的 `export`、单引号原文、双引号转义和空白后的 `#` 注释。相同键最后一行生效，不展开变量或执行命令。含 `$`、`#`、空格或反斜杠的密码建议用单引号。缺少 `.env` 时正常启动，读取失败或格式错误会阻止启动。修改后重启服务。仅把本服务的变量放入该文件，限制文件权限并避免提交。

主站和镜像的 Compose 配置需要 Docker Compose 2.24.0 或更高版本。两个 `server` 服务默认通过 `env_file` 读取项目根目录的 `.env`。独立环境文件可用 `BSB_ENV_PATH` 指定，同时使用 `--env-file` 指向同一文件以提供 Compose 插值。Compose 中显式配置的 `environment` 优先于 `env_file`，包括运行模式、持久化目录和镜像节点的数据库、Redis、端口等。宿主机变量仅在 Compose 引用或传递时生效。变更环境文件后需重建容器才能生效。JSON5 文件可通过[附加 Compose 配置](../README.MD#可选配置文件挂载)只读挂载。

| 模式 | 用途 |
| --- | --- |
| `development` | 本地开发，面板按原始数据查询 |
| `test` | 测试夹具，使用固定的回环访问者 IP |
| `init-db-and-exit` | 初始化或升级 schema 后退出，不启动 HTTP |
| `production` | 主站，按开关执行统计、镜像发布和备份 |
| `mirror` | 可信镜像，独立数据库、节点身份和缓存 |

通过 `mode` 显式指定角色。`production` 要求非空 `globalSalt`。`mirror` 要求 `mirror_enabled=true`、`mirror_publicURL` 和有效的 `mirror_token`，无需主站盐值。`GET /api/capabilities` 返回的 `writePolicy` 表示写入由主站本地处理（`local`）或经镜像转发（`forwarded`）。反向代理应覆盖客户端传入的 `X-Forwarded-For` 和 `X-Forwarded-Proto`。

`trustedProxies` 默认是空数组，此时忽略转发头。仅信任实际连接 Go 的代理地址及链路中的受控代理。例如同机代理可在 `.env` 中设置 `trustedProxies='["127.0.0.1/32","::1/128"]'`。容器部署请按服务看到的来源地址配置。服务从右向左检查转发链，遇到第一个不可信地址即停止。

## 数据库与镜像

[数据库结构](DatabaseSchema.md)中，`public` 版本为 50，`private` 版本为 24，两者位于同一数据库。新库初始化需要建库和建表权限。已有数据库最低直接升级版本为 `public 47` 和 `private 22`。升级前先备份，计划切换时保留主站原 `globalSalt`、配置、节点身份及回滚产物。`mode=mirror` 忽略 `globalSalt` 和 `adminUserID`，镜像部署使用[独立示例](../config/mirror.json5.example)，不要复制主站的配置文件。`postgres.sslmode` 和 `postgresReadOnly.sslmode` 默认均为 `disable`，备份客户端沿用主库设置。通过非受信任网络访问时建议设为 `verify-full`。`PGSSLROOTCERT` 可指向受信任的 CA 文件。

`docker/compose.mirror.yml` 自带的 PostgreSQL 镜像默认没有开启 TLS。需要 TLS 时，在实际使用的这份 Compose 中为数据库配置 `ssl=on`、`ssl_cert_file`、`ssl_key_file`，并只读挂载服务器证书与密钥；证书需包含 DNS 名 `database`，密钥遵守 PostgreSQL 的属主与权限要求。Go 容器只挂载签发证书的 CA，将 `postgres_sslmode` 设为 `verify-full`，并用 `PGSSLROOTCERT` 指向容器内的 CA 文件。参考[镜像配置](Mirror.md)。

主站默认关闭镜像同步。需要接入节点时，启用 `mirror.enabled`，配置 Redis 和主站管理员身份，在[管理端](Admin.md)的 `/admin/nodes` 为每个镜像分别签发邀请。未领取的邀请和已绑定节点都可在该页面撤销。

镜像需启用 `mirror.enabled` 并配置本节点的 `mirror.publicURL` 和 `mirror.token`。`mirror.primaryURL` 默认为 `https://bsb.prts.cc`。两个地址应为可验证的公网 HTTPS origin。启动时经签名上报和回源验证，主站将邀请原子绑定至节点 UUID 和公钥，然后镜像恢复白名单快照并回放增量。重启时保留原 token 和身份卷。详见[镜像邀请与撤销](Mirror.md#配置与-token)。快照仅解析允许的 COPY 数据，恢复失败时数据库事务回滚。节点恢复前会生成临时保护备份，恢复成功后移除该临时文件。

`internal/server/tables.go` 中的 25 张表包含分段和原有用户、投票、权限等业务信息。`public.sponsorTimes` 仅 `views` 改变时传递增量。`private.segment_daily_stats`、面板及贡献汇总、统计队列和在线使用量回执留在主站。镜像的 `overview`、`leaderboard`、`communityStats`、`contributionStats` 通过主站公开接口获取。接管前须隔离原主站。接管后统计接口继续开放，但无法从累计值还原缺失的每日历史。

## 计数与汇总

跳过次数、节省时间和跨日归属的计算见[每日跳过统计](DatabaseSchema.md#每日跳过统计)。

使用量默认先进入内存，每 50 毫秒或满 500 条写入一次，最多等待 20,000 条。队列满时返回 503。有效上报按 UUID 和上海日期合并，累计与每日值同事务提交，提交成功才确认。进程崩溃可能丢失未确认的队列。客户端重新上报会生成新请求，无法跨请求去重。镜像按操作 ID 处理重放，在线回执与计数同事务写入。

生产汇总按 `owners → videos → drain → days → active` 推进。进度与该批数据同事务提交，重启后继续。默认每批扫描 2,000 行，初始队列每批 500 条，批间暂停 500 毫秒，正常增量间隔 30 秒。数据库或主机繁忙时暂停历史初始化。已就绪且统计配置匹配时，继续从独立连接池小批更新，每批先选最多 64 项，再合并这些用户的到期任务。失败后指数退避。查看 `/api/status` 中的 `statistics.rollups` 和 `statistics.views`。汇总未就绪时面板可能返回 503，避免触发全量扫描。

个人贡献和社区统计始终开放，无需配置开关或起始时间。`/api/overview` 返回最近 14 天趋势，`/api/contributionStats` 返回最近 90 天的个人影响。全站某天没有跳过记录时，两者的每日跳过次数和节省时间为 `null`，个人影响标记为 `unavailable`。有记录但该用户无贡献时显示 0。`/api/communityStats` 提供当天的社区统计。

升级时可删除旧的 `contributionStats` 配置及对应环境变量。概览响应不再包含 `collection`，贡献和社区统计不再返回采集起始时间。生产环境启用汇总时，升级后会重新汇总已有数据。

## 隔离测试

无需外部服务时可运行 `make test-go`。它对 `./cmd/... ./internal/... ./test/...` 执行 `go test -race -count=1`，依赖外部服务的用例会跳过。完整检查显式设置 `BSB_GO_TEST=1`，并只使用可丢弃、只监听回环地址的 PostgreSQL 和 Redis。测试账号需要建库权限，数据库配置必须使用 `bsb_test_*` 名称。测试会创建独立测试库并修改测试 Redis；不要连接业务服务。以下端口为示例，需与专用实例一致。账号和密码可通过 `postgres_user`、`postgres_password` 覆盖 `config/ci.json5` 中的测试值。

```sh
# 构建真实网页产物，供完整 HTTP 测试使用
make web
export BSB_GO_TEST=1
export postgres_host=127.0.0.1 postgres_port=55439 postgres_db=bsb_test_go
export redis_socket_host=127.0.0.1 redis_socket_port=56443
make check-go
BSB_GO_SCALE=1 go test -race ./internal/server -run 'TestLargeBackfill|TestRollupRecovery' -count=1 -timeout 5m -v
```

完整 HTTP 测试使用独立、初始为空的 Redis DB 11，可用 `BSB_TEST_REDIS_DB` 指定其他专用编号；原生集成测试使用 DB 9。仍应使用专用 Redis 实例。`test/` 会自动构建临时 Go 二进制，也可用 `BSB_TEST_BINARY` 指定已有构建。

`make check-go` 执行构建、模块校验、`go vet` 和上述 Go 竞态测试。`internal/server/` 覆盖业务逻辑、数据库事务、缓存、统计和镜像；`test/` 通过真实 Go 子进程验证 HTTP 与命令行生命周期。无需根目录 npm 安装，也不再通过 Mocha 或 `BSB_GO_NODE` 启动兼容性测试。使用 Go 的 `-run` 选择测试。旧 TypeScript 套件的历史通过数量不代表 Go 套件逐项覆盖，具体范围见 [TEST_BASELINE](../test/TEST_BASELINE.md)。

### 历史本地测量

下面是移除 TypeScript 后端前的一次本机 Apple Silicon 对照测量。原 Node 基准脚本和后端已删除，当前检出不能用原命令重跑；这些数值不验证当前代码或生产容量。样本为 1,200 个合成视频，按 58% 标签、19% 前缀分段、15% 精确分段、6% 搬运、2% 分类锁混合请求。先以 20 并发遍历一轮，随后每个速率测 10 秒。CPU 以单核为 100%，RSS 取每档结束时的值。

| 预热后请求量 | Go CPU | Node CPU | Go P95 | Node P95 | Go RSS | Node RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 150 次/秒 | 3.01% | 7.12% | 1.09 ms | 2.55 ms | 32 MiB | 114 MiB |
| 500 次/秒 | 8.70% | 15.81% | 0.82 ms | 1.91 ms | 33 MiB | 121 MiB |

首次遍历的进程 CPU 时间约为 Go 200 ms、Node 210 ms，P95 为 1.69 ms、4.03 ms。Go 并行执行时短时间占用更多核。未清空数据库或操作系统缓存。以上只测应用进程，未计入数据库、Redis、反向代理、网络和云主机配额，不能推算生产整机 CPU。

另一次回填使用 483,857 条合成分段、319,278 个不同视频、54,000 名投稿者和 46,723 条日统计。未启用竞态检测时，汇总执行约 7.94 秒，最长一批约 91 毫秒。该耗时不含构造数据、服务重启和批间等待。生产环境还会受调度间隔、索引、磁盘和负载影响。

## 切换前核对

- `dumpDatabase.enabled` 启用时必须同时启用并配置 `dumpDatabase.s3Upload`，`zipPassword` 指定 AES-256 ZIP 密码。S3 上传开关、端点、桶名、路径、凭据和 ZIP 密码均可通过配置文件或 `dumpDatabase_s3Upload_<字段名>` 环境变量设置，非空环境值优先。例如 `dumpDatabase_s3Upload_enabled=true`、`dumpDatabase_s3Upload_endpoint=https://s3.us-east-1.amazonaws.com`、`dumpDatabase_s3Upload_bucket=your-bucket`、`dumpDatabase_s3Upload_path=database-backups`；备份总开关可用 `dumpDatabase_enabled=true`。客户端校验证书，并固定最终配置的协议、主机及端口；禁止重定向，只有本机 `127.0.0.1` 可用 HTTP。完整 PostgreSQL 自定义格式归档在系统临时目录中暂存，上传成功后清理；上传失败时保留归档并报告路径。镜像快照独立保留，`mirror.cleanupManagedBackups` 默认关闭，打开后只清理本节点登记且哈希匹配的过期镜像快照。
- `postgresPrivateMax` 控制独立私有连接池。跨 schema 事务始终使用同一连接。可通过 `postgresReadOnly` 为公开分段及标签读取配置副本，`weight=1` 时约一半请求读副本。启用 `fallbackOnFail` 后，副本失败时回退主库，30 秒后再试。
- `redisRead` 通过独立的 `socket.host`、`socket.port`、`database` 和 `weight` 配置缓存读取副本。限流、租约和写入使用主实例。`redis.useCompression` 为业务缓存启用二进制 LZ4 帧和 `.lz4` 键后缀，单条解压后最多 32 MiB。旧压缩键不再读取，等待其自行过期。`redis.dragonflyMode` 额外发布和消费 `__redis__:invalidate` 消息。失效协议已在 Redis 上测试，未使用真实 Dragonfly 进程。
- 镜像恢复快照时清理 `go:*` 和临时 VIP 的 `vip.temp.*` 缓存，保留 `sha.hash.*` 身份哈希。旧服务的缓存命名空间不再参与失效和清理。
- CID 验证使用本地模拟元数据和合成预览覆盖核心流程。实际公网 CDN、全部裁剪变体和证据字段仍需对照。镜像签名与双节点测试在 Go 中执行，不再启动历史 Node 后端。
- 正式发布仍需验证 CI 构建产物、Compose 合并、数据库证书挂载和容器运行；本地 Go 测试不能替代这些检查。发布顺序遵循[生产部署流程](Production-Deployment.md)。
