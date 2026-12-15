# Bilibili Sponsor Block服务端

Bilibili Sponsor Block是一个帮你跳过视频中恰饭部分的浏览器插件。本项目是插件的服务端代码，移植自YouTube的[Sponsor Block](https://github.com/ajayyy/SponsorBlockServer)。更详细的展示和安装请参考 <https://github.com/BilibiliSponsorBlock/plugin>。

生产部署使用 Docker；从零部署请阅读下面的部署文档。本地开发步骤不等同于生产部署步骤。

本项目（包括此文档）正在开发中，更多功能敬请期待。

# Go 服务端

服务端使用 Go 1.25 或更高版本构建。运行时需要 PostgreSQL，启用缓存、临时 VIP 或 CID 迁移等功能时还需要 Redis。TypeScript 仅用于 `web/` 前端，构建前端需要 Node.js 22.12.0 或更高版本和 npm；后端开发和测试无需安装根目录 npm 依赖。详细配置、数据库 TLS、开发验证与迁移说明见 [Go 服务端说明](doc/Go-Server.md)。

1. 在项目根目录准备 `config.json5`，可复制 `config/config.json5.example` 并替换占位值，保留其中的注释。配置支持 JSON5，兼容普通 JSON。`public` 和 `private` 使用同一数据库。Go 默认关闭 PostgreSQL TLS。跨主机连接建议设置 `postgres.sslmode=verify-full` 并核对证书。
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
| `docker/` | 应用 Dockerfile、主站和镜像节点 Compose、容器入口脚本及镜像环境变量示例 |
| `containers/` | 备份、错误页等辅助镜像 |
| `scripts/` | 运维、数据库备份和 SQL 维护脚本 |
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
