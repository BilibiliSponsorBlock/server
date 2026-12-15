# 主站构建与部署

主站以 `mode: production` 运行，处理查询、提交、投票和管理请求。生产应用使用 [compose.prod.yml](../docker/compose.prod.yml) 配置。

从仓库根目录调用此文件时，使用 `docker compose --project-directory . -f docker/compose.prod.yml ...`，确保相对路径仍以仓库根目录为基准。应用 Dockerfile 位于 `docker/Dockerfile`，CI 构建须以仓库根目录为 context 并显式指定该文件。

## 环境依赖

- Linux、Git、Docker Engine 和 Docker Compose。
- PostgreSQL 18，使用一个 `sponsorTimes` 数据库，分别在 `public` 和 `private` schema 保存数据。应用镜像内的备份工具也使用 PostgreSQL 18。
- Redis 7.x，用于缓存和限流。

Compose 使用 host 网络，应用连接宿主机上的 PostgreSQL 和 Redis。数据库与 Redis 由部署环境提供，Compose 管理应用容器及 CID 验证缓存卷。Dockerfile 包含 Node.js 22 和构建依赖，宿主机无需安装 Node.js。

应用镜像和 Compose 应用容器统一使用 `TZ=Asia/Hong_Kong`，镜像的 `/etc/localtime` 与 `/etc/timezone` 使用同一时区。每日导出在香港时间 06:00 执行，周日 CID 刷新在香港时间 05:00 执行。已有 Unix 毫秒时间戳与 UTC ISO 日志不受时区设置影响；导出目录的日期仍按 UTC 生成，因此香港时间 06:00 的目录日期是前一个 UTC 日期。数据库和宿主机定时器使用各自的时区配置。

数据库账号需要连接应用数据库并访问两个 schema，并具有建表、读写和执行结构升级的权限。`createDatabaseIfNotExist` 开启时还会连接 `postgres` 维护库；如需由应用创建数据库，账号须有 `CREATEDB` 权限。数据库可预先创建，示例如下：

```sql
CREATE ROLE bsb_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
\password bsb_app
CREATE DATABASE "sponsorTimes" OWNER bsb_app;
GRANT CONNECT ON DATABASE postgres TO bsb_app;
```

## 配置应用

获取代码并复制配置文件：

```sh
git clone https://github.com/BilibiliSponsorBlock/server.git SponsorBlockServer
cd SponsorBlockServer
umask 077
cp config/config.json5.example config.json5
chmod 600 config.json5
openssl rand -hex 32
```

编辑 `config.json5`：

| 配置项 | 说明 |
| --- | --- |
| `mode` | 主站使用 `production` |
| `port` | 主站设置为 `9876`，与反向代理和检查脚本保持一致；通用示例中的 `80` 需修改 |
| `postgres` | 数据库地址、账号、密码及 `db`，不再配置 `postgres.privateDB` |
| `redis` | 设置 `enabled=true`，填写 Redis 连接信息和数据库编号 |
| `globalSalt` | 使用生成的随机值；部署更新时保持不变 |
| `adminUserID` | 管理员的哈希用户 ID；未配置时将占位值改为空字符串 |
| `crons.enabled` | 主站业务定时任务设为 `true` |
| `dumpDatabase.enabled` | 未配置自动备份时设为 `false`；通用示例默认开启，需按实际部署调整 |
| `mirror` | 无镜像节点时保留 `enabled=false`；需要镜像时再配置地址、鉴权和备份策略 |

主站和镜像节点共用[通用配置示例](../config/config.json5.example)，复制后按上表调整角色和依赖。没有镜像节点时保留 `mirror.enabled=false`，避免首次启动导出全量备份及逐表校验。需要提供镜像同步时设置 `mirror.enabled=true`；若希望等到计划时间才生成初始快照，显式设置 `mirror.backupOnStartup=false`。使用生产 Compose 时对应环境变量是 `MIRROR_ENABLED` 和 `MIRROR_BACKUP_ON_STARTUP`，非空环境覆盖优先于配置文件。配置使用 JSON5，示例中的注释和尾逗号可直接保留，也兼容普通 JSON。Compose 默认挂载根目录的 `config.json5`；已有文件仍名为 `config.json` 时，可显式设置 `BSB_CONFIG_PATH=./config.json`，容器内统一挂载为 `config.json5`。

首次安装空库会初始化两个 schema，后续启动执行结构升级。已有双库部署必须先使用[数据库切换工具](../scripts/database/cutover.cjs)完成迁移，并在内部操作清单中明确切换与回退步骤，不能直接升级镜像并删除旧配置。迁移后设置 `createDatabaseIfNotExist=false`。

## 升级旧版镜像节点配置

本版本新增 `mode=mirror`，使用业务快照和 HTTP 增量同步。旧 `community-mirror` 角色仍不支持；旧节点必须按[镜像部署和接管说明](Mirror.md)初始化，不能复用已经删除的旧协议。镜像使用本机数据库，切主沿用原库。

