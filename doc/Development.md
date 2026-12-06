# 开发指南

## 环境要求

- Node.js 22、Git 和 npm。
- PostgreSQL 16 与 Redis 7。服务端使用 PostgreSQL；公开与私有数据位于同一数据库的 `public` 和 `private` schema。
- 所有 npm 命令从仓库根目录执行。

## 安装和运行

安装锁文件指定的依赖：

```sh
npm ci
```

复制 `config/config.json.example` 到仓库根目录的 `config.json`，编辑数据库、Redis 和本地运行设置，并删除示例中的注释，使配置成为合法 JSON。`config.json` 已列入 `.gitignore`，不要提交凭据。

启动开发依赖时，可在两个终端分别运行：

```sh
npm run postgres:docker
npm run redis:docker
```

这些命令使用本地测试凭据和默认端口，只应用于可丢弃的开发环境。若使用它们运行 `npm run dev`，请把 `config.json` 中 PostgreSQL 的用户和密码设为 `ci_db_user` / `ci_db_pass`，并启用 Redis、连接 `127.0.0.1:6379`；数据库可使用配置中的 `db` 名称，应用会按配置创建数据库和 schema。也可以连接自己准备的 PostgreSQL 和 Redis 实例。运行服务：

```sh
npm run dev
```

开发模式会在服务端文件变更后自动重启。`npm start` 以普通启动方式运行服务；`npm run web:dev` 启动前端开发服务器。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `npm run dev` | 启动自动重载的服务端 |
| `npm start` | 启动服务端 |
| `npm run tsc` | 编译检查服务端 TypeScript |
| `npm run lint` | 检查服务端和测试代码 |
| `npm test` | 编译并运行服务端测试 |
| `npm run web:dev` | 启动前端开发服务器 |
| `npm run web:build` | 编译前端静态资源 |
| `npm run build` | 编译服务端并构建前端 |

## 测试数据库

默认测试配置为 `config/test.json`，连接 `localhost:5432` 的 PostgreSQL，使用账号 `ci_db_user`、密码 `ci_db_pass` 和数据库 `bsb_test_ci`；测试也需要本地 Redis。若使用其他环境，可编辑测试配置。`TEST_POSTGRES=1` 仍会选择兼容配置 `config/ci.json`。

测试会重建测试 schema 并清空测试数据。必须使用专用、可丢弃的测试数据库和测试账号，切勿指向生产库、共享开发库或含有重要数据的数据库。

## 代码目录

| 目录 | 用途 |
| --- | --- |
| `src/` | 服务端 API、业务逻辑、数据访问和类型定义 |
| `web/` | React + Vite 前端，构建后由服务端托管 |
| `test/` | 服务端测试、Mock 和测试工具 |
| `config/` | 本地配置示例、测试、Nodemon 和覆盖率配置 |
| `databases/` | PostgreSQL 建表和版本迁移 SQL |
| `docker/` | 应用 Dockerfile、Compose 和容器入口脚本 |
| `containers/` | 备份、错误页等辅助容器 |
| `deploy/` | 部署配置示例与 Nginx 配置 |
| `scripts/` | 运维、数据库迁移和基准测试脚本 |
| `doc/` | API、架构、开发与运维文档 |
| `plan/` | 重构与工程化计划 |

生产 Compose 和部署流程见[主站构建与部署](Production-Deployment.md)。生产镜像必须通过项目 CI/CD 构建并部署，不要在本地或生产机自行构建上线。
