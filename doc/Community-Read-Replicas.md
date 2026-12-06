# 动议：静态可信节点目录与轻量读取副本

本 PR 是可运行的概念验证，供讨论协议、信任与维护成本。它不自动把任何第三方节点加入客户端，也不改变主服务的投稿、投票、身份或部署方式。

## 要解决的问题

社区主站和数据库同时下线时，仅有多个代理域名无法继续提供片段。我们希望：

- 节点运营者可以部署一个不依赖 PostgreSQL、Redis 的独立读取服务。
- 可信节点目录是可以托管在多个平台的静态文件，无需客户端逐次硬编码节点地址。
- 新节点可以从公开快照启动；原发布方离线后，已有副本能继续服务并重启。
- 维护者显式批准目录发布密钥与数据发布密钥，下载镜像没有修改数据的权限。

原型采用单数据集、单权威发布者、多传输镜像和多个读取副本。它去除读取及数据保管的单点，尚未去除投稿审核的单点。

## 已实现的范围

| 部分 | 实现 |
| --- | --- |
| 可信节点目录 | 独立 JSON，Ed25519 签名，版本和到期时间，最多 32 个 HTTPS 节点；可静态托管或从副本 `/api/peers` 原样读取 |
| 发布工具 | PostgreSQL 显式字段白名单导出、公开可见性过滤、gzip JSONL、内容哈希、签名 manifest |
| 数据同步 | 管理员配置最多 8 个 manifest URL 和一个数据集公钥；拒绝重定向，不自动信任 peers |
| 失败处理 | 验证整包后替换；拒绝低版本及同版本不同内容；保留旧快照；重启验签恢复 |
| 数据删除 | 完整新快照替换整个数据集；旧片段缺失即删除，包括合法的完整空快照 |
| 读取服务 | `/api/skipSegments`、`/api/skipSegments/:prefix`、`/api/videoLabels/:prefix`、`/api/ready`、`/api/capabilities` |
| 权限边界 | 所有写方法返回 405；不注册旧版 GET 投票等写接口；不转发用户凭据 |
| 部署示例 | 独立 Dockerfile、单服务 Compose、隔离 Docker 验证环境 |

原型默认只接受 HTTPS 下载。`allowHttpForDevelopment` 是隔离 Docker 测试使用的显式开关，不应在公开部署中开启。

## 与现有代码的关系

现有客户端已有多服务器路由、手动配置、故障退避与 `/api/ota` 节点更新。这里提出的新目录是独立协议，**当前客户端不会自动订阅它**。需要客户端后续增加订阅、公钥校验及读写路由区分，或用户明确手动配置读取节点。仅将此副本加入旧客户端镜像池不能视为完整集成：旧客户端的投稿、投票及其他接口可能失败。

普通片段选择复用 `segmentSelection.ts`。该模块仅将参数类型收窄为实际使用的公开字段，算法不变；副本不伪造用户记录。标签使用相同的“每 CID 一个、锁定优先、分类优先级”规则。

原型是独立进程，入口 `src/community/replica.ts`。它不加载主服务配置、数据库初始化、Redis、统计或审核任务。`src/community/cli.ts` 才需要连接导出数据库。

## 目录协议及信任

未签名的目录示例：

```json
{
  "schemaVersion": 1,
  "revision": 1,
  "updatedAt": "2026-12-01T00:00:00Z",
  "expiresAt": "2027-01-01T00:00:00Z",
  "nodes": [
    {
      "id": "community-a",
      "name": "Community A",
      "url": "https://node-a.example.org",
      "mode": "read-only",
      "dataset": "community-main"
    }
  ]
}
```

签名文件外层统一为 `{ "payload": "base64", "signature": "base64" }`。`payload` 是 UTF-8 JSON 的原始字节；签名使用 Ed25519 对这些字节签署，不对重新序列化后的对象签署。消费者必须先验签，再解析和验证内部 schema。

目录发布密钥和数据发布密钥独立配置。目录中的节点没有扩展信任列表的权限。副本只转发操作员提供的目录，不递归抓取 peers。目录过期后 `/api/peers` 返回 503，但已加载的片段继续服务。更换本地目录文件后需要重启副本。

