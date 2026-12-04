# 镜像状态上报与公开页面

节点状态上报为可选功能。应用部署和数据库复制配置见[镜像部署](Mirror-Deployment.md)及[主站构建与部署](Production-Deployment.md)。

本文固定第一版的实现范围。后续改动如果超出这些边界，应先修改本文，再改代码。

## 目标

- SponsorBlockServer 自己上报节点状态，不增加 agent、容器或 systemd 服务。
- 主站和官方镜像都接收上报。两个收集端各自保存最近状态，其中一个短时不可用不影响另一个。
- Redis 保存有时效的上报和防重放数据。PostgreSQL 只保存镜像注册信息。
- `bsb-site` 提供公开状态页。页面没有地区、管理入口和内部拓扑信息。
- PostgreSQL 逻辑复制、查询分流和写请求回源继续使用现有方案。

## 明确不做

- 不增加控制平面、消息队列、探测服务或新的数据库同步链路。
- 收集端不主动探测镜像，也不决定流量调度。
- 不允许上报修改镜像注册信息。
- 不根据自报容量自动分配流量。注册节点可以谎报自己的机器状态，第一版只防冒充、篡改和重放。
- 不增加数据版本。现有 `mirrorHeartbeat` 继续表示主库数据的新鲜程度。
- 不给社区镜像开放写入。是否回源由现有网关配置决定。

## 运行方式

每个启用上报的 SponsorBlockServer 每 60 秒生成一次报告，并发送到配置中的两个收集地址：

```text
POST /api/mirror/report
```

主站和官方镜像在同一个 SponsorBlockServer 进程内处理该请求。官方镜像的 Nginx 只把这个精确路径交给本地应用。其他写请求仍按现有规则回源。

公开页面从任一收集端读取：

```text
GET /api/mirror/status
```

## PostgreSQL 注册表

`mirrors` 表放在主业务库：

```sql
CREATE TABLE "mirrors" (
    "mirrorId" TEXT PRIMARY KEY,
    "url" TEXT NOT NULL UNIQUE,
    "publicKey" TEXT NOT NULL,
    "enabled" INTEGER NOT NULL DEFAULT 1,
    "displayOrder" INTEGER NOT NULL DEFAULT 0,
    "createdAt" INTEGER NOT NULL
);
```

`publicKey` 是 Base64 编码的 Ed25519 SPKI DER 公钥。注册表由维护者通过 SQL 管理，第一版不做管理 API 和管理页面。

部署时把 `mirrors` 加入现有逻辑发布。先给现有复制账号授予该表的 `SELECT`，否则初始复制会停在 `pg_subscription_rel.srsubstate = 'd'`。官方镜像需要先创建同结构的目标表，并给应用只读账号授予 `SELECT`，然后刷新现有订阅。同步状态进入 `r` 后再启动收集功能。

官方镜像沿用现有订阅接收该表，不增加复制连接或订阅。此操作不涉及私有库和其他应用数据库。

## Redis 数据

收集端使用以下 key：

```text
mirror:report:<mirrorId>     最近一次通过验证的报告，TTL 180 秒
mirror:sequence:<mirrorId>   最近一次序号，TTL 300 秒
mirror:rate:<mirrorId>:<分钟> 当前分钟的请求数，TTL 120 秒
```

报告过期后，公开接口仍返回注册节点，但把它标记为离线。Redis 重启只会丢失几分钟的状态，不影响业务数据。

## 身份验证

每个节点使用独立的 Ed25519 密钥。私钥只放在该节点配置中，收集端从 `mirrors` 表读取公钥。

请求头：

```text
X-Mirror-ID
X-Mirror-Timestamp
X-Mirror-Sequence
X-Mirror-Signature
```

签名输入：

```text
BSB-MIRROR-V1\n<mirrorId>\n<timestamp>\n<sequence>\n<SHA-256(raw body)>
```

时间戳和序号都是十进制毫秒值。发送端保证序号单调递增。签名使用原始 JSON 字节，签名结果使用 Base64 编码。

收集端按以下顺序检查请求：

1. 请求体不超过 16 KiB。
2. `mirrorId` 已注册且启用。
3. 时间戳和收集端时间相差不超过 120 秒。
4. Ed25519 签名正确。
5. 序号大于 Redis 中的旧值。
6. 同一节点每分钟最多接受 10 次请求。

HTTP 收集地址可以看到报告内容，但不能伪造或修改报告。报告不得包含密码、令牌、数据库名和内部地址。

## 报告内容

第一版报告以下字段：

- 协议版本、节点角色、Git commit、进程运行时间。收集端保留 commit 供节点之间核对，不通过公开接口返回。
- API、PostgreSQL 和 Redis 是否可用。
- `mirrorHeartbeat` 的时间、年龄和过期状态。
- 官方镜像从本机 `pg_stat_subscription` 读取一个复制延迟值。它使用最近消息的接收时间，不查询主库，也不公开订阅名或 LSN。
- 主机 CPU 使用率、内存使用率、根文件系统使用率。
- 配置的出口带宽上限。它是容量声明，不是实时流量。
- 可选的 Nginx API 入口平均 QPS，以及采样窗口和请求数。

