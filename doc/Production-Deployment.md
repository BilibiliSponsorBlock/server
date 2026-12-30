# 主站部署、迁移与回退

[环境依赖](#环境依赖) · [配置应用](#配置应用) · [B 站 API 出口](#b-站-api-出口) · [CI 产物部署](#ci-产物部署) · [查看运行状态](#查看运行状态) · [迁移与升级](#服务迁移与升级流程) · [停止和回退](#停止和回退规则)

主站以 `mode: production` 运行，处理查询、提交、投票和管理请求。生产应用使用 [compose.prod.yml](../docker/compose.prod.yml) 配置。

从仓库根目录调用此文件时，使用 `docker compose --project-directory . --env-file .deploy/prod.env -f docker/compose.prod.yml ...`，确保相对路径仍以仓库根目录为基准。复制 `docker/prod.env.example` 准备部署环境文件。省略或留空 `BSB_IMAGE` 时默认使用 `ghcr.io/bilibilisponsorblock/server-go:latest`。需要固定版本时，可用 `BSB_IMAGE` 指定已核验的完整镜像标签或 digest。Compose 只运行预构建镜像；应用 Dockerfile 位于 `docker/Dockerfile`，CI 构建以仓库根目录为 context。首次配置和启动命令见 [README](../README.MD#主服务端)。

## 环境依赖

- Linux、Git、Docker Engine 和 Docker Compose。
- PostgreSQL 18，使用一个 `sponsorTimes` 数据库，分别在 `public` 和 `private` schema 保存数据。应用镜像内的备份工具也使用 PostgreSQL 18。
- Redis 7.x，用于缓存和限流。

Compose 使用 host 网络，应用连接宿主机上的 PostgreSQL 和 Redis。数据库与 Redis 由部署环境提供，Compose 管理应用容器及 CID 验证缓存卷。Dockerfile 分别使用 Go 编译后端、Node.js 26 构建前端，运行镜像启动 Go 二进制；宿主机无需安装 Node.js。

应用镜像和 Compose 应用容器统一使用 `TZ=Asia/Hong_Kong`，镜像的 `/etc/localtime` 与 `/etc/timezone` 使用同一时区。每日导出在香港时间 06:00 执行，周日 CID 刷新在香港时间 05:00 执行。已有 Unix 毫秒时间戳与 UTC ISO 日志不受时区设置影响；备份文件名的日期仍按 UTC 生成，因此香港时间 06:00 的备份使用前一个 UTC 日期。数据库和宿主机定时器使用各自的时区配置。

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
mkdir -p .deploy
cp docker/prod.env.example .deploy/prod.env
cp config/config.json5.example config.json5
chmod 600 config.json5
openssl rand -hex 32
```

上面的示例使用 JSON5。使用该文件时，在 `-f docker/compose.prod.yml` 后追加 `-f docker/compose.config.yml`。也可只在 `.deploy/prod.env` 中使用[环境变量](../.env.example)，此时跳过创建 `config.json5` 和设置其权限的步骤。

使用 JSON5 时请编辑以下字段。

| 配置项 | 说明 |
| --- | --- |
| `mode` | 主站使用 `production` |
| `port` | 主站设置为 `9876`，与反向代理和检查脚本保持一致；通用示例中的 `80` 需修改 |
| `postgres` | 数据库地址、账号、密码及 `db`，不再配置 `postgres.privateDB` |
| `redis` | 设置 `enabled=true`，填写 Redis 连接信息和数据库编号 |
| `globalSalt` | 使用生成的随机值；部署更新时保持不变 |
| `adminUserID` | 管理员的哈希用户 ID；未配置时将占位值改为空字符串 |
| `crons.enabled` | 主站业务定时任务设为 `true` |
| `dumpDatabase.enabled` | 默认关闭；启用时必须同时启用并配置 `dumpDatabase.s3Upload`，上传成功后清理本地临时归档 |
| `mirror` | 无镜像节点时保留 `enabled=false`；需要镜像时再配置地址、鉴权和备份策略 |

主站使用[主站配置示例](../config/config.json5.example)，镜像节点使用[镜像配置示例](../config/mirror.json5.example)。不要向镜像分发主站的 `globalSalt` 或 `adminUserID`。没有镜像节点时保留 `mirror.enabled=false`，避免首次启动导出全量备份及逐表校验。需要提供镜像同步时设置 `mirror.enabled=true`；若希望等到计划时间才生成初始快照，显式设置 `mirror.backupOnStartup=false`。使用生产 Compose 时对应环境变量是 `MIRROR_ENABLED` 和 `MIRROR_BACKUP_ON_STARTUP`，非空环境覆盖优先于配置文件。配置使用 JSON5，示例中的注释和尾逗号可直接保留，也兼容普通 JSON。主站 Compose 默认仅注入环境变量。已有文件部署需使用[附加 Compose 配置](../README.MD#可选配置文件挂载)，它将 `BSB_CONFIG_PATH` 指向的宿主机文件（默认 `./config.json5`）只读挂载为 `/usr/src/app/config.json5`。

`48/23` 和 `49/23` 可直接升级至 `50/24`。迁移会在启动事务中重建部分索引，大表需预留建索引和等待锁的时间。空库首次启动直接初始化 `public 50` 和 `private 24`。已有单库升级前先备份，核对两个 schema 的版本。`47/22` 和 `48/22` 可以直接升级。应用在同一事务中执行所需迁移：`public 47 → 48` 将 `videoInfo` 的分 P 标题列改名为 `partTitle`，保留已有值；`private 22 → 23` 为两张回执表建立时间索引，**删除旧 `private.mirror_outbox` 表及全部记录**。升级前先处理需要保留的旧队列请求。更早的数据库需先用包含原迁移链的版本升到 `47/22`。旧双库部署需先用原版本完成合库和校验。本版本不提供拆库和合库工具。初始化完成后可设置 `createDatabaseIfNotExist=false`。

启用 [Web 管理端](Admin.md) 时，将 `/admin` 和整个 `/admin/` 路径原样转发至 Go 服务，保留 `Host`，由可信代理覆盖 `X-Forwarded-Proto` 与 `X-Forwarded-For`。外部访问使用 HTTPS。勿缓存管理响应或记录请求正文和 Cookie。

在 Go 服务的 [`trustedProxies`](Go-Server.md) 中列出可信代理 IP 或 CIDR，否则服务会忽略转发头，代理终止 TLS 时管理端可能返回 403。

## 升级旧版镜像节点配置

本版本新增 `mode=mirror`，使用业务快照和 HTTP 增量同步。旧 `community-mirror` 角色仍不支持；旧节点必须按[镜像部署和接管说明](Mirror.md)初始化，不能复用已经删除的旧协议。镜像使用本机数据库，切主沿用原库。

从 `public 47` 升级到 `48` 会重建复制代次；仅升级 `private 22` 到 `23` 不重置游标，但旧快照的结构版本不再匹配。请先升级主站并确认已生成 `50/24` 快照，再升级镜像。镜像使用 Compose 自带的 PostgreSQL 时，先核对[数据库卷布局](Mirror.md#数据库卷升级)。

私有库基线包含 `private.mirror` 及同步元数据表。启用镜像功能的主站按配置统一生成 PostgreSQL 一致性备份与镜像数据，默认计划为每日 06:00（Asia/Shanghai）；两者共用一次 `pg_dump`，旧 CSV/ZIP 导出已移除。镜像同步必须使用邀请 token，主站管理员通过 `/admin/nodes` 签发和撤销授权。生产 Compose 持久化节点状态及备份卷，应用镜像按下文 CI 产物流程发布。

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

Go 服务的 fallback 是出站请求的备用选择；中继由独立的 Nginx 转发到 B 站。基础地址后由代码附加普通视频信息的 `/x/web-interface/view`，或 CID 迁移的 `/x/player/pagelist`、`/x/player/videoshot`，不要填写视频页或本项目的 `/api` 地址。预览拼图与二进制时间索引仍从校验过的 B 站 CDN 地址读取。

生产 Compose 支持 `BILIBILI_API_URL` / `BILIBILI_FALLBACK_API_URL` 环境变量；非空值覆盖 `config.json5`，未设置或为空时保留文件配置，再使用应用默认值。若原来在文件中设置过备用入口，要禁用它需在文件中改为空字符串，空环境变量不会清除已有配置。只配置中继且备用为空时，中继失败即返回失败，不会自动尝试官方地址。

更新已有部署时，同时核对配置文件和实际使用的 Compose 环境文件：移除或修改将 `BILIBILI_API_URL` 指向官方地址的旧覆盖值，并将配置文件中的 `bilibiliFallbackApiURL` 清空。容器启动后核对生效配置，确保首选为中继、备用为空；不能仅凭仓库示例判断线上出口。未启用 CID 专属代理时，视频信息及 CID 预览清单共用这组配置，CDN 文件下载不受影响。运行配置变更也须随提交通过正常 CI/CD，再部署对应产物。

CID 迁移可单独配置 `cidReplacement.apiProxyURL`，例如 `http://127.0.0.1:7890`。启用后只有迁移验证的 B 站 API 通过该 HTTP(S) CONNECT 代理访问官方域名，不使用上述共享入口或备用入口。不要为了迁移修改 `bilibiliApiURL`，也不要添加系统或容器代理环境变量。复用现有 Mihomo 入口，为 B 站 API 域名配置代理规则；服务端其他 HTTP 客户端不接入此代理。配置与验证步骤见 [CID 迁移专属代理](Segment-Architecture.md#cid-迁移专用代理与下载重试)。

## CI 产物部署

应用代码、Dockerfile、Compose 和运行配置的变更均按以下顺序上线：提交并推送到 `master`，等待同一提交的 `Server checks` 和 `Build and publish server` 两个工作流成功，再部署该提交对应的 CI 产物。主站使用已核验产物，不在本机或服务器重新构建生产镜像。

检查定义在 [checks.yml](../.github/workflows/checks.yml)，镜像构建发布定义在 [build-and-publish.yml](../.github/workflows/build-and-publish.yml)。包含此工作流的 `golang` 或 `master` 提交推送时会分别启动检查和构建。检查覆盖 Go 构建与测试、前端 TypeScript 构建及隔离 PostgreSQL/Redis 集成。构建独立发布 `server-go:dev`，PR 只运行检查。新建 Git tag 推送或正式 GitHub Release 发布时构建 `server-go:latest`。Dockerfile 分阶段编译 Go 服务和 React 网页。分支镜像用于验证。生产部署使用 `latest` 时，需核对其 digest 与目标 `master` 提交对应的 CI 产物一致。

两个分支均可手动触发构建并发布 `dev`。手动构建 tag、更新已有 tag 或删除 tag 均不发布镜像。检查失败不会阻止镜像发布，部署时仍须独立核对检查结果。

仓库将 `linux/amd64` 和 `linux/arm64` 镜像发布到 `ghcr.io/bilibilisponsorblock/server-go` 的同一标签，Docker 拉取时会自动选择匹配的架构。每次发布同时附带 `sha-<完整提交号>` 标签，`dev` 与 `latest` 分别对应开发构建和新 tag 发布。正式版本应先将提交合并到 `master` 并确认该提交的检查通过，再创建并推送对应 Git tag，等待 tag 的镜像构建成功；tag 工作流不重复检查。Actions 使用内置 `GITHUB_TOKEN` 登录，发布 job 具备 `packages: write` 权限。首次发布后确认 Package 的访问权限；私有 Package 需要先在部署机器完成 GHCR 登录。运行摘要会输出多架构镜像索引的完整 digest。

部署前记录目标完整提交号、成功的 CI 运行链接和镜像 digest。CI 会发布 `sha-<完整提交号>` 标签；拉取后固定 digest，核对镜像的 `org.opencontainers.image.revision` 与目标提交一致。仅镜像可拉取不代表测试已经全部通过。

CI 将完整提交号 `GIT_COMMIT` 和发布标签 `RELEASE_TAG` 同时传给 Go 与前端构建。新 tag 和正式 Release 使用 Git tag 原文（如 `v1.3.0`，最多 80 个字符，以英文字母或数字开头，其余允许英文字母、数字、`_`、`.`、`/`、`+`、`-`）；分支构建不传标签值，即使同一提交已有 tag，`dev` 仍使用提交号。镜像标签 `org.opencontainers.image.version` 记录该版本，`org.opencontainers.image.revision` 始终记录完整提交号。

首页页脚显示本节点的构建版本，开发版显示提交号前七位，悬停可查看完整提交号。`GET /api/status` 和 `GET /api/mirror/status` 的 `version` 与 `commit` 分别对应构建版本和完整提交号。升级时保留 `/var/lib/bsb/node` 和 `/var/lib/bsb/backups` 的持久挂载。

升级已有节点时，从当前容器的 Compose 标签和 `.deploy/` 记录还原实际命令、环境文件、配置路径及挂载。先备份旧镜像引用和配置，准备能直接执行的回滚命令。比较新旧 Compose 解析结果及应用生效配置，排除本次范围之外的变化。

在本次发布的 Compose override 中指定已核验的 CI 镜像：

```yaml
services:
  server:
    image: ghcr.io/OWNER/IMAGE@sha256:REPLACE_WITH_VERIFIED_CI_DIGEST
    pull_policy: never
```

复用当前部署的 project、环境文件和全部 Compose 文件，再追加本次 override。先执行 `config --quiet`，然后执行 `up -d --no-build --no-deps server`。保留镜像节点状态和快照的持久卷挂载；普通 S3 备份使用容器临时目录暂存，上传成功后清理，失败时保留并报告路径。使用 host 网络的应用可通过回环地址连接主站 Mihomo。

部署机器若无法直接拉取产物，可原样传输已核验的 CI 镜像；导入后再比较内容 ID、全部 RootFS 层和 OCI revision。传输不能用重新构建替代。CI 尚未成功或产物不可用时，不进入应用切换。

健康检查示例：

```sh
docker inspect bsb-server --format '{{.State.Health.Status}}'
curl --fail http://127.0.0.1:9876/api/ready
curl --fail http://127.0.0.1:9876/api/capabilities
```

同时核对实际运行版本、重启计数和关键接口。主站保持可写；CID 迁移需验证 VIP 鉴权、真实上游请求及状态查询。回退前检查旧产物是否支持当前数据库版本。若需回到 `public 47`，先停写并保全升级后的新增数据，按演练方案恢复匹配的数据库、配置和 CI 产物。

服务器上的配置、产物核验、切换及回滚记录保存在受限的 `.deploy/` 或内部发布目录，公开提交只保留通用说明。完整流程见 [服务迁移与升级](#服务迁移与升级流程)。

反向代理由部署环境管理：为实际域名配置 HTTPS 证书，将网页和 `/api/` 请求转发到 `http://127.0.0.1:9876`，传递 `Host`、`X-Forwarded-Proto`，并使用可信的客户端地址覆盖 `X-Forwarded-For`。CID 校验可能持续 60 秒，API 的读取超时应至少设为 90 秒；使用 CDN 时另行配置可信来源与真实 IP 规则。

CID 验证的预览特征和临时判定存入独立的 `cid-verification-cache` volume，默认文件内容总量不超过 256 MiB、文件数不超过 4096，过期文件启动时及每小时清理。该缓存可以丢弃，不需要随数据库备份；成功迁移记录保存在 SQL。自定义 `cidReplacement.cacheDirectory` 时同步调整 Compose 挂载目标。缓存目录由单个主站进程使用。

## 查看运行状态

```sh
docker inspect bsb-server --format 'status={{.State.Status}} health={{.State.Health.Status}} restarts={{.RestartCount}}'
curl --fail http://127.0.0.1:9876/api/ready
curl --fail http://127.0.0.1:9876/api/status
docker logs --since 24h --tail 100 bsb-server
```

通过容器状态、就绪检查和状态接口核对服务是否正常，并结合日志排查问题。应用日志写入标准输出，由 Docker 保留最多 5 个日志文件，每个文件上限为 50 MB。

## 服务迁移与升级流程

本流程适用于数据库迁移、服务升级以及包含主服务和异步副本的部署变更。目标是在保护权威数据的前提下，把不可用时间限制在事先验证过的预算内。允许最终一致的副本、备份异机传输和归档工作，应与主服务恢复分开调度。

本节只记录通用方法。实际节点、地址、账号、凭据引用、部署路径、版本映射、操作命令、备份清单和执行日志，放在被版本控制忽略的 `doc/internal/<change-id>/` 中。大型备份可以留在受限存储，内部清单记录位置和用途即可。公开文档、提交信息和审查说明中不得附上真实环境记录。

### 变更前检查

执行前，由操作人与服务负责人填写内部变更单，至少确定以下事项。

| 项目 | 必须明确的内容 |
| --- | --- |
| 变更范围 | 本次要改变的行为、涉及的服务和数据，不顺带处理其他功能。 |
| 一致性要求 | 哪些数据必须同时正确，哪些副本或派生数据允许暂时落后。 |
| 恢复顺序 | 主服务的最小依赖，以及可以独立恢复的异步链路。 |
| 维护预算 | 目标不可用时长、最大允许时长、单步上限、无进展时限和回退决策点。 |
| 验收标准 | 放流量前必须通过的检查，以及明确后置的检查。 |
| 备份要求 | 可接受的数据损失窗口、所需恢复点、保存位置、保留期限，以及哪些备份必须在停写后生成。 |
| 回退条件 | 尚未发生新写入和已经发生新写入时，各自可用的回退方法。 |
| 操作责任 | 谁执行切换、谁控制外部入口、谁确认业务恢复，以及超时后的预先约定。 |

### 1. 在停止服务前准备完整的发布包

按 [CI 产物部署](#ci-产物部署)核对实际运行版本与目标版本，固定已验证的产物和配置模板，完成依赖准备及文件分发。不同节点原版本不一致时，分别评估兼容性，不能默认用同一个升级起点。优先采用能够保持版本兼容的分阶段变更；需要停机时，则明确禁止不兼容的新旧写入者同时工作。

提前准备新版本、旧版本、配置恢复方式、备份任务变更和回退命令。明确命令究竟在宿主机还是容器中执行，验证所需权限、网络、运行时和工具。

检查内存、磁盘、连接数量和带宽余量。为迁移、回退以及可能并存的新旧进程预留空间。存在未知依赖、控制通道不稳定或回退材料缺失时，不进入维护。

### 2. 演练完整的切换与回退路径

在隔离环境中使用具有代表性的数据规模和结构，演练停止写入、生成恢复点、迁移、启动、业务验收及回退。记录每一步耗时，区分计算、传输、等待与人工操作。数据库脚本的耗时不能代替整个升级的耗时。

至少验证以下故障情况：异步副本离线、备份下载中断、控制连接断开、步骤超时，以及脚本执行到一半后重试。演练必须证明允许落后的链路不会阻塞主服务恢复。若更改了迁移路线、初始化方式或版本组合，应重新验证受影响的步骤。

维护预算由演练结果和资源余量确定，不承诺未经验证的固定分钟数。若异机备份是进入下一步的硬性条件，应把传输及失败处理纳入预算；无法满足时，在停机前调整方案或延期。

### 3. 进入维护并确认停止写入

记录计时起点，按计划暂停应用写入、相关定时任务、队列消费者和其他写入者。确认后台任务与遗留连接的实际状态，不能仅凭容器停止或防火墙规则变更认定停写完成。

维护入口还应控制资源负载。需要排空或关闭连接时，按已约定的范围执行，并考虑共享代理上的其他服务。分别验证服务入口、运维通道和复制通道，不为解决一个问题临时扩大网络访问范围。

停写或入口控制未达到预期时，先恢复可用状态或执行预定处置，不带着未确认状态继续迁移。

### 4. 完成主服务所需的数据与配置切换

按照已确定的恢复点要求，在源端或受控存储生成必要备份。检查命令成功、产物可用，并保留原数据。已经允许异机传输后置的方案，不得临时等待文件下载到操作机。

执行预先验证的迁移步骤，使用适合该变更的原子性和重试保护。检查结构版本、访问权限、关键数据及必要的序列或复制状态。完整数据检查是否阻塞恢复，应由事前测量和风险决定；不要在维护期间临时增加没有耗时预算的检查。

按最终配置启动主服务。若确实需要先使用临时验证配置，进入正常模式及移除维护开关的步骤必须包含在演练与预算中。不要在停机后现场编写第二套发布方式。

### 5. 通过最小业务验收后恢复主服务

放流量前的检查应当简短、可重复，并直接证明服务能正确工作。

| 检查对象 | 最低验收要求 |
| --- | --- |
| 运行状态 | 目标版本已启动，配置有效，关键依赖可访问，没有异常重启。 |
| 数据访问 | 应用实际连接到目标存储和正确的数据范围，权限符合预期。 |
| 关键读取 | 使用已选定的业务样本读取并检查结果，不能只检查进程和健康接口。 |
| 必要写入 | 使用隔离、可回滚或可清理的预定用例，避免触发通知等外部副作用。 |
| 对外入口 | 通过真实访问入口检查路由、TLS、鉴权及健康接口，并确认维护规则已解除。 |
| 后台写入者 | 旧任务不会继续写入错误位置，新任务具备恢复所需的配置。 |

主服务满足验收条件后，按计划恢复流量和后台任务。共享入口或外部防火墙由其他人员控制时，应明确交接并等待实际验证结果，不能将本机接口成功表述为公网已经恢复。

### 6. 独立恢复异步副本和派生服务

为副本选择经过验证的初始化与增量接续方法。使用预灌数据时，必须能够证明快照与增量起点衔接；不能同时重复导入，也不能跳过尚未同步的变更。若原方法要求持续停写且会超出主服务预算，应提前改用允许主服务恢复后的同步路线。

副本的数据完整性、新鲜度、权限和业务读取达到标准后再放行。未达标的副本继续维护或退出流量分配，不重新停止已经健康的主服务。若业务确实要求同步确认，则应将这项依赖写入主服务恢复条件并纳入预算。

### 7. 恢复后完成收尾与观察

异机备份、全面巡检、深度一致性检查、旧链路退役和材料归档按优先级后置。新旧任务的启停情况需要逐项确认，尤其是备份、导出、队列和定时任务，不能只恢复应用进程。

观察错误率、请求延迟、资源占用和复制延迟。观察周期应覆盖有代表性的流量和后台任务，不把重启后的短暂低占用当成长期问题已经解决。收尾任务失败时，单独记录其影响，不让已恢复的主服务重新等待。

达到预定观察条件后，再按保留周期清理旧数据、镜像、临时存储和复制资源。清理必须有明确对象与恢复依据，不与恢复入口的操作绑定。

### 停止和回退规则

- 同一变更只允许一个控制执行器，防止重复迁移和重复传输。每步记录开始、结束、退出码和产物位置；每次尝试保留独立日志。
- 每步有整体耗时上限，连接超时不能代替步骤超时。达到无进展时限后停止当前尝试，核对状态，再选择重试、独立恢复或回退。
- 达到回退决策点时执行事先约定的策略。延长维护窗口必须说明已经完成的步骤、继续等待的理由、预计时间和仍可用的回退路径，不能默认不断重试。
- 尚未接收新写入时，先确认旧数据仍是有效恢复源，再恢复旧版本。已有新写入时，必须保留或回迁这些写入；不能简单改回旧连接而丢失变更。
- 用户取消某项工作后，立即从后续队列移除，并确认本地进程、远端子进程及传输是否结束。停止等待工具输出不等于任务已经停止。
- 现场发现新的业务问题时，单独记录；除非阻碍本次正确恢复，不在维护窗口中扩大修改范围。

状态报告至少区分“数据切换完成”“应用就绪”“主服务对外恢复”“异步链路恢复”和“收尾完成”。每次更新说明已完成的状态、当前阻塞、已用时间、下一步及是否接近回退决策点。阶段标记只表示本阶段的事实，主服务标记不得暗含异步副本或备份下载的完成条件。

提交前，检查文件内容、提交信息、附件和新增历史，确认只包含通用流程、代码与脱敏示例。实际操作记录即使没有密码，也可能暴露网络拓扑、账号映射、目录、容量和复制状态，应保留在内部目录。若误提交了实际环境资料，先在内部留存，再撤回或重写尚未发布的相关提交；远端已发布的历史清理需要单独安排，普通删除文件不能消除历史中的内容。