公共库第 47 号迁移删除 `public.mirrors` 注册表和 `public.config` 中的 `mirrorHeartbeat`，保留其他业务数据。历史第 44 号建表迁移保留，以便既有数据库按顺序升级。部署前保留这些已废弃数据的备份，以支持旧版本回滚。应用升级不会替部署环境删除已有 PostgreSQL 订阅、复制槽或 Nginx 分流规则，这些设施需在确认无使用方后单独退役。

新实现由私有库第 18 号迁移创建 `private.mirror` 及同步元数据表。启用镜像功能的主站按配置统一生成 PostgreSQL 一致性备份与镜像数据，默认计划为每日 06:00（Asia/Shanghai）；两者共用一次 `pg_dump`，旧 CSV/ZIP 导出已移除。镜像同步默认开启 token 鉴权（`mirror_requireAuth=true`），因业务表包含 IP 哈希等内部数据，仅在明确接受风险时可显式设为 `false` 开放匿名拉取。生产 Compose 持久化节点状态及备份卷，应用镜像按下文 CI 产物流程发布。

## B 站 API 出口

B 站 API 的访问入口由下列配置控制，普通视频信息请求使用这两个字段，CID 迁移未配置专属代理时也复用它们：

| 配置项 | 行为 |
| --- | --- |
| `bilibiliApiURL` | 首选 API 基础地址，既可以是官方地址，也可以是已部署的内网中继 |
| `bilibiliFallbackApiURL` | 首选请求失败后尝试的备用基础地址；空字符串表示没有备用入口 |

通用配置示例默认使用官方 B 站 API。若主站通过已部署的内网中继访问 B 站，可将中继设为唯一入口：将 `BILIBILI_RELAY_HOST` 替换为实际内网地址，并将备用入口留空。

```json
{
  "mode": "production",
  "bilibiliApiURL": "http://BILIBILI_RELAY_HOST:18080",
  "bilibiliFallbackApiURL": ""
}
```

服务能直连 B 站时使用：

```json
{
  "mode": "production",
  "bilibiliApiURL": "https://api.bilibili.com",
  "bilibiliFallbackApiURL": ""
}
```

Node 服务的 fallback 是出站请求的备用选择；中继由独立的 Nginx 转发到 B 站。基础地址后由代码附加普通视频信息的 `/x/web-interface/view`，或 CID 迁移的 `/x/player/pagelist`、`/x/player/videoshot`，不要填写视频页或本项目的 `/api` 地址。预览拼图与二进制时间索引仍从校验过的 B 站 CDN 地址读取。

生产 Compose 支持 `BILIBILI_API_URL` / `BILIBILI_FALLBACK_API_URL` 环境变量；非空值覆盖 `config.json5`，未设置或为空时保留文件配置，再使用应用默认值。若原来在文件中设置过备用入口，要禁用它需在文件中改为空字符串，空环境变量不会清除已有配置。只配置中继且备用为空时，中继失败即返回失败，不会自动尝试官方地址。

更新已有部署时，同时核对配置文件和实际使用的 Compose 环境文件：移除或修改将 `BILIBILI_API_URL` 指向官方地址的旧覆盖值，并将配置文件中的 `bilibiliFallbackApiURL` 清空。容器启动后核对生效配置，确保首选为中继、备用为空；不能仅凭仓库示例判断线上出口。未启用 CID 专属代理时，视频信息及 CID 预览清单共用这组配置，CDN 文件下载不受影响。运行配置变更也须随提交通过正常 CI/CD，再部署对应产物。

