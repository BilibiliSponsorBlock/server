# 镜像部署

镜像以 `mode: mirror` 运行，通过 PostgreSQL 逻辑复制提供本地查询，提交和投票由 Nginx 转发至主站。主站不可用时，镜像仍可查询已同步的数据，但不能接管写入。

`community-mirror` 为预留角色，当前行为与 `mirror` 相同。数据库复制方案适用于受信镜像；主站应用部署见[主站构建与部署](Production-Deployment.md)。

## 环境依赖

```text
客户端 → 镜像 Nginx → 本地应用 → 本地 PostgreSQL 副本
                         └──→ 本地 Redis
             └── 写请求、指定 GET、部分查询错误 → 主站 HTTPS API

镜像 PostgreSQL → 受控加密网络 → 主站 PostgreSQL
                  建立订阅连接，接收初始数据和后续变更
```

- Linux、Git、Docker Engine 和 Docker Compose。
- 本地 PostgreSQL 16，接收主站的逻辑复制数据。
- 独立 Redis 7.x，保存本地缓存和可选的节点状态。
- 宿主机 Nginx，负责查询分流和提交回源。
- 主站的复制账号、发布清单和数据库连接地址。

PostgreSQL 和 Redis 随镜像部署，数据库存储在 Docker volume。镜像不依赖主站 Redis。

