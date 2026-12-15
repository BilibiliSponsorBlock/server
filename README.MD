# Bilibili Sponsor Block服务端

Bilibili Sponsor Block是一个帮你跳过视频中恰饭部分的浏览器插件。本项目是插件的服务端代码。更详细的展示和安装请参考 <https://github.com/BilibiliSponsorBlock/plugin>。

生产部署使用 Docker。

## Web 管理端

主站和镜像站均从 `/admin/` 进入，需要启用 Redis。主站使用 `adminUserID`，镜像站使用独立的 `mirror.adminUserID`。已有管理员可沿用原 ID。新建身份时运行 `bsb admin-id`，将 `Configuration hash` 写入该站配置，私密保存 `Login ID`。首次访问输入原始 ID 并设置密码，之后用 ID 和密码登录。

主站可搜索和管理视频片段、管理用户、查看镜像版本和测活时间，并在 `/admin/nodes` 签发或撤销镜像邀请。镜像站可查看同步进度和游标，手动请求同步和查询公开片段。详见[管理端使用说明](doc/Admin.md)。

# Docker 一键部署

需要 Linux x86_64、Docker Engine 和 Docker Compose **2.24.0 或更新版本**。主站在仓库根目录执行下列命令，镜像节点也可以在空目录中用 `wget` 下载部署文件。公网访问通过 HTTPS 反向代理转发到本机 `127.0.0.1:9876`，主站必须能通过镜像节点的公网 HTTPS 地址访问该节点。

