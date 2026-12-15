# 插件版本更新 API

`/api/update` 保存并提供插件稳定版的最新发布信息。GET 提供版本查询；POST 仅在可写主站使用，供 GitHub Actions 发布工作流调用。

## 查询

```http
GET /api/update?channel=stable
```

成功返回 HTTP 200，响应只有以下公开字段：

```json
{
  "channel": "stable",
  "version": "0.19.0",
  "releaseUrl": "https://github.com/BilibiliSponsorBlock/plugin/releases/tag/0.19.0",
  "publishedAt": "2026-01-01T00:00:00.000Z"
}
```

省略 `channel` 时默认为 `stable`。其他渠道、空渠道、重复渠道参数返回 400；尚未发布返回 404。数据库不可用时返回 503。响应使用 `Cache-Control: no-store`，忽略条件请求缓存头，不返回 304。反向代理/CDN 也应遵循此设置，不为 `/api/update` 添加缓存规则。

## 发布

```http
POST /api/update
Authorization: Bearer <UPDATE_PUBLISH_KEY>
Content-Type: application/json

{"channel":"stable","version":"0.19.0","releaseUrl":"https://github.com/BilibiliSponsorBlock/plugin/releases/tag/0.19.0"}
```

首次发布、升级、相同发布重试都返回 HTTP 200 和上述完整对象。`publishedAt` 由服务器生成；重试不改变它，客户端提交的时间戳不被采用。

- 版本必须为字符串，包含 1–4 段数字，各段为 0–65535，不允许前导零、空白、负数、预发布后缀或构建后缀。
- 比较时各段转为数字并补零到四段，因此 `0.19`、`0.19.0`、`0.19.0.0` 比较相等；响应保留首次接受的版本表示。建议工作流始终使用 manifest 原始规范版本。
- URL 必须精确为 `https://github.com/BilibiliSponsorBlock/plugin/releases/tag/<version>` 或相同路径的 `v<version>`。不接受其他仓库、域名、协议、端口、用户信息、查询参数、片段、转义形式或尾随斜线。
- 版本降级返回 409；比较相同版本且 URL 完全相同是幂等重试，返回原记录；相同版本但 URL 不同返回 409。切换 `v` 前缀或版本段数也会改变 URL，不能覆盖现有同版本记录。
- 缺少或错误 Bearer 密钥返回 401；无效请求返回 400；主站数据库不可用返回 503。
- `readOnly` 节点拒绝 POST，返回 405 和 `Allow: GET, HEAD, OPTIONS`。发布必须定向到可写主站。

## 专用密钥配置

主站进程读取独立环境变量 `UPDATE_PUBLISH_KEY`，至少 32 个字符且不包含空白，建议使用密码学安全随机生成的 32 字节以上十六进制或 base64url 字符串。缺少、过短或包含空白的配置会禁用发布并返回 503，GET 不受影响。

密钥不复用管理用户 ID 或管理密钥，不进入 `config.json5`、数据库、API 响应或请求日志。鉴权使用 SHA-256 固定长度摘要及 `timingSafeEqual` 比较。

占位示例（部署前必须替换）：

```sh
export UPDATE_PUBLISH_KEY='<RANDOM_PUBLISH_SECRET_AT_LEAST_32_CHARACTERS>'
```

`docker/compose.prod.yml` 已将 `${UPDATE_PUBLISH_KEY:-}` 显式传入 server 容器。使用现有部署命令启动对应 CI/CD 镜像前，通过受控环境或不入库的 Compose env 文件提供密钥；只设置宿主机变量而不向容器传递并不会生效。自定义 Compose/systemd 也需显式向应用进程传递此变量。变更后需重建容器或重启进程以加载新环境。

GitHub Actions 使用仓库或环境 Secret 保存相同密钥；主站根地址由工作流变量（例如 `UPDATE_SERVER_URL`）提供。先完成 GitHub release 发布，再携带 Bearer 密钥 POST `/api/update`。避免 `set -x`、输出 Authorization、在 URL 中传密钥或打印完整请求配置。网络失败/503 可重试；相同版本和 URL 的重试安全，409 应作为发布冲突处理。服务端只验证 URL 格式，不向 GitHub 查询 release 是否存在。

## 持久化与并发

使用现有 PostgreSQL public schema 的 `extensionUpdates` 表，每个渠道一行，字段为 `channel`（主键）、`version`、`releaseUrl`、`publishedAt`。该表不存储密钥。

`databases/_upgrade_sponsorTimes_46.sql` 按仓库现有迁移流程创建表并将 public schema 版本升级为 46。新数据库同样通过迁移链建表。主站启动在可写模式下应用迁移。

发布在主连接的单个事务内取得 PostgreSQL transaction advisory lock，再读取、比较并写入。锁覆盖尚无记录的首次插入，并跨连接、进程和工作实例生效；升级判断不会读副本，避免并发请求将版本降级。事务失败回滚，成功记录经数据库持久化，重启应用不会丢失。
