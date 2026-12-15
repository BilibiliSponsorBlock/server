# 网站构建与托管

网站由 `web/` 中的 Vite React 项目构建，后端 Express 在同一来源下提供页面与 `/api/` 接口。运行服务时，工作目录应为 server 根目录；这与现有 `config.json5` 和数据库路径约定相同。网站文件固定从该目录下的 `web/dist` 提供，不会将仓库根目录作为静态目录。

## 本地构建

使用项目规定的 Node.js 22，在 server 根目录运行：

```sh
npm ci
npm ci --prefix web
npm run build
```

`npm run build` 先编译服务端，再运行前端的 `tsc -b && vite build`。也可单独使用 `npm run tsc` 和 `npm run web:build`。前端开发命令为 `npm run web:dev`；Go 后端使用 `make run-go`，保留的 TypeScript 后端使用 `npm start`。原 Nodemon 自动重启与 NYC 覆盖率命令已移除。

`npm test` 保持原来的命令内容和配置模式识别方式。前端有独立的依赖和锁文件，根目录不增加前端运行依赖。

## HTTP 契约

以下为 Express 的托管规则。Go 服务端还支持直接访问 `/install` 和 `/install/`，详见 [Go 服务端](Go-Server.md)。

- `GET /`、`GET /rank`、`GET /community` 返回 `web/dist/index.html`，支持直接打开、刷新和查询参数；这些页面也支持 HEAD。
- 构建资源从 `web/dist` 对应路径提供，例如 `/assets/...`；浏览器在使用缓存文件时需要重新验证，便于部署后更新页面与资源。
- 未注册的 `/api` 路径返回 404，绝不回退到前端页面。即使构建目录意外含有 `api/` 文件，该命名空间仍由后端保留。
- 不存在的资源及其他未知页面路径返回 404；仅上述三个页面路径支持 SPA 回退。POST 等方法不会返回 SPA 首页。
- 点文件不提供访问；根目录的配置、服务端源码和依赖不属于静态目录。`web/dist` 内的正常文件是公开构建产物，不应放入机密文件。
- 如果尚未构建前端或缺少 `index.html`，页面返回 404，API 服务仍可启动和工作。

新增 `GET /api/overview` 与 `GET /api/leaderboard` 使用现有 IP 限流中间件，各自每分钟最多 60 次请求，Redis 前缀分别为 `rl:overview:` 与 `rl:leaderboard:`，互不占用额度。沿用统计接口的 `passOnStoreError` 行为。

这两个接口在 JSON 解析、ETag 处理和限流之前默认设置 `Cache-Control: no-store`，同时移除请求中的 `If-None-Match` 与 `If-Modified-Since`，避免其他接口的缓存验证误命中。成功结果由接口实现使用统计缓存辅助函数设置快照剩余有效期；解析、限流和业务错误保持 `no-store`。

## CI 与镜像

检查工作流分别安装根目录和 `web/` 的锁定依赖，并构建前端，再运行原有 lint 和服务端测试。

`docker/Dockerfile` 使用独立的 Node.js 22 `web-builder` 阶段执行前端 `npm ci` 和构建，运行镜像仅复制该阶段的 `/web/dist` 到 `/usr/src/app/web/dist`，不会复制前端 `node_modules`。`.dockerignore` 排除本地前端依赖和构建目录，确保镜像产物来自镜像构建阶段。现有发布工作流通过该 Dockerfile 自动构建前后端，无需预先生成或上传本地 `web/dist`。

此文档仅说明构建与托管；生产发布仍遵循仓库 `AGENTS.md` 与现有生产部署文档规定的 CI/CD 流程。

## 验证

`test/cases/webHosting.ts` 使用操作系统临时目录创建最小网站文件，并在本机随机端口运行隔离的 Express 实例，覆盖首页、资源、HEAD、深链、404 隔离、私有文件边界以及缺少构建产物时的 API 可用性。测试不修改真实 `web/dist`，结束时删除临时目录。

可独立运行这组无数据库依赖的托管测试：

```sh
npx mocha --require ts-node/register test/cases/webHosting.ts
```

常规 `npm test` 也会按现有机制发现此测试文件。