CID 迁移可单独配置 `cidReplacement.apiProxyURL`，例如 `http://127.0.0.1:7890`。启用后只有迁移验证的 B 站 API 通过该 HTTP(S) CONNECT 代理访问官方域名，不使用上述共享入口或备用入口。不要为了迁移修改 `bilibiliApiURL`，也不要添加系统或容器代理环境变量。复用现有 Mihomo 入口，为 B 站 API 域名配置代理规则；服务端其他 HTTP 客户端不接入此代理。配置与验证步骤见 [CID 迁移专属代理](CID-Migration.md#cid-迁移专属-api-代理)。

## CI 产物部署

应用代码、Dockerfile、Compose 和运行配置的变更均按以下顺序上线：提交并推送到 `master`，等待同一提交的 `Server checks` 和 `Build and publish server` 两个工作流成功，再部署该提交对应的 CI 产物。主站使用已核验产物，不在本机或服务器重新构建生产镜像。

检查定义在 [checks.yml](../.github/workflows/checks.yml)，镜像构建发布定义在 [build-and-publish.yml](../.github/workflows/build-and-publish.yml)。包含此工作流的 `golang` 或 `master` 提交推送时会分别启动检查和构建。检查覆盖 Go、TypeScript、网页及 PostgreSQL。构建独立发布 `server-go:dev`，PR 只运行检查。新建 Git tag 推送或正式 GitHub Release 发布时构建 `server-go:latest`。Dockerfile 分阶段编译 Go 服务和 React 网页。分支镜像用于验证，生产仍需选取 `master` 对应的 SHA 或 digest。

两个分支均可手动触发构建并发布 `dev`。手动构建 tag、更新已有 tag 或删除 tag 均不发布镜像。检查失败不会阻止镜像发布，部署时仍须独立核对检查结果。

当前仓库发布 `linux/amd64` 镜像到 `ghcr.io/bilibilisponsorblock/server-go`。每次发布同时附带 `sha-<完整提交号>` 标签，`dev` 与 `latest` 分别对应开发构建和新 tag 发布。正式版本应先将提交合并到 `master` 并确认该提交的检查通过，再创建并推送对应 Git tag，等待 tag 的镜像构建成功；tag 工作流不重复检查。Actions 使用内置 `GITHUB_TOKEN` 登录，发布 job 具备 `packages: write` 权限。首次发布后确认 Package 的访问权限；私有 Package 需要先在部署机器完成 GHCR 登录。运行摘要会输出本次镜像的完整 digest。

部署前记录目标完整提交号、成功的 CI 运行链接和镜像 digest。CI 会发布 `sha-<完整提交号>` 标签；拉取后固定 digest，核对镜像的 `org.opencontainers.image.revision` 与目标提交一致。仅镜像可拉取不代表测试已经全部通过。

CI 镜像将提交号写入 `dist/commit.txt`，应用日志优先读取这个构建标记，旧的运行时 `BSB_GIT_COMMIT` 不再覆盖镜像身份。源码运行没有构建标记时才回退到环境变量和 Git。已有部署应移除过期版本覆盖，并保留 `/var/lib/bsb/node`、`/var/lib/bsb/backups` 的持久挂载；仅设置目录环境变量不会创建持久卷。

升级已有节点时，从当前容器的 Compose 标签和 `.deploy/` 记录还原实际命令、环境文件、配置路径及挂载。先备份旧镜像引用和配置，准备能直接执行的回滚命令。比较新旧 Compose 解析结果及应用生效配置，排除本次范围之外的变化。

在本次发布的 Compose override 中指定已核验的 CI 镜像：

```yaml
services:
  server:
    image: ghcr.io/OWNER/IMAGE@sha256:REPLACE_WITH_VERIFIED_CI_DIGEST
    pull_policy: never
```

复用当前部署的 project、环境文件和全部 Compose 文件，再追加本次 override。先执行 `config --quiet`，然后执行 `up -d --no-build --no-deps server`。保持现有 `EXPORT_PATH` 和挂载，不为更新版本切换到空导出目录。使用 host 网络的应用可通过回环地址连接主站 Mihomo。

部署机器若无法直接拉取产物，可原样传输已核验的 CI 镜像；导入后再比较内容 ID、全部 RootFS 层和 OCI revision。传输不能用重新构建替代。CI 尚未成功或产物不可用时，不进入应用切换。

健康检查示例：

```sh
docker inspect bsb-server --format '{{.State.Health.Status}}'
curl --fail http://127.0.0.1:9876/api/ready
curl --fail http://127.0.0.1:9876/api/capabilities
```

同时核对实际运行版本、重启计数和关键接口。主站保持可写；CID 迁移需验证 VIP 鉴权、真实上游请求及状态查询。失败时恢复旧配置和旧 CI 产物，不回退已产生的业务数据。

旧版 `scripts/deploy-production.sh` 会自行构建镜像，不能直接用于上述生产发布。服务器上的配置、产物核验、切换及回滚记录保存在受限的 `.deploy/` 或内部发布目录，公开提交只保留通用说明。完整流程见 [服务迁移与升级](Service-Migration-and-Upgrade-Workflow.md)。

反向代理由部署环境管理：为实际域名配置 HTTPS 证书，将网页和 `/api/` 请求转发到 `http://127.0.0.1:9876`，传递 `Host`、`X-Forwarded-Proto`，并使用可信的客户端地址覆盖 `X-Forwarded-For`。CID 校验可能持续 60 秒，API 的读取超时应至少设为 90 秒；使用 CDN 时另行配置可信来源与真实 IP 规则。

CID 验证的预览特征和临时判定存入独立的 `cid-verification-cache` volume，默认文件内容总量不超过 256 MiB、文件数不超过 4096，过期文件启动时及每小时清理。该缓存可以丢弃，不需要随数据库备份；成功迁移记录保存在 SQL。自定义 `cidReplacement.cacheDirectory` 时同步调整 Compose 挂载目标。缓存目录由单个主站进程使用。

## 查看运行状态

```sh
LOG_WINDOW=24h sh scripts/check-production.sh
docker logs --tail 100 bsb-server
```

检查脚本输出容器状态、部署版本、数据库和 Redis 响应时间及日志摘要。应用日志写入标准输出，由 Docker 保留最多 5 个日志文件，每个文件上限为 50 MB。