主站和镜像节点默认使用 [GHCR 发布的镜像](https://github.com/BilibiliSponsorBlock/server/pkgs/container/server-go) `ghcr.io/bilibilisponsorblock/server-go:latest`，需要固定版本时，可用 `BSB_IMAGE` 指定完整镜像标签或 digest。部署前请按 [CI 产物部署](doc/Production-Deployment.md#ci-产物部署)核对目标提交、检查结果和镜像 digest。

以下步骤用于首次部署。已有节点升级前请核对[数据库版本与回退流程](doc/Production-Deployment.md)，保留原 Compose project、配置和节点身份卷。旧版镜像 Compose 的数据库卷需要先[迁移到 PostgreSQL 18 默认目录](doc/Mirror.md#数据库卷升级)。

## Mirror 镜像节点

这套 Compose 会一起启动 **PostgreSQL 18、Redis 7 和 mirror 服务**，数据库、节点身份和镜像文件保存在 Docker 持久卷中。

**启动前请先配置 [Nginx HTTPS 反向代理](config/nginx.conf)。** 主站和镜像节点均可使用该示例。将 `mirror.example.com` 替换为本站域名，填写对应的证书和私钥路径。示例适用于 Nginx 与服务运行在同一台主机、后端端口为 `9876` 的部署。

如果 Nginx 已在 `http` 块中包含 `/etc/nginx/conf.d/*.conf`，可将修改后的示例保存为 `/etc/nginx/conf.d/bsb.conf`，执行 `sudo nginx -t && sudo nginx -s reload`。首次同步期间 `/api/ready` 可能返回 503，仍需允许主站访问 `/api/mirror/challenge`。

**可以拉取 Docker Compose 文件后，自行修改，使用自己本地的 PostgreSQL 和 Redis。**

### 方式一：交互式部署

首次部署需要 Bash 和 OpenSSL。先在主站获取邀请 Token，再在空目录执行以下命令。

1. clone 完整仓库

```sh
git clone --branch golang https://github.com/BilibiliSponsorBlock/server . &&
bash docker/setup-mirror.sh
```

2. 只下载部署文件，在空目录执行以下命令。

```sh
ref=golang
base="https://raw.githubusercontent.com/BilibiliSponsorBlock/server/$ref"
mkdir docker &&
  wget -P docker "$base/docker/setup-mirror.sh" "$base/docker/compose.mirror.yml" &&
  bash docker/setup-mirror.sh
```

1. 输入本节点的公网 HTTPS 地址，例如 `https://mirror.example.com`，可带端口。使用公网 IP 时，可信证书的 SAN 必须包含该 IP。
2. 输入节点名称，直接回车使用 `Mirror`。
3. 粘贴完整 Token，输入时不会回显。

[脚本](docker/setup-mirror.sh) 自动生成 PostgreSQL 密码，校验配置后保存到 `docker/` 上一级的 `.env`（权限 `0600`），再拉取镜像并启动全部三个服务。首次同步完成后，访问本节点的 `/api/ready` 应返回 HTTP 200。

**请保密备份 `.env` 和 `bsb-mirror_node-state` 卷。** 再次执行同一脚本会复用配置并拉取镜像，启动失败后也可直接重试。需要调整配置时编辑 `.env`，保留首行标记和数据库密码。

### 方式二：一键部署（本机已有 PG 和 Redis 的情况下）

使用包含可选配置文件功能的镜像时，可以直接用 `-e` 注入变量，无需创建或挂载 `config.json5`。以下示例假设已有 `bsb-mirror` 网络，容器在该网络中可访问 PostgreSQL 和 Redis。按实际情况修改网络、地址和用户名。

```sh
read -rsp "请输入 Mirror Token: " mirror_token; echo
read -rsp "请输入 PostgreSQL 密码: " postgres_password; echo
read -rsp "请输入 Redis 密码（没有则直接回车）: " redis_password; echo

export mirror_token postgres_password redis_password

docker run -d --name bsb-mirror-server \
  --pull always \
  --network bsb-mirror --network-alias server \
  --restart unless-stopped --stop-timeout 30 \
  -p 127.0.0.1:9876:9876 \
  -e TZ=Asia/Shanghai \
  -e mode=mirror \
  -e port=9876 \
  -e mirror_publicURL=https://mirror.example.com \
  -e mirror_name='Example mirror' \
  -e mirror_token \
  -e mirror_enabled=true \
  -e mirror_backupOnStartup=true \
  -e mirror_directoryEnabled=true \
  -e mirror_stateDirectory=/var/lib/bsb/node \
  -e mirror_backupDirectory=/var/lib/bsb/backups \
  -e postgres_host=database \
  -e postgres_user=bsb \
  -e postgres_password \
  -e postgres_db=sponsorTimes \
  -e redis_enabled=true \
  -e redis_socket_host=redis \
  -e redis_socket_port=6379 \
  -e redis_password \
  -v bsb-mirror_node-state:/var/lib/bsb/node \
  -v bsb-mirror_backups:/var/lib/bsb/backups \
  -v bsb-mirror_cid-cache:/usr/src/app/databases/cache/cid \
  ghcr.io/bilibilisponsorblock/server-go:latest
```

### 方式三：手动配置后启动

在空目录中执行以下命令，下载 Compose 文件和环境变量模板。已检出仓库的用户可跳过下载步骤。示例使用 `golang` 分支，固定版本部署时请将 `ref` 改为与应用镜像对应的提交号。

```sh
ref=golang
base="https://raw.githubusercontent.com/BilibiliSponsorBlock/server/$ref"
mkdir -p docker
wget -nc -P docker "$base/docker/compose.mirror.yml"
wget -nc -P docker "$base/docker/mirror.env.example"
```

在同一目录中执行以下命令，保留已有配置。

```sh
umask 077
mkdir -p .deploy
test -f .deploy/mirror.env || cp docker/mirror.env.example .deploy/mirror.env
```

首次部署只需编辑 `.deploy/mirror.env`，填写下表中的值。

| 字段 | 填写内容 |
| --- | --- |
| `POSTGRES_PASSWORD` | 为本节点数据库设置独立的强密码 |
| `MIRROR_PUBLIC_URL` | 本节点的公网 HTTPS 地址，例如 `https://mirror.example.com` |
| `MIRROR_NAME` | 节点名称 |
| `MIRROR_TOKEN` | 首次启动前填入主站管理员在 `/admin/nodes` 签发的完整邀请 token |

Compose 设置运行模式、端口、镜像开关及数据库和 Redis 地址。默认关闭独立数据库备份。如需使用[镜像 JSON5 示例](config/mirror.json5.example)或保留已有配置，请按[可选配置文件挂载](#可选配置文件挂载)操作。

**一键拉取并启动：**

```sh
docker compose --project-directory . --env-file .deploy/mirror.env \
  -f docker/compose.mirror.yml up -d --pull always --no-build
```

首次启动会自动生成节点身份。主站验证签名和公网 HTTPS 回源后，即绑定该节点的 UUID 和公钥。请保留 `node-state` 卷和原 token，重启或升级无需重新申请。其他可见 [镜像鉴权说明](doc/Mirror.md#配置与-token)。

## 主服务端

主站 Compose 使用宿主机网络，启动应用服务并持久化节点状态、镜像快照及 CID 缓存。先按[主站部署说明](doc/Production-Deployment.md#环境依赖)准备 PostgreSQL 18 和 Redis；数据库与 Redis 由部署环境管理。

首次准备配置：

```sh
umask 077
mkdir -p .deploy
test -f .deploy/prod.env || cp docker/prod.env.example .deploy/prod.env
```

主站端口在 `.deploy/prod.env` 中预设为 `9876`。取消注释并填写 `globalSalt` 和 `postgres_*` 连接参数。需要管理后台时，按 [环境变量示例](.env.example) 设置 `redis_enabled=true`、`redis_socket_host`、`redis_socket_port` 和 `adminUserID`。已有 JSON5 配置请按[可选配置文件挂载](#可选配置文件挂载)操作。新主站的盐值可用 `openssl rand -hex 32` 生成，后续升级保持不变。S3 备份默认关闭，需要时按[配置说明](doc/Go-Server.md#配置)启用。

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

## 可选配置文件挂载

主站和镜像默认均可仅使用环境变量。**原先通过 `BSB_CONFIG_PATH` 挂载文件的部署升级时，也需追加 `-f docker/compose.config.yml`**。在对应的环境文件中设置 `BSB_CONFIG_PATH`，例如 `./.deploy/mirror.config.json5` 或 `./.deploy/prod.config.json5`，并确保文件已存在。未设置路径时，附加的 Compose 文件使用 `./config.json5`。

仅下载了镜像部署文件时，可在上面的 `base` 已设置后执行以下命令。已有配置不会被覆盖。

```sh
wget -nc -P docker "$base/docker/compose.config.yml"
wget -nc -P config "$base/config/mirror.json5.example"
test -f .deploy/mirror.config.json5 || cp config/mirror.json5.example .deploy/mirror.config.json5
```

镜像节点启动示例（主站将 `mirror.env` 和 `compose.mirror.yml` 分别替换为 `prod.env` 和 `compose.prod.yml`）。

```sh
docker compose --project-directory . --env-file .deploy/mirror.env \
  -f docker/compose.mirror.yml -f docker/compose.config.yml up -d --pull always --no-build
```

直接使用 `docker run` 时，可在镜像名之前添加 `--mount "type=bind,src=$PWD/.deploy/mirror.config.json5,dst=/usr/src/app/config.json5,readonly"`。

# Go 服务端

服务端使用 Go 1.27.5 或更高版本构建。运行时需要 PostgreSQL，启用缓存、临时 VIP 或 CID 迁移等功能时还需要 Redis。TypeScript 仅用于 `web/` 前端，构建前端需要 Node.js 26 或更高版本和 npm；后端开发和测试无需安装根目录 npm 依赖。详细配置、数据库 TLS、开发验证与迁移说明见 [Go 服务端说明](doc/Go-Server.md)。

1. 可直接设置进程环境变量，或将 [`.env.example`](.env.example) 复制为项目根目录的 `.env` 并取消所需变量的注释。也可复制 `config/config.json5.example` 为 `config.json5` 并替换占位值。详见[配置优先级](doc/Go-Server.md#配置)。
2. 执行 `make build-go` 构建 `dist/bsb`。需要托管网页时执行 `make web`。
3. 启动本地依赖后执行 `./dist/bsb`。另一个终端可执行 `./dist/bsb -healthcheck` 检查服务。显式指定 `-config FILE` 时文件必须存在。

# 目录结构

| 目录 | 用途 |
| --- | --- |
| `cmd/bsb/` | Go 服务端和镜像管理命令入口 |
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