注册表中的 URL 是公开地址的唯一来源。收集端不采用报告里的名称或 URL。

## 公开接口

`GET /api/mirror/status` 只返回已启用的注册节点和最近报告。它不返回 Git commit、公钥、数据库名、内部地址、容器信息、日志、Tailscale 信息或 PostgreSQL LSN。

每个节点包含：

- `id` 和 `url`
- `online`、`lastReportAt`、`reportAgeSeconds`
- `role` 和 `uptimeSeconds`
- API、PostgreSQL、Redis 状态
- 数据心跳年龄、是否过期，以及官方镜像的 PostgreSQL 同步延迟
- CPU、内存、磁盘使用率
- 出口带宽上限
- `traffic`：最近约一分钟的 Nginx API 请求统计；无有效窗口时为 `null`

收集端只证明报告来自注册节点，不能证明节点诚实。页面将容量标为“节点自报”，不据此显示排名或推荐。

## bsb-site 页面

状态页只显示公开数据。节点名称直接使用注册表的域名或 IP，不显示地区。

页面展示两类信息：

- 收集端保存的最近自报状态。
- 浏览器直接请求节点 `/mirror/ready` 得到的本地延迟。

浏览器从 HTTPS 页面不能请求 HTTP 镜像。遇到这种节点时，页面显示“浏览器阻止 HTTP 探测”，不改用服务端探测，也不把缺少延迟判为离线。

## 配置

默认关闭上报和收集。相关配置集中在 `mirrorStatus`：

```json
{
  "mirrorStatus": {
    "reporter": {
      "enabled": false,
      "mirrorId": "",
      "privateKey": "",
      "collectors": [],
      "subscriptionName": "",
      "intervalSeconds": 60,
      "egressLimitMbps": null,
      "nginxVts": {
        "enabled": false,
        "url": "http://127.0.0.1:9913/vts/format/json",
        "socketPath": ""
      }
    },
    "collector": {
      "enabled": false,
      "reportTtlSeconds": 180,
      "sequenceTtlSeconds": 300,
      "clockSkewSeconds": 120,
      "maxBodyBytes": 16384,
      "rateLimitPerMinute": 10
    }
  }
}
```

`privateKey` 是 Base64 编码的 Ed25519 PKCS8 DER 私钥。生产配置通过本地文件或环境变量注入，不能提交到 Git。

## Nginx API 平均 QPS

启用 `mirrorStatus.reporter.nginxVts.enabled` 后，每次上报前读取本机 VTS 的 `filterZones.bsb_api_total.api.requestCounter`。相邻读数的差值除以实际采样时长，得到 `traffic.qps1m`。上报间隔使用 60 秒，允许采样窗口在 45～75 秒内波动。

`traffic` 同时包含 `requestCount`、`windowSeconds`、`windowStartedAt`、`windowEndedAt`。时间戳为 Unix 毫秒。首次读取、采样失败、计数重置、Nginx 重载或窗口异常时返回 `null`。上报投递失败不影响采样基准的推进。

HTTP 出站带宽使用同一分组的 `outBytes` 累计计数和同一个采样窗口。报告中的 `traffic.outBytes` 是窗口内发送的 HTTP 字节增量；`traffic.egressMbps1m` 为 `outBytes × 8 ÷ windowSeconds ÷ 1,000,000`，保留六位小数，单位 Mbps。两个字段必须同时提供，收集端校验字节增量与带宽的一致性。旧节点不提供这两个字段时保留 QPS，页面带宽显示为不可用。

带宽包含 Nginx 缓存响应，不含 CDN 直接响应、TLS/TCP 开销、重传、数据库同步或其他非 API 流量，不作为运营商计费数据。公开页面将带宽放在 QPS 后，复用相同的窗口过期规则。

统计包含到达本机 Nginx 的全部 `/api/` 请求，包括缓存命中、回源、监控和 OPTIONS；CDN 直接处理且未到达本机的请求不计入。公开接口只返回汇总字段，不返回 VTS 原始数据、地址或 socket 路径。旧版本报告缺少 `traffic` 时按 `null` 处理。

状态页显示“1 分钟平均 QPS”，提示统计范围和实际窗口。窗口结束超过两分钟或节点离线时标记过期，无有效采样显示“—”。应用使用 host 网络时可读取回环 HTTP 接口；Docker bridge 网络使用只读挂载的 Unix socket，接入步骤见 [Nginx 指标配置](../deploy/nginx-vts/README.md)。

## 验收条件

- 主站、官方镜像和社区镜像模式都能启用同一套上报代码。
- 两个收集端分别收到有效报告，Redis TTL 符合配置。
- 未注册、签名错误、过期、重放、超限和超大请求都被拒绝。
- `/api/mirror/status` 不泄露注册公钥和内部信息。
- 官方镜像本地接收上报时，其他写请求仍回源主站。
- 关闭 `mirrorStatus` 后，现有部署行为不变。
- TypeScript 编译和新增测试通过。
- `bsb-site` 可以构建，状态页能区分自报状态和浏览器延迟。
