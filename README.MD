# Bilibili Sponsor Block服务端

Bilibili Sponsor Block是一个帮你跳过视频中恰饭部分的浏览器插件。本项目是插件的服务端代码。更详细的展示和安装请参考 <https://github.com/BilibiliSponsorBlock/plugin>。

生产部署使用 Docker。

# Docker 一键部署

需要 Linux x86_64、Docker Engine 和 Docker Compose **2.24.0 或更新版本**。在已检出目标提交的仓库根目录执行下列命令。公网访问通过 HTTPS 反向代理转发到本机 `127.0.0.1:9876`，镜像节点必须能被主站通过其 HTTPS 域名访问。

主站和 mirror **共用同一个预构建镜像**：`ghcr.io/bilibilisponsorblock/server-go`。[CI 构建工作流](.github/workflows/build-and-publish.yml)在 `master` / `golang` 分支推送时发布 `dev`，正式 tag 发布 `latest`，每次同时发布 `sha-<完整提交号>`。部署前确认目标提交的检查和镜像构建均成功，将下面的 `BSB_IMAGE` 设置为对应的 `sha-...` 标签或固定 digest；具体核验步骤见 [CI 产物部署](doc/Production-Deployment.md#ci-产物部署)。

以下步骤用于首次部署。已有节点升级应沿用原有 Compose project、配置和持久卷，参照[部署与回退流程](doc/Production-Deployment.md)。

## Mirror 镜像节点

这套 Compose 会一起启动 **PostgreSQL 18、Redis 7 和 mirror 服务**，数据库、节点身份和镜像文件保存在 Docker 持久卷中。

首次准备配置（已有文件不会被覆盖）：

```sh
umask 077
mkdir -p .deploy
test -f .deploy/mirror.env || cp docker/mirror.env.example .deploy/mirror.env
test -f .deploy/mirror.config.json5 || cp config/mirror.json5.example .deploy/mirror.config.json5
```

编辑 `.deploy/mirror.env`：

| 字段 | 填写内容 |
| --- | --- |
| `BSB_IMAGE` | 已核验的 CI 镜像，例如 `ghcr.io/bilibilisponsorblock/server-go:sha-<完整提交号>` |
| `POSTGRES_PASSWORD` | 为本节点数据库设置独立的强密码 |
| `MIRROR_PRIMARY_URL` | 上游主站的 HTTPS 地址，例如 `https://primary.example.com`，不带 `/api` |
| `MIRROR_PUBLIC_URL` | 本节点的公网 HTTPS 地址，例如 `https://mirror.example.com` |
| `MIRROR_NAME` | 节点名称 |
| `MIRROR_TOKEN` | 主站签发的 token；首次获取身份时可以暂时留空 |

**镜像节点无需配置 `globalSalt` 或 `adminUserID`。** 请勿向镜像分发主站配置。升级已有镜像时，请从镜像的配置文件和环境变量中移除这两项。镜像模式会忽略旧值。[镜像配置示例](config/mirror.json5.example) 已关闭独立数据库备份，运行模式、端口、镜像开关及数据库和 Redis 地址由 Compose 设置。

**一键拉取并启动：**

```sh
docker compose --project-directory . --env-file .deploy/mirror.env \
  -f docker/compose.mirror.yml up -d --pull always --no-build
```

默认开启 token 鉴权。首次部署没有 token 时，先在镜像机器读取持久化的节点 ID：

```sh
docker compose --project-directory . --env-file .deploy/mirror.env \
  -f docker/compose.mirror.yml exec server bsb identity
```

再在主站机器签发 token（将 `NODE_UUID` 替换为上一步的 `id`）：

```sh
docker compose --project-directory . --env-file .deploy/prod.env \
  -f docker/compose.prod.yml exec server bsb issue NODE_UUID '镜像节点名称'
```

把返回的 token 填入镜像的 `.deploy/mirror.env` 中的 `MIRROR_TOKEN`，再次执行镜像启动命令，Compose 会按新的环境配置重建应用容器。主站需已开启镜像同步并生成快照；公网 HTTPS 代理应在初始化期间也转发状态和挑战接口。首次下载、恢复和追赶增量期间 `/api/ready` 返回 503，完成后返回 200。完整说明见[镜像节点部署](doc/Mirror.md#docker-快速配置)。

## 主服务端

主站 Compose 使用宿主机网络，启动应用服务并持久化节点状态、镜像快照及 CID 缓存。先按[主站部署说明](doc/Production-Deployment.md#环境依赖)准备 PostgreSQL 18 和 Redis；数据库与 Redis 由部署环境管理。

首次准备配置：

```sh
umask 077
mkdir -p .deploy
test -f .deploy/prod.env || cp docker/prod.env.example .deploy/prod.env
test -f .deploy/prod.config.json5 || cp config/config.json5.example .deploy/prod.config.json5
```

在 `.deploy/prod.env` 中，将 `BSB_IMAGE` 设置为已核验的 CI 镜像。端口预设为 `9876`。编辑 `.deploy/prod.config.json5` 的 `postgres`、`redis` 连接信息，启用 Redis，并将 `globalSalt` 和 `adminUserID` 替换为实际值；无管理员时将 `adminUserID` 留空。新主站的盐值可用 `openssl rand -hex 32` 生成，后续升级保持不变。S3 备份默认关闭，需要时按[配置说明](doc/Go-Server.md#配置)启用。

如果这台主站需要接入 mirror 节点，在 `.deploy/prod.env` 中设置：

```dotenv
MIRROR_ENABLED=true
MIRROR_BACKUP_ON_STARTUP=true
```

**一键拉取并启动：**

```sh
docker compose --project-directory . --env-file .deploy/prod.env \
  -f docker/compose.prod.yml up -d --pull always --no-build
```

启动后检查就绪状态与版本：

```sh
curl --fail http://127.0.0.1:9876/api/ready
curl --fail http://127.0.0.1:9876/api/status
docker compose --project-directory . --env-file .deploy/prod.env \
  -f docker/compose.prod.yml logs --tail 100 server
```

mirror 也可使用相同的就绪接口，并将日志命令里的环境文件和 Compose 文件换为 mirror 对应路径。`.deploy/` 中的配置、密码和 token 仅保存在部署机器上。

# Go 服务端

服务端使用 Go 1.27.5 或更高版本构建。运行时需要 PostgreSQL，启用缓存、临时 VIP 或 CID 迁移等功能时还需要 Redis。TypeScript 仅用于 `web/` 前端，构建前端需要 Node.js 26 或更高版本和 npm；后端开发和测试无需安装根目录 npm 依赖。详细配置、数据库 TLS、开发验证与迁移说明见 [Go 服务端说明](doc/Go-Server.md)。

1. 在项目根目录准备 `config.json5`，可复制 `config/config.json5.example` 并替换占位值。需要覆盖配置时，可将 [`.env.example`](.env.example) 复制为同目录的 `.env`，只取消需要的变量注释。详见[配置优先级](doc/Go-Server.md#配置)。
2. 执行 `make build-go` 构建 `dist/bsb`。需要托管网页时执行 `make web`。
3. 启动本地依赖后执行 `./dist/bsb -config config.json5`。另一个终端可执行 `./dist/bsb -config config.json5 -healthcheck` 检查服务。

# 目录结构

| 目录 | 用途 |
| --- | --- |
| `cmd/bsb/` | Go 服务端和镜像管理命令入口 |
| `cmd/dbtool/` | Go 数据库切换、回退和校验工具 |
| `internal/server/` | Go 业务逻辑、嵌入式 SQL、默认配置和原生测试 |
| `web/` | React + TypeScript + shadcn 网站前端，构建后由 Go 托管 |
| `test/` | Go 黑盒 HTTP 与进程测试，以及测试覆盖说明 |
| `config/` | 带注释的 JSON5 配置示例和隔离测试配置 |
| `databases/` | 数据库建表与升级 SQL |
| `docker/` | 应用 Dockerfile、主站和镜像节点 Compose、容器入口脚本及部署环境变量示例 |
| `containers/` | 备份、错误页等辅助镜像 |
| `doc/` | 接口、部署和[数据库结构](doc/DatabaseSchema.md) |

# 开发验证

执行 `make test-go` 运行 Go 测试，未设置 `BSB_GO_TEST=1` 时会跳过依赖 PostgreSQL、Redis 的集成用例。完整验证使用隔离的回环依赖服务，再执行 `make check-go`，具体连接与环境变量见[隔离测试](doc/Go-Server.md#隔离测试)。测试覆盖范围和旧测试迁移边界见 [TEST_BASELINE](test/TEST_BASELINE.md)。

前端依赖独立安装：`npm ci --prefix web`。使用 `npm --prefix web run dev` 开发，`npm --prefix web run build` 构建；`make web` 会安装前端依赖并构建。

# 服务端文档

| 任务 | 文档与常用章节 |
| --- | --- |
| 本地运行和测试 | [Go 服务端](doc/Go-Server.md) · [配置](doc/Go-Server.md#配置) · [隔离测试](doc/Go-Server.md#隔离测试) |
| 修改片段业务 | [片段架构](doc/Segment-Architecture.md) · [分类配置](doc/Segment-Architecture.md#分类配置) · [CID 替换与片段迁移](doc/Segment-Architecture.md#cid-替换与片段迁移) |
| 查表和核对统计 | [数据库结构](doc/DatabaseSchema.md) · [每日跳过统计](doc/DatabaseSchema.md#每日跳过统计) · [计数与汇总](doc/Go-Server.md#计数与汇总) |
| 部署和升级主站 | [主站部署](doc/Production-Deployment.md) · [CI 产物部署](doc/Production-Deployment.md#ci-产物部署) · [迁移与回退](doc/Production-Deployment.md#服务迁移与升级流程) |
| 运维独立镜像 | [镜像节点](doc/Mirror.md) · [同步接口](doc/Mirror.md#http-协议-v3) · [手动接管](doc/Mirror.md#手动接管与回退) |

# 协议

本项目遵循 AGPL-3.0 开源协议。