镜像的 B 站 API 首选与备用地址沿用主站的配置字段，默认直连 `https://api.bilibili.com`。主站可使用镜像机器上已有的 Nginx 中继，详见 [B 站 API 出口](Production-Deployment.md#b-站-api-出口)。

## 网络要求

镜像 PostgreSQL 需要通过受控加密链路连接主站数据库，Nginx 需要访问主站 HTTPS API。数据库订阅连接由镜像侧发起，主站无需主动连接镜像数据库。

应用通过 Docker 网络访问本地 PostgreSQL 和 Redis，Nginx 通过回环地址访问应用。使用 VPN 或隧道时，连接测试应在 PostgreSQL 容器中执行，确认容器的 DNS 和路由可用。主站 `pg_hba.conf` 的来源限制应与实际连接来源一致。

## 配置部署文件

使用[独立 Compose 配置](../deploy/mirror/compose.yml.example)部署 PostgreSQL、Redis 和应用：

```sh
git clone https://github.com/hanydd/BilibiliSponsorBlockServer.git SponsorBlockServer
cd SponsorBlockServer
umask 077
mkdir -p .deploy
cp deploy/mirror/config.json.example config.json
chmod 600 config.json
git rev-parse HEAD
git rev-parse --short=12 HEAD
```

编辑 `config.json`，将主站现有 `globalSalt` 原样填入镜像配置，并设置下文创建的只读数据库账号密码。配置项见[镜像配置示例](../deploy/mirror/config.json.example)。

创建 `.deploy/mirror.env`，填写配置文件绝对路径、Git commit 和数据库管理员密码：

```dotenv
BSB_CONFIG_PATH=/absolute/path/SponsorBlockServer/config.json
BSB_GIT_COMMIT=REPLACE_WITH_FULL_GIT_COMMIT
BSB_IMAGE_TAG=REPLACE_WITH_12_CHARACTER_COMMIT
POSTGRES_ADMIN_PASSWORD=REPLACE_WITH_A_RANDOM_ADMIN_PASSWORD
POSTGRES_IMAGE=postgres:16.15-bookworm
REDIS_IMAGE=redis:7.4.11-alpine
NODE_IMAGE=node:22.23.2-bookworm-slim
```

在仓库根目录定义 `dc` 命令并启动中间件。后续步骤使用同一 shell：

```sh
chmod 600 .deploy/mirror.env
dc() { docker compose --env-file .deploy/mirror.env -f deploy/mirror/compose.yml.example "$@"; }
dc config --quiet
dc up -d postgres redis
dc ps
dc exec redis redis-cli ping
```

`dc config --quiet` 仅验证配置，不输出展开后的密码。PostgreSQL 初始化密码只对空 volume 生效；已有数据库需要通过 SQL 修改密码。`dc down -v` 会删除数据库数据。

需要替换下载源时，在 `.deploy/mirror.env` 中设置：

```dotenv
POSTGRES_IMAGE=docker.1ms.run/library/postgres:16.15-bookworm
REDIS_IMAGE=docker.1ms.run/library/redis:7.4.11-alpine
NODE_IMAGE=docker.1ms.run/library/node:22.23.2-bookworm-slim
DEBIAN_MIRROR=http://mirrors.aliyun.com/debian
NPM_REGISTRY=https://registry.npmmirror.com
```

执行 `dc pull postgres redis` 拉取中间件镜像。Node 基础镜像在 `dc build server` 时拉取。

## 配置主站逻辑发布

以下步骤在主站数据库执行。使用一个数据库的 public/private 两个 schema，默认复制下列 13 张公共表及 private.sponsorTimes。private.config 只保存镜像本地结构版本，不加入复制。已有双库镜像需先使用[数据库切换工具](../scripts/database/cutover.cjs)迁移，具体环境的操作清单单独保留。业务表包含用户标识和封禁信息，复制账号仅授予受信节点。

主站 `postgresql.conf` 示例：

```conf
wal_level = logical
max_replication_slots = 10
max_wal_senders = 10
```

`max_replication_slots` 和 `max_wal_senders` 需覆盖现有订阅及初始同步任务。修改后重启 PostgreSQL，并确认 `listen_addresses` 包含镜像可访问的受控网络接口。

PostgreSQL 需启用 TLS 并配置服务器证书。订阅示例使用 `sslmode=require`，要求连接加密，并依赖受控链路验证节点身份。使用证书验证时，配置 `sslmode=verify-full`、匹配的域名和 CA 证书。参见 [PostgreSQL TLS 配置](https://www.postgresql.org/docs/16/libpq-ssl.html)。

在主站执行：

```sh
sudo -u postgres psql -v ON_ERROR_STOP=1 -d sponsorTimes
```

```sql
CREATE ROLE bsb_repl LOGIN REPLICATION NOSUPERUSER NOCREATEDB NOCREATEROLE;
\password bsb_repl
GRANT CONNECT ON DATABASE "sponsorTimes" TO bsb_repl;
GRANT USAGE ON SCHEMA public, private TO bsb_repl;
GRANT SELECT ON private."sponsorTimes" TO bsb_repl;

GRANT SELECT ON TABLE
  "sponsorTimes", "userNames", "categoryVotes", "lockCategories",
  "warnings", "vipUsers", "shadowBannedIPs", "shadowBannedUsers",
  "userFeatures", "portVideo", "config", "mirrors", "extensionUpdates"
TO bsb_repl;

CREATE PUBLICATION bsb_publication FOR TABLE
  "sponsorTimes", "userNames", "categoryVotes", "lockCategories",
  "warnings", "vipUsers", "shadowBannedIPs", "shadowBannedUsers",
  "userFeatures", "portVideo", "config", "mirrors", "extensionUpdates",
  private."sponsorTimes";
```

主站需先完成当前版本的数据库迁移。发布清单显式列出同步表，新增表需单独加入。

插件版本查询依赖第 46 号迁移创建的 `public."extensionUpdates"` 表。已有镜像须先导入新表的 schema-only DDL（不导入数据），再在主站运行 `scripts/database/mirror-publish.sql` 扩展发布和复制账号权限，在镜像运行 `scripts/database/mirror-refresh.sql` 授权读取并刷新订阅。逻辑复制不会自动同步 DDL。PostgreSQL 的复制权限不提供按发布清单隔离不受信账号的能力。

为缺少主键或复制标识索引的发布表设置 `REPLICA IDENTITY FULL`，支持 UPDATE 和 DELETE 同步：

```sql
SELECT format('ALTER TABLE %I.%I REPLICA IDENTITY FULL;', t.schemaname, t.tablename)
FROM pg_publication_tables t
JOIN pg_namespace n ON n.nspname = t.schemaname
JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = t.tablename
WHERE t.pubname = 'bsb_publication'
  AND c.relreplident <> 'f'
  AND NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indrelid = c.oid AND (i.indisprimary OR i.indisreplident)
  )
\gexec
```

`FULL` 会增加复制开销，大表可配置适用的主键或复制标识索引。添加 HBA 规则，将 `<MIRROR_SOURCE_CIDR>` 替换为镜像连接的来源网段：

```conf
hostssl sponsorTimes bsb_repl <MIRROR_SOURCE_CIDR> scram-sha-256
```

逻辑复制的 HBA 规则使用实际数据库名，而非 `replication` 特殊项。执行 `SELECT pg_reload_conf();` 加载规则，并检查 `pg_hba_file_rules.error`。

配置依据见 [PostgreSQL 逻辑复制参数](https://www.postgresql.org/docs/16/logical-replication-config.html)和[权限说明](https://www.postgresql.org/docs/16/logical-replication-security.html)。

## 导出结构并初始化镜像

在主站导出合并后的数据库结构。整库 schema-only 导出包含两个 schema 和扩展定义，不包含数据或订阅：

```sh
umask 077
sudo -u postgres pg_dump --schema-only --no-owner --no-acl --no-publications --no-subscriptions sponsorTimes > merged-schema.sql
```

将文件安全传到镜像仓库的 `.deploy/`。初始数据由订阅复制，不能同时向这些表导入全量数据后再使用 `copy_data=true`。

在镜像执行：

```sh
dc exec postgres psql -U postgres -v ON_ERROR_STOP=1
```

```sql
CREATE DATABASE bsb_mirror;
CREATE ROLE bsb_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
\password bsb_reader
ALTER ROLE bsb_reader SET default_transaction_read_only = on;
ALTER ROLE bsb_reader SET statement_timeout = '5s';
ALTER ROLE bsb_reader SET idle_in_transaction_session_timeout = '30s';
REVOKE ALL ON DATABASE bsb_mirror FROM PUBLIC;
GRANT CONNECT ON DATABASE bsb_mirror TO bsb_reader;
\quit
```

将只读账号密码填入 `config.json`，只设置 `postgres.db=bsb_mirror`，导入结构：

```sh
dc exec -T postgres psql -U postgres -v ON_ERROR_STOP=1 -d bsb_mirror < .deploy/merged-schema.sql
dc exec postgres psql -U postgres -v ON_ERROR_STOP=1 -d bsb_mirror
```

应用不拥有表，订阅由数据库管理员维护。结构导入后，在镜像 private.config 写入与导入结构对应的版本。例如当前私表结构版本为 15：

```sql
INSERT INTO private.config (key, value) VALUES ('version', '15');
```

通过 `cutover.cjs mirror-schema` 导入时，工具已从源端读取并写入这一行，不要重复插入。后续升级私表结构时同步维护本地版本，不通过逻辑复制提前修改版本号。应用只读取一张私有业务表和本地版本元数据：

```sql
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA private FROM PUBLIC;
GRANT USAGE ON SCHEMA public, private TO bsb_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO bsb_reader;
GRANT SELECT ON private."sponsorTimes", private.config TO bsb_reader;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public GRANT SELECT ON TABLES TO bsb_reader;
\quit
```

其他私表保留空结构，不复制投票身份或令牌数据。等待订阅表完成初始复制，并确认 public.config 和本地 private.config 的结构版本正确后启动应用。

已有发布若误包含 private.config，可执行 `mirror-publish.sql` 收窄私表发布与复制账号授权，再执行 `mirror-refresh.sql` 刷新订阅。工具保持原有 public 表清单；镜像已有的 private.config 及应用读取权限保留。刷新订阅会移除不再发布的表关系，不需要重建现有业务表。参见 [PostgreSQL ALTER SUBSCRIPTION](https://www.postgresql.org/docs/16/sql-altersubscription.html)。

## 创建订阅

先从镜像 PG 容器测试受控网络中的主站地址：

```sh
dc exec postgres psql "host=primary-db.example.com port=5432 dbname=sponsorTimes user=bsb_repl sslmode=require connect_timeout=10" -W -c 'SELECT 1;'
```

连接成功后，在镜像数据库创建订阅。替换连接串中的域名和密码；`PSQL_HISTORY=/dev/null` 禁用该会话的 psql 历史记录：

```sh
dc exec -e PSQL_HISTORY=/dev/null postgres psql -U postgres -v ON_ERROR_STOP=1 -d bsb_mirror
```

```sql
CREATE SUBSCRIPTION bsb_main_sub
CONNECTION 'host=primary-db.example.com port=5432 dbname=sponsorTimes user=bsb_repl password=REPLACE_ME sslmode=require connect_timeout=10 application_name=bsb_main_sub'
PUBLICATION bsb_publication
WITH (copy_data = true, create_slot = true, slot_name = 'bsb_main_slot');
```

每个镜像使用独立的复制槽。`CREATE SUBSCRIPTION` 在事务外执行，先复制现有数据，再持续同步变更。参见 [PostgreSQL 订阅配置](https://www.postgresql.org/docs/16/logical-replication-quick-setup.html)。

在镜像业务库查询：

```sql
SELECT srrelid::regclass AS table_name, srsubstate
FROM pg_subscription_rel
ORDER BY 1;
SELECT subname, pid, received_lsn, latest_end_lsn,
       now() - last_msg_receipt_time AS since_last_message
FROM pg_stat_subscription;
SELECT key, value FROM public.config WHERE key IN ('version', 'mirrorHeartbeat');
SELECT key, value FROM private.config WHERE key = 'version';
```

发布表的状态均为 `r` 时，初始同步完成。订阅进程应有 PID，并持续接收消息。`since_last_message` 表示最近一次收到消息距今的时间；数据新鲜度还需结合 `mirrorHeartbeat` 和业务查询判断。

## 构建和启动应用

```sh
dc build server
dc up -d --no-build server
dc ps
curl --fail http://127.0.0.1:19876/api/ready
curl --fail http://127.0.0.1:19876/api/capabilities
```

预期角色为 `mirror`、只读为 true。镜像模式禁用结构初始化、数据库迁移、业务定时任务和导出，并拒绝业务写入。数据库结构和复制由 PostgreSQL 部署流程维护。

`/api/mirror/report` 是可选的本地签名状态收集接口，不是业务数据写入；开启方式见[镜像状态协议](Mirror-Status.md)。不启用上报和收集也能正常提供查询。

## 配置 Nginx 回源

```sh
sudo apt-get install nginx ca-certificates curl
sudo cp deploy/mirror/nginx.conf.example /etc/nginx/conf.d/bsb-mirror.conf
```

如果 Nginx 启动依赖 Tailscale 网络就绪，可按需使用[启动重试示例](../deploy/mirror/nginx-startup-retry.conf.example)。该示例只适用于使用 Tailscale 的部署环境。

编辑安装后的文件：

1. 将 `mirror-app.internal:8080` 改为 `127.0.0.1:19876`。
2. 将示例中的主站 upstream、Host 和 `proxy_ssl_name` 一起替换为目标主站域名。
3. 设置镜像的监听端口和入口域名。
4. 如果启用 HTTPS，设置 `listen <端口> ssl`、域名和有效证书。证书配置可参考[主站 Nginx 示例](../deploy/primary/nginx.conf.example)。

配置里的 upstream、map、limit zone 必须位于 Nginx 的 `http` 上下文中。部署前确认没有重复定义，然后执行：

```sh
sudo nginx -t
sudo systemctl reload nginx
curl --fail http://127.0.0.1:9876/mirror/ready
```

| 请求 | 处理方式 |
| --- | --- |
| 普通 GET、HEAD API 查询 | 本地镜像应用 |
| POST、PUT、PATCH、DELETE | 主站 HTTPS 回源 |
| 投票、观看记录的 GET | 主站回源 |
| `getTopUsers`、`getTopCategoryUsers`、`getTotalStats` | 主站回源 |
| `/api/cidReplacement` 的 GET、HEAD 状态查询 | 主站回源，读取主站临时判定及迁移记录 |
| 本地 API 返回 502、503、504 | 尝试主站回源 |
| `/mirror/ready` | 只检查本地，不回源 |
| `/api/mirror/report` | 精确匹配本地签名收集接口，不回源 |

具体路径见 [Nginx 配置](../deploy/mirror/nginx.conf.example)。新增有副作用的 GET 时需同步更新分流规则。本地 500 和业务 4xx 不触发自动回源。

CID 迁移的 POST 沿用统一写请求回源规则，由主站执行验证、限速及写入。主站 API 代理与镜像回源的 `proxy_read_timeout` 均设为 90 秒，以覆盖迁移的 60 秒网络验证预算；镜像普通本地查询仍使用 15 秒超时。

Nginx 示例不启用响应缓存。自定义缓存规则需排除健康检查、节点状态和有副作用的 GET，并遵循应用的缓存控制。

主站 Nginx 需通过 `set_real_ip_from` 限定可信镜像出口，再使用 `real_ip_header X-Forwarded-For` 解析原始客户端地址。镜像 Nginx 覆盖客户端传入的转发头；主站未配置可信来源时，回源请求会共用镜像出口的 IP 归属和限流额度。

## 验证部署

从外部客户端检查镜像入口；启用 TLS 时将 URL 改为 HTTPS：

```sh
curl -i http://mirror.example.com:9876/mirror/ready
curl -i http://mirror.example.com:9876/api/capabilities
curl -i 'http://mirror.example.com:9876/api/skipSegments?videoID=REPLACE_WITH_KNOWN_VIDEO&service=Bilibili'
```

验收结果应满足：

- `/mirror/ready` 返回 `200 OK`，检查对象为本地应用。
- 本地查询返回 `X-BSB-Backend: mirror`，片段结果与主站一致。
- 回源请求返回 `X-BSB-Backend: primary`。
- 直接访问镜像应用的业务写请求被只读模式拒绝。

路由测试可向不存在的 API 路径发送空 POST，预期由主站返回 404。提交、投票和断网场景在测试环境验证。

### 客户端错误处理

- 查询连续连接失败、超时或 5xx 后可换另一个镜像；4xx 通常是业务错误。
- 写请求只由权威主站处理，不应把一次提交轮流发给多个镜像。
- 明确收到 4xx 时展示业务错误；连接失败或 5xx 时保留输入。
- 超时无法判断写入是否已完成，没有幂等请求 ID 时不要自动重试。
- 恢复探活使用本地专用 `/mirror/ready`，不要用可能回源的 `/api/ready`。

HTTP 镜像需要用户主动选择；查询和响应没有传输保护，HTTPS 网页还会受到混合内容限制。客户端通过 HTTP 镜像时，写请求应直接走 HTTPS 主站。网关的 HTTPS 回源只能保护网关到主站这一段。

## 更新与维护

独立部署更新时选择提交，更新 env 中的 commit/tag，执行 `dc build server`、`dc up -d --no-build server`，再做本地与公网验收。保留旧镜像及 env 以便回滚，不删除 PostgreSQL volume。此流程没有自动回滚，需要部署方在失败时恢复旧 tag 并重新启动应用。

仓库的生产 Compose `docker/compose.prod.yml` 用于海外主站。独立镜像使用 `deploy/mirror/compose.yml.example`，继续使用本文的 `dc` 命令。官方镜像按[CI 产物部署流程](Production-Deployment.md#ci-产物部署)更新。

逻辑复制不会同步 DDL 和序列状态。新增表时先创建镜像结构和只读授权，再在主站授权复制账号并加入 publication，最后在镜像执行：

```sql
ALTER SUBSCRIPTION bsb_main_sub REFRESH PUBLICATION WITH (copy_data = true);
```

新增列等兼容变化通常先在镜像应用 DDL，再升级主站应用。镜像模式不执行数据库迁移。参考 [PostgreSQL 复制限制](https://www.postgresql.org/docs/16/logical-replication-restrictions.html)。

| 现象 | 优先检查 |
| --- | --- |
| 主站连接超时 | 容器路由、加密网络、主站监听、防火墙和实际来源地址 |
| HBA / 密码 / TLS 错误 | 数据库名、复制账号、SCRAM、证书和 HBA 顺序 |
| 表长期停留在 `d` | 主站 SELECT 权限、目标结构、复制日志、磁盘空间 |
| 重复键或 schema 错误 | 是否导入过数据、是否手动写过副本、DDL 是否匹配 |
| 本地 ready 失败 | 应用、两个数据库连接、Redis、只读账号权限 |
| 查询正常但提交失败 | 镜像 → 主站 HTTPS、证书、主站状态，不检查复制代替回源检查 |

主站定期检查保留 WAL，避免镜像长期离线拖满主站磁盘：

```sql
SELECT slot_name, active,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal
FROM pg_replication_slots
WHERE slot_type = 'logical';
```

按磁盘预算设置 `max_slot_wal_keep_size` 和告警。超过保留上限可能使槽位失效，届时需重新初始化副本。心跳过期表示数据陈旧，镜像仍可提供已有数据查询。

永久下线时停止镜像入口和应用，删除对应订阅，确认主站复制槽已释放，再撤销复制凭据和网络授权。主站不可达时，按 PostgreSQL 的订阅与槽位解绑流程处理。

镜像重建使用空数据库，重新导入结构并创建订阅。逻辑复制负责持续同步，`pg_dump` 逻辑备份用于保存某个时点的数据，两者用途不同。
