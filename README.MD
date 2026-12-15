# Bilibili Sponsor Block服务端

Bilibili Sponsor Block是一个帮你跳过视频中恰饭部分的浏览器插件。本项目是插件的服务端代码，移植自YouTube的[Sponsor Block](https://github.com/ajayyy/SponsorBlockServer)。更详细的展示和安装请参考 <https://github.com/BilibiliSponsorBlock/plugin>。

生产部署使用 Docker；从零部署请阅读下面的部署文档。本地开发步骤不等同于生产部署步骤。

本项目（包括此文档）正在开发中，更多功能敬请期待。

# 客户端

浏览器插件客户端的项目地址: <https://github.com/BilibiliSponsorBlock/plugin>

# Go 服务端

`golang` 分支使用 Go 1.25 或更高版本构建后端。运行时需要 PostgreSQL，启用缓存、临时 VIP 或 CID 迁移等功能时还需要 Redis。前端仍使用 Node.js 22 和 npm 构建。详细配置、数据库 TLS、开发验证与兼容性差异见 [Go 服务端说明](doc/Go-Server.md)。

1. 在项目根目录准备 `config.json5`，可参考 `config/config.json5.example` 并替换占位值，保留其中的注释。配置支持 JSON5，兼容普通 JSON。`public` 和 `private` 使用同一数据库。Go 默认关闭 PostgreSQL TLS。跨主机连接建议设置 `postgres.sslmode=verify-full` 并核对证书。
2. 执行 `make build-go` 构建 `dist/bsb`。需要托管网页时执行 `make web`。
3. 启动本地依赖后执行 `./dist/bsb -config config.json5`。另一个终端可执行 `./dist/bsb -config config.json5 -healthcheck` 检查服务。

# 开发

`make run-go` 重新编译并启动服务。`make check-go` 需要专用的本地 PostgreSQL 与 Redis、原项目测试依赖和构建好的网页。请按 [隔离测试步骤](doc/Go-Server.md#隔离测试) 设置环境。`npm start` 和 `npm test` 仍对应原 TypeScript 服务，Nodemon 自动重启和 NYC 覆盖率命令已移除。

# 目录结构

| 目录 | 用途 |
| --- | --- |
| `cmd/bsb/` | Go 服务端和镜像管理命令入口 |
| `internal/server/` | Go 业务逻辑、嵌入式 SQL、默认配置和原生测试 |
| `src/` | 原 TypeScript 后端，保留用于兼容性对照 |
| `web/` | React + shadcn 网站前端，构建后由后端托管 |
| `test/` | 测试用例、Mock 和测试工具 |
| `config/` | 带注释的 JSON5 配置示例，以及 Go / TypeScript 共用的测试配置 |
| `databases/` | 数据库建表与升级 SQL |
| `docker/` | 应用 Dockerfile、生产 Compose、容器入口脚本和本地依赖服务配置 |
| `containers/` | 备份、错误页等辅助镜像 |
| `deploy/` | 主站部署配置样例及 Nginx 配置 |
| `scripts/` | 运维、数据库迁移和基准测试脚本 |
| `doc/` | 接口、部署和[数据库结构](doc/DatabaseSchema.md)文档 |
| `plan/` | 重构与工程化计划 |

所有 npm 命令从项目根目录执行。实际运行配置仍为根目录的 `config.json5`（不提交到 Git）。`npm test` 自动读取 `config/ci.json5`，默认连接 `127.0.0.1:5432` 的 PostgreSQL，使用账号 `ci_db_user`、密码 `ci_db_pass` 和数据库 `bsb_test_ci`；测试也需要可用的 Redis。请预先准备专用测试数据库及对应账号权限，测试会重置测试数据。保留 `TEST_POSTGRES=1` 选择 `config/ci.json5` 的兼容入口，两种测试入口共用同一份配置。

应用镜像的构建上下文仍是项目根目录，Dockerfile 路径改为 `docker/Dockerfile`。CI 构建工具需显式指定该路径。

生产 Compose 保留海外版，统一命名为 `docker/compose.prod.yml`。从根目录调用时须带 `--project-directory .`，保持构建上下文、配置挂载和相对环境变量路径不变，例如：

```sh
docker compose --project-directory . -f docker/compose.prod.yml config --quiet
```

此命令需要先提供 Compose 要求的环境变量。生产发布须遵循[CI 产物部署流程](doc/Production-Deployment.md#ci-产物部署)。

镜像节点的 Docker 配置、每日 PostgreSQL 备份、双向同步、鉴权和接管流程见[镜像部署与同步说明](doc/Mirror.md)。

Go 后端支持 PostgreSQL 本地归档、镜像业务快照及[加密 ZIP 备份](doc/Database-Backups.md)。支持在 `config.json5` 中指定受信任的 HTTPS S3 兼容存储，上传前使用 `dumpDatabase.s3Upload.zipPassword` 加密。开启 `mirror.cleanupManagedBackups` 可按保留期清理本节点已登记并通过校验的快照。完整归档包含私有数据，必须限制访问。

# API 文档

移植部分的代码暂时没有接口文档，可以暂时参考[原项目文档](https://wiki.sponsor.ajay.app/index.php/API_Docs)

## CID 替换与片段迁移

主站支持通过 `POST /api/cidReplacement` 上报同一 BV 的单 P 视频更换 CID。服务端验证新旧预览后，只迁移通过检查的片段，保留 UUID、投票和播放次数；证据不足的片段留在旧 CID。

接口、判定标准、原子写入、缓存限制及客户端接入见 [CID 迁移说明](doc/CID-Migration.md)。

## 插件版本更新与发布密钥

- `GET /api/update?channel=stable`：公开查询最新稳定版，无需密钥。
- `POST /api/update`：发布版本信息，必须携带 `Authorization: Bearer <UPDATE_PUBLISH_KEY>`，且服务端不能处于 `readOnly` 模式。

后端从**进程环境变量**读取 `UPDATE_PUBLISH_KEY`，不从 `config.json5` 读取。请设置至少 32 字符、不含空白的专用随机密钥，并在插件 GitHub 仓库的 **Settings → Secrets and variables → Actions → Secrets** 中添加同名 Secret，值必须与后端完全一致。

使用生产 Compose 时，将以下配置加入现有部署使用的环境变量文件，再填入实际密钥：

```dotenv
# 与插件仓库的 UPDATE_PUBLISH_KEY Secret 一致；留空会禁用版本发布。
UPDATE_PUBLISH_KEY=
```

`docker/compose.prod.yml` 已将此变量传入后端容器。环境变量文件通过 Compose 的 `--env-file` 指定，或按 Compose 规则加载项目根目录的 `.env`。修改后需按正常部署流程重新创建后端容器，单纯 `docker restart` 不会加载新的环境变量。直接运行服务时，需由 shell 或进程管理器设置环境变量，应用不会自动读取 `.env` 文件。

插件仓库还需在 Actions 的 **Variables** 中配置 `UPDATE_SERVER_URL`，填写本后端的 HTTPS 根地址，**不包含 `/api/update`**；发布工作流会自动追加接口路径。密钥缺失、少于 32 字符或包含空白时，POST 返回 `503 publishing_disabled`，公开查询不受影响。密钥仅用于发布，不会进入插件包；不要将真实密钥或包含密钥的环境变量文件提交到 Git。

版本数据通过第 46 号数据库迁移持久化保存。完整请求示例、鉴权和版本防回退规则见 [插件版本更新 API](doc/Extension-Update-API.md)。

# 部署文档

- [分类配置](doc/Category-Configuration.md)：统一分类定义、动作、来源和旧配置迁移。
- [主站构建与部署](doc/Production-Deployment.md)：环境依赖、应用配置、构建发布和运行检查。


# 自动构建 Docker 镜像

后端使用两个独立工作流：

- [Server checks](.github/workflows/checks.yml)：使用 Go、Node.js 22、PostgreSQL 18 和 Redis 7，运行原版回归、Go 竞态检测和跨进程 HTTP 测试。
- [Build and publish server](.github/workflows/build-and-publish.yml)：构建并发布 Docker 镜像，不依赖检查工作流的结果。

| 触发方式 | 检查 | 镜像构建与发布 |
| --- | --- | --- |
| 推送到 `golang` | 运行 | 独立运行，发布 `dev`、`sha-<完整提交号>` |
| 推送到 `master` | 运行 | 独立运行，发布 `dev`、`sha-<完整提交号>` |
| 推送新建的 Git tag（例如 `v0.2.0`） | 不运行 | 发布 `latest`、`sha-<完整提交号>` |
| 在 Go 版本的标签上发布正式 GitHub Release | 不运行 | 发布 `latest`、`sha-<完整提交号>` |
| 针对 `master` 的 PR | 运行 | 不运行 |

此表适用于包含 Go 工作流的提交。`golang` 和 `master` 的分支推送分别触发检查和镜像构建，两个工作流独立执行。手动构建仅支持这两个分支。沿用原有新 Git 标签推送即发布 `latest` 的规则，也支持从已有标签发布正式 GitHub Release。更新或删除 Git 标签、在标签上手动构建均不发布。发布 Go 版本时，请确认标签指向包含 Go 工作流的提交。旧版分支的镜像仍使用原有 `server` 包。

镜像构建以仓库根目录为上下文，使用 `docker/Dockerfile` 生成 `linux/amd64` 镜像。Dockerfile 分阶段构建 React 前端和 Go 二进制，运行镜像包含 PostgreSQL 18 客户端工具。镜像推送到 GitHub Container Registry：

```text
ghcr.io/bilibilisponsorblock/server-go:dev
ghcr.io/bilibilisponsorblock/server-go:latest
ghcr.io/bilibilisponsorblock/server-go:sha-<完整提交号>
```

包名固定为 `server-go`，命名空间为小写的 GitHub 仓库所有者。发布使用 `GITHUB_TOKEN` 的 `packages: write` 权限，无需额外配置 PAT；仓库或组织策略需允许发布 Packages。首次发布后，可在 GitHub Packages 设置中将镜像设为 Public，以允许匿名拉取；私有镜像拉取需要另行认证。

每次发布会在 Actions 运行摘要中记录镜像标签和 digest。正式部署使用已验证提交的 SHA 标签或 digest，具体流程见[主站部署文档](doc/Production-Deployment.md#ci-产物部署)。工作流只发布镜像，不自动更新服务器。

# 协议

本项目遵循 AGPL-3.0 开源协议。