后续客户端应实现：多处静态源、每发布方单调版本、到期提示、本地最后有效清单、用户排除项、读写分离及签名撤销。清单托管平台的数量不能替代维护者密钥备份和接替安排。本原型不实现密钥轮换、撤销服务或客户端订阅。

## 快照协议及隐私

manifest 的签名内部字段为：

```text
schemaVersion = 1
 datasetId       操作员钉住的数据集名称
 version         正整数，发布者必须单调递增，不使用文件修改时间决定顺序
 createdAt       UTC 时间，仅显示新鲜度，不用于冲突胜出
 complete = true 本文件是完整数据集，允许 recordCount = 0
 file            segments-<sha256>.jsonl.gz，只允许这一形式的同目录文件名
 sha256          压缩文件的 SHA-256
 bytes           压缩文件长度
 recordCount     完整记录数
```

记录仅允许：`videoID`、`cid`、`UUID`、`startTime`、`endTime`、`category`、`actionType`、`videoDuration`、`votes`、`locked`、`reputation`、`description`、`service`。

导出只选 `hidden = 0 AND shadowHidden = 0 AND votes > -2` 的候选；不是查询接口已经挑选出的优胜片段。原用户 ID、IP、IP 哈希、userAgent、私有投票和管理权限都不导出。公开描述仍是用户提供的文本，不能保证没有个人信息；字段裁剪不等于完全匿名。重新分发需继续遵守项目数据许可和署名要求，公钥签名本身不授予数据许可。

当前只支持代码内置分类、现有 `YouTube` service 值和非空数字 CID；该 service 是项目历史 API 值，并不表示只能导出 YouTube 视频。自定义分类或不满足格式的历史记录会使整个导出失败，不能静默丢掉后继续发布。上线前必须对实际数据做兼容性检查。

副本使用导出的 stored reputation，不从不存在的本地用户历史重新计算信誉；这与主服务查询时的实时信誉上限计算有差别。分组中的同权重随机选段也可能让不同副本返回不同代表。原型不承诺字节级响应一致或统计等价。

## 发布与导入的一致性

导出为单条 SELECT，取得一致的候选集合。所有字段与重复 UUID 验证通过后，先写内容寻址归档，再原子更新 `latest.json`。只运行一个发布任务；静态镜像应先上传归档，再更新 manifest，保留旧归档。公钥和目录可公开，私钥绝不能放进静态下载目录。

副本依次检查所有管理员配置的 URL，避免第一个健康但落后的镜像阻止更新。验证签名、数据集、版本、长度、哈希、解压上限、每条记录及重复 UUID 后才发布新索引。数据按 BV 哈希前缀索引、按 CID 隔离，外部 DTO 保持现有播放接口形式。

归档完整写入后才原子替换本地 `current.json` 指针，内存随后切换。失败时旧内存索引和旧指针保持有效。通常保留当前及上一代归档；目录崩溃窗口中的临时文件可在停机后人工清理。数据目录只允许一个副本进程写入，需挂持久卷。这里保证正常进程中断下的原子可见性，不声称实现磁盘断电下的 fsync 持久性协议。

`/api/ready` 只有在完整快照可查询后才成功。旧但完整的快照不因源站离线而自动失效。`/api/capabilities` 提供版本、快照时间及同步健康状态，响应附 `X-Snapshot-Version`；读取结果最多缓存 60 秒，ETag 由实际响应生成。旧数据可能保留后来被撤销的标记，应结合快照年龄监控。

## 本地运行

需要 Node 22。常规依赖安装后：

```sh
npm run tsc
npm run test:community
npm run community -- keygen /secure/publisher
npm run community -- sign-directory directory.json /secure/directory/private.pem peers.json
```

导出使用标准 PostgreSQL 环境变量 `PGHOST`、`PGPORT`、`PGDATABASE`、`PGUSER`、`PGPASSWORD`，推荐仅允许 SELECT 公开表的账号。不要把凭据写入命令历史或公开配置。

```sh
npm run community -- export community-main 1 /secure/publisher/private.pem /srv/snapshots
```

生产镜像里也可调用 `node dist/src/community/cli.js`。可由操作系统定时任务每天调用，必须明确监控退出状态，失败不得发布新 manifest。每日导出的理论更改损失窗口约一天，失败时会扩大。

副本配置参见 `docker/community/replica.example.json`，复制为 `docker/community/config/replica.json` 并放入发布方公钥。可选配置 `directoryFile` 和 `directoryPublicKeyFile` 同时启用 `/api/peers`。配置路径相对于配置文件目录解析。

```sh
# 仅隔离环境构建验证；不是正式发布流程。
docker build -f docker/community/Dockerfile -t bsb-community:poc .
COMMUNITY_IMAGE=bsb-community:poc docker compose -f docker/community/compose.yml up -d
```

默认端口只绑定本地 `127.0.0.1:9877`。公开服务需由运营者配置 HTTPS、访问限流及监控。Docker 模板使用非 root 用户和持久数据卷；运行服务不需要数据库、Redis、私钥或上游数据库凭据。镜像为复用锁文件暂时携带项目生产依赖，尚未优化镜像体积。

**本 PR 不添加正式镜像发布渠道，不部署生产。** 正式采用前，应按项目流程提交到 master、通过 CI/CD 构建并部署对应产物，不能拿本地概念镜像直接上线。

## 可复现的 Docker 验证

测试 Compose 使用独立数据库、测试密钥和 `.deploy/community-poc/smoke/` 下的数据；测试凭据不能用于生产。端口为本地 19877，项目名固定为 `bsb-community-poc`，不要改指向已有服务。

```sh
docker build -f docker/community/Dockerfile -t bsb-community:poc .
docker compose -p bsb-community-poc -f docker/community/compose.smoke.yml up -d --wait database publisher
docker compose -p bsb-community-poc -f docker/community/compose.smoke.yml run --rm fixture seed
docker compose -p bsb-community-poc -f docker/community/compose.smoke.yml up -d --wait replica
docker compose -p bsb-community-poc -f docker/community/compose.smoke.yml run --rm fixture verify

# 原发布站与数据库下线，副本从磁盘重启仍可读取。
docker compose -p bsb-community-poc -f docker/community/compose.smoke.yml stop database publisher
docker compose -p bsb-community-poc -f docker/community/compose.smoke.yml restart replica
docker compose -p bsb-community-poc -f docker/community/compose.smoke.yml run --rm fixture verify

# 发布撤销后的完整空快照，检查旧片段消失。
docker compose -p bsb-community-poc -f docker/community/compose.smoke.yml start --wait database publisher
docker compose -p bsb-community-poc -f docker/community/compose.smoke.yml run --rm fixture remove
docker compose -p bsb-community-poc -f docker/community/compose.smoke.yml restart replica
# 若启动时后台同步尚未完成，待 capabilities.snapshotVersion == 2 后验证。
docker compose -p bsb-community-poc -f docker/community/compose.smoke.yml run --rm fixture verify-empty
```

重复整轮实验前，用 `docker compose -p bsb-community-poc -f docker/community/compose.smoke.yml down -v` 删除本实验资源，并清理本实验生成的 `.deploy/community-poc/smoke/`。不要对其他项目使用此清理步骤。

## 采用前的明确限制和待讨论项

- 同步是完整快照，最多 250,000 条、64 MiB 压缩、128 MiB 解压数据；整包与索引驻留内存。Compose 的 1 GiB 上限不是容量保证，需用实际数据量压测；超限必须拒绝，后续再设计流式索引存储。
- 快照版本与签名由唯一数据发布方管理，没有多主投票、用户迁移、审核继承、自动接管或多数共识。
- 读取接口只是最小播放子集；没有完整统计、搜索、用户信息、端口绑定和全部直查标签接口。
- 白名单签名证明来源和完整性，不能防止获批发布者故意发布错误数据或完整空快照。异常大规模撤销保护、运营者告警和密钥撤销有待生产化。
- 当前源地址是管理员配置的出站白名单；没有公共同步控制接口。任何外部输入都不能直接变成同步 URL。
- 自动订阅、清单版本防回退及读写分离仍需客户端配合；本 PR 不修改客户端仓库。
- 静态清单治理、许可署名形式、正式镜像发布、健康监控和长期维护人选需要社区确认后再落地。
