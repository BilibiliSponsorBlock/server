# 提案：面向社区自建节点的联邦网络

状态：**提案，未实现**

本文描述一种可能的架构方向，用于收集评审意见，不代表已决定的实现。
所有结论都标注了依据和已知代价，其中若干条与当前代码行为冲突，需要维护者决策。

## 1. 要解决的问题

当前部署模型是「一个主站 + 若干只读镜像」：

- 镜像通过 PostgreSQL 逻辑复制获取数据（`doc/Mirror-Deployment.md`）。
- 所有写入由 Nginx 回源到主站，镜像不能接管写入。
- 主站不可用时，全站不可写。

提出本提案的动因是：让社区可以自建**可写**节点，节点之间互相同步用户提交的片段，
使得任一节点故障不导致全站不可写，也不需要长期依赖单一维护者。

## 2. 目标与非目标

### 目标

1. 任何参与者可以运行一个节点，接受本地用户提交。
2. 节点之间同步内容，不依赖中心服务。
3. 单个节点被入侵或作恶时，其影响可被定位、隔离和清除。
4. **不存在任何承担持续职责的权威节点**，包括仲裁节点、主节点、选举产生的 leader。
5. 已有的查询与投票 API 对客户端保持兼容。
6. **权限判定（谁有权封禁、锁定、加权投票）在所有节点上结果一致。**
   实现方式是跨节点多签，而不是任何形式的单点授予，见 §8。

### 非目标

1. 不做用户级密码学身份（当前协议没有，改动成本高，见 §4）。
2. 不做共识协议，包括 Raft、Paxos、PBFT、HotStuff。理由见 §6。
3. 不做自动节点发现。节点之间的同步关系由管理员手动配置，见 §5.1。
4. 不追求「所有节点在任意时刻看到同一份数据」。允许传播延迟。
   但**判定结果必须确定**：给定相同事实集合，任何节点算出相同答案，见 §8.3。

## 3. 设计基线：只同步事实，不同步结论

这是整份提案的核心，也是唯一一条不能退让的原则。

### 3.1 当前库同步的是「结论」

检查现有 schema 和写入路径，以下字段本质上都是**判决结果**，而不是数据：

| 字段 | 位置 | 写入方式 | 本质 |
| --- | --- | --- | --- |
| `sponsorTimes.votes` | `public` | `UPDATE ... SET "votes" = "votes" + ?` | 投票的累积结果 |
| `sponsorTimes.category` | `public` | 票数达标后 `UPDATE` 改写 | 分类判决的结果 |
| `sponsorTimes.shadowHidden` | `public` | 封禁后批量 `UPDATE` | 封禁判决的结果 |
| `categoryVotes.votes` | `public` | `UPDATE ... SET "votes" = "votes" + ?` | 分类投票的累积结果 |
| `lockCategories` 行 | `public` | `INSERT` 后存在即生效 | 锁定判决的结果 |
| `shadowBannedUsers` 行 | `public` | `INSERT` / `DELETE` | 封禁判决的结果 |

每一行都在表达「全网必须接受这个结果」。

**只要同步的是结论，就必然需要一个拍板的人。** 这是代价，不是实现细节：
两个节点各算出一个不同的票数时，必须有人决定哪个对。

这正是「换一个更聪明的仲裁者」解决不了问题的原因——仲裁点的存在不是方案选择，
而是「同步结论」这个前提的直接产物。

### 3.2 改成同步「事实」

事实是「某人做了某事」，不可变、不可争辩、不需要谁批准。

| 结论 | 对应的事实 |
| --- | --- |
| 该片段净票 42 | 用户 A 投了赞成，用户 B 投了反对，…… |
| 该用户已被封禁 | 管理员 X 在 T 时刻发出了封禁 |
| 该分类已锁定 | 管理员 Y 在 T 时刻锁定了该分类 |

事实进入本地库后，**结论由每个节点自己算出来**。

这带来三个直接后果，全部是想要的：

1. **不需要仲裁点。** 没有需要在全网达成一致的共享状态了。
2. **不需要共识协议。** 事实集合的合并是可交换、可结合、幂等的。
3. **允许暂时不一致。** 节点 A 算出 10 票、节点 B 算出 3 票是可以接受的，
   同步完成后自然收敛，不需要阻塞任何请求。

### 3.3 判定标准

设计新表时用这条检验：

> 如果这条数据的两个不同版本无法共存，那它是结论，不能同步。
> 如果两个版本可以同时成立（「A 投了赞成」和「B 投了反对」都能为真），那它是事实。

## 4. 关键约束：用户没有密码学身份

这是本提案所有安全取舍的根源，必须先明确。

`src/service/segment/submitSegmentInput.ts` 从请求中直接读取 `userID`：

```ts
const userID = (req.query.userID || req.body?.userID) as UserID;
```

`src/service/segment/segmentSubmission.ts` 仅对其做哈希：

```ts
const userID = (await getHashCache(input.userID)) as HashedUserID;
```

`getHashCache` 是 5000 轮 SHA-256（`src/utils/HashCacheUtil.ts`），不涉及密钥。

因此：**服务端无法区分「用户 A 本人」和「任何人声称是用户 A」。**

直接推论：

- 节点签名只能证明「这条数据是某节点说的」，不能证明「这个用户确实提交过」。
- 一个恶意节点可以伪造**任意用户**的提交，而不仅是它自己的用户。
- 信任的最小单位只能是节点，不是用户。

这条约束不影响 §3 的事实模型，但决定了「谁说的话算数」必须由本地策略判断，
而不能由协议保证。

## 5. 提议的架构

### 5.1 同步手动配置，权限写在协议里

不引入自动发现、心跳组网或选举。但需要区分两类配置，它们的要求不同：

| 配置 | 位置 | 内容 | 能否各节点不同 |
| --- | --- | --- | --- |
| 同步关系 | `peers.json`（每节点本地） | 从哪些节点拉数据 | **可以** |
| 权限规则 | 协议常量 + 多签事实 | 谁有权封禁/锁定/加权 | **不可以** |

同步关系可以每节点不同，因为它只影响「数据从哪来」，不影响「数据算出来是什么」。
某个 peer 挂了，从别的 peer 拉即可，结果是同一份事实集合。

权限规则不能各节点不同，否则同一张投票在不同节点的权重不同，
判定结果就分叉了——这与「必须全网一致」直接矛盾。

因此权限只能来自**协议固定的签名者集合 + 多签阈值**（见 §8），
而不是某个本地清单。

`peers.json` 示例：

```json
{
  "peers": [
    { "nodeId": "cn-01", "url": "https://cn-01.example/api/federation", "publicKey": "<base64 SPKI DER>" },
    { "nodeId": "sg-01", "url": "https://sg-01.example/api/federation", "publicKey": "<base64 SPKI DER>" }
  ]
}
```

`publicKey` 用于校验该节点发来的事件签名（见 §5.3）。

### 5.2 三个平面

按一致性要求切开，但只有前两个需要区分：

```
事实平面（可多主）
  片段提交、投票、封禁、锁定、视频元数据、用户名
  → 任一节点可写，按事实合并，任意顺序收敛

判定平面（每节点本地）
  净票数、是否隐藏、是否锁定、当前分类
  → 不落库为权威值，由事实推导，可随时重算

分发平面（无状态）
  配置下发、节点清单、客户端引导
  → 客户端可独立验证，节点无权决定内容
```

判定平面不是「一个地方」，也不是「一份可以各自调整口径的计算」。
它是**一套确定的纯函数**（见 §7），每个节点都跑同一套，输入是同一份事实集合，
因此输出必然相同。计算发生在本地，但结果不由本地决定。

### 5.3 事实的表示

不引入 HLC（混合逻辑时钟）、向量时钟或任何额外的时序数据结构。
每条事实只需要一个**本地单调递增的时间戳**用于 LWW 冲突消解：

```ts
interface FederationFact {
  origin: string;      // 节点 ID
  seq: number;         // 每 origin 单调递增，不复用
  time: number;        // 毫秒时间戳，用于同一键的 LWW
  type: FactType;      // 见 §5.4
  payload: unknown;
  sig: string;         // Ed25519, base64
}
```

签名输入使用固定字段拼接，不签任意 JSON，避免 canonicalization 分歧：

```
BSB-FED-V1\n<origin>\n<seq>\n<time>\n<type>\n<SHA-256(canonical payload)>
```

`src/service/mirrorStatus.ts` 已有同构实现
（`createPublicKey` / `verify(null, ...)` / SPKI DER / PKCS8 DER），可直接复用密钥格式与校验逻辑。

**为什么去掉 HLC**：HLC 解决的是「跨节点因果序」。本提案里绝大多数事实的键是不相交的
（不同用户、不同片段），根本不需要全局序；同键冲突只需「取较新的一条」，
毫秒时间戳足够，误差只会导致短暂不一致，而这是设计上允许的。

### 5.4 事实类型与合并规则

| type | 键 | 合并语义 | 可能冲突 |
| --- | --- | --- | --- |
| `SEGMENT_SUBMIT` | `UUID` | insert-if-absent，接收方重算 UUID 校验 | 否 |
| `PORT_VIDEO_SUBMIT` | `UUID` | 同上 | 否 |
| `VIDEO_INFO` | `(videoID, cid, service)` | LWW by time | 是，无害 |
| `USERNAME` | `userID` | LWW by time | 是，无害 |
| `VOTE_CAST` | `(uuid, voterID)` | LWW by time；撤销 = 值为 0 | 是，LWW 收敛 |
| `BAN_ISSUE` | `(targetUserID, issuerID)` | LWW by time | 是，LWW 收敛 |
| `LOCK_ISSUE` | `(videoID, service, category, actionType, issuerID)` | LWW by time | 是，LWW 收敛 |
| `PROPOSAL_CREATE` | `proposalId` | insert-if-absent | 否 |
| `PROPOSAL_SIGN` | `(proposalId, signerId)` | 集合并 | 否 |
| `SEGMENT_TOMBSTONE` | `UUID` | 单调，不可撤销 | 否 |

四条不变量：

1. **不同步计数器当前值。** 只同步「谁投了什么」，票数由本地聚合得出。
2. **接收方重算 UUID。** `getSubmissionUUID(...)`（`src/utils/getSubmissionUUID.ts`）
   是纯函数且不含 `timeSubmitted`，跨节点确定。重算不一致即丢弃并记录。
3. **`private` schema 不参与同步。** `private.sponsorTimes.hashedIP`、
   `private.votes`、`private.categoryVotes` 属于反滥用证据，出节点即跨站追踪面。
4. **结论永不落库为权威值。** `sponsorTimes.votes` 等字段降级为派生缓存（见 §7）。

收敛性论证：合并操作是集合并（交换、结合、幂等）与按键全序 LWW。
两者都满足收敛条件，给定相同的事实集合，推导状态相同。不需要共识协议。

## 6. 为什么不做选举 / 共识

### 6.1 选举不产生数据正确性

选举解决「谁负责排序」，不解决「排序进去的内容是否真实」。

一个被入侵的 leader 可以合法地通过签名与多数派校验，把伪造内容排进全局序列。
换成另一个节点接任，问题原样存在。

### 6.2 选举本身就是中心

即使是 5 节点 Raft，也存在「当前 leader」这个角色。
leader 所在区域网络异常时，全网治理写入受阻；leader 被入侵时，它的判决是全网的判决。

对「抗不可抗力」这个目标来说，**减少节点数比增加节点数更有效**——
因为仲裁点的存在与否不取决于集群大小，而取决于架构里有没有这个角色。

### 6.3 拜占庭协议同样不解决

PBFT / HotStuff 保证的是「诚实节点对顺序达成一致」。
它们会**忠实地**把恶意节点提交的伪造数据排进序列，然后全网一致地相信它。

顺序一致 ≠ 内容正确。这两件事必须分开解决。

### 6.4 开放准入下的计票会被女巫攻击击穿

节点的创建没有成本时，任何基于计票的选举或信誉机制都可以被批量身份击穿。

因此本提案不使用任何形式的全网计票。

但多签不是计票：**签名者是固定的、手工指定的集合，不是「谁想当谁就能当」。**
创建 100 个新节点不会获得任何签名权，因为签名者集合写在协议里，
新增签名者本身需要现有签名者的多签批准。这是多签与投票的根本区别，
也是它不会被女巫攻击击穿的原因。

## 7. 判定平面：怎么算

本节的判定函数是**全网确定**的：给定相同的事实集合，任何节点算出的结果相同。
「本地」只表示计算发生在本地，不表示可以用本地配置改变结果。
所有输入变量都来自同步的事实，不来自节点自己的配置文件。

### 7.1 净票数

```
netVotes(uuid) = SUM(value × weight(voter)) for VOTE_CAST where uuid = U
weight(voter)  = 500 if weighted(voter) else 1        // 见 §8.6
```

映射到现有代码：`src/service/vote/votePolicy.ts` 的
`getVoteIncrement` 返回 `+1/-1/0` 三个值。撤销（0）在事实模型里表示
「该用户的这条投票作废」，不是减法，因此不会出现负值漂移。

`sponsorTimes.votes` 保留为缓存，由事实表定期重算。查询路径不用改。

### 7.2 是否隐藏

```
hidden(uuid) = netVotes(uuid) <= -2                    // 现有阈值
             OR banned(submitter of uuid)              // 见 §8.6
```

阈值沿用现有逻辑，不引入新规则。

### 7.3 是否锁定

```
locked(videoID, service, category, actionType)
  = approved(P) where P.action = LOCK_ISSUE(..., value = lock)
    AND 不存在更新的 approved(P') where P'.action = LOCK_ISSUE(..., value = unlock)
```

`approved()` 见 §8.4。**注意这里没有「本地信任清单」这个输入**——
锁定结果只由多签提案决定，因此所有节点必然一致。

### 7.4 当前分类

```
category(uuid) = 票数最多的 category among VOTE_CAST for uuid
                 （并列时按 category 名字典序，保证确定性）
```

`shouldChangeCategory` 的阈值规则不需要改，只是输入从「存好的数」变成「算出来的数」。

**并列时用字典序**是刻意的：它保证任何节点重算都得到同一个答案，不需要额外协商。

## 8. 权限：用多签取代 VIP

### 8.1 为什么必须处理

这个决定来自一条约束：**权限判定必须全网一致**。

现有代码里，VIP 是一个**全网共享的权限位**，影响面远大于分类锁定：

| 位置 | 作用 | 权重 |
| --- | --- | --- |
| `src/service/vote/voteService.ts` | 投票权重 `isVIP ? 500 : 1` | 500 倍 |
| `src/routes/postLockCategories.ts` | 允许锁定分类 | 全有/全无 |
| `src/routes/shadowBanUser.ts` | 允许封禁用户 | 全有/全无 |
| `src/routes/postWarning.ts` | 允许发警告 | 全有/全无 |
| `src/routes/deleteLockCategories.ts` | 允许解除锁定 | 全有/全无 |
| `src/routes/postSegmentShift.ts` | 允许片段位移 | 全有/全无 |
| `src/routes/postPurgeAllSegments.ts` | 允许清空片段 | 全有/全无 |
| `src/routes/postClearCache.ts` | 允许清缓存 | 全有/全无 |
| `src/routes/voteOnPortVideo.ts` | 允许加权投票 | 全有/全无 |
| `src/middleware/requireVIP.ts` | `POST/GET /api/cidReplacement` | 全有/全无 |
| `src/middleware/requestRateLimit.ts` | VIP 跳过速率限制 | 全有/全无 |

而 `vipUsers` 由谁写入？

```ts
// src/routes/addUserAsVIP.ts
if (adminUserIDInput !== config.adminUserID) {
    return res.sendStatus(403);
}
await db.prepare("run", 'INSERT INTO "vipUsers" VALUES(?)', [userID]);
```

**`config.adminUserID` 是一个写死的单一账号。** 它就是这个系统里真正的主节点：
谁握着这个账号，谁就能授予 500 倍投票权、封人权、锁人权。

临时 VIP 更糟——它存在单机 Redis 里（`isUserTempVIP` 读 `tempVIPKey`），
跨节点根本不可见，却同样带来 500 倍权重。

因此：**只要保留 VIP 机制，就不可能是去中心的。** 这不是实现细节，是结构问题。

### 8.2 唯一方案：多签

没有任何「本地信任清单」的余地。原因很直接：

> 如果 `trustedAdmins.json` 在不同节点上可以不同，那 VIP 就是不一样的，
> 500 倍权重就是不一样的，同一张投票在不同节点的结果就是不同的。
> 这与「必须全网一致」直接矛盾。

所以权限只能来自**跨节点的多签阈值**：规则写死在协议里，不写在各节点的本地配置里。

```json
{
  "adminPolicy": {
    "signers": ["cn-01", "sg-01", "eu-01", "us-01", "jp-01"],
    "threshold": 3
  }
}
```

派生权限同样走多签：

| 权限 | 授予方式 |
| --- | --- |
| 管理员（admin） | 多签提案 `ROLE_GRANT(userID, role=admin)` |
| 投票权重提升 | 多签提案 `ROLE_GRANT(userID, role=weighted)` |
| 临时加权（替代 tempVIP） | 多签提案 `ROLE_GRANT(userID, role=weighted, channelID, notAfter)` |
| 封禁 | 需要多签的 `BAN_ISSUE` |
| 锁定分类 | 需要多签的 `LOCK_ISSUE` |
| 解除锁定 | 需要多签的 `LOCK_ISSUE(value=unlock)` |

### 8.3 「全网一致」在这里到底要求什么

需要区分两件事，否则会陷入不可能的目标：

| 目标 | 是否可达 | 手段 |
| --- | --- | --- |
| 所有节点对**权限判定**得到同一结果 | 可达 | 规则与签名者集合写死在协议，事实集合相同时结果必然相同 |
| 所有节点在**任意时刻**都看到同一结果 | 不可达 | 网络分区、离线节点必然导致延迟 |

本提案保证前者，不保证后者。

具体地：

- 一旦某个节点收到满足 3-of-5 的 `ROLE_GRANT`，它对「这个用户是 admin」的判定
  与其他节点完全一致，不需要任何协商。
- 但在该事实传播到之前，其他节点会暂时认为该用户不是 admin。
  **这是传播延迟，不是判定分歧。**

这与 §3.2「允许暂时不一致」并不冲突：暂时不一致指的是**谁知道得早**，
不是**谁算出来不一样**。给定相同事实集合，所有节点的判定必须逐字节相同。
这一点在 §7 的判定函数里通过「确定性排序」保证（见 §7.4 并列时用字典序）。

### 8.4 多签提案的数据结构

```
PROPOSAL_CREATE(proposalId, proposer, action, payload, createdAt)
PROPOSAL_SIGN(proposalId, signerId, time)
PROPOSAL_EXECUTE(proposalId)      // 可选，用于记录执行时刻
```

判定：

```
approved(proposalId) = |{ s ∈ PROPOSAL_SIGN | s.proposalId = P and s.signerId ∈ signers }| >= threshold
```

一旦 `approved`，该提案的效果就成立，任何节点都可以据此推导出 `ROLE_GRANT` 等结果。

**为什么不需要执行者**：`approved` 是一个纯函数，任何节点算出都是同一个答案。
没有「谁去执行」的问题，因此也没有执行者这个角色。

### 8.5 兼容性

`vipUsers` 表与 `config.adminUserID` 在迁移期保留，但语义改为**派生缓存**：

- 迁移时把现有 `vipUsers` 全表转成一条 `PROPOSAL_CREATE + 足额 PROPOSAL_SIGN`。
- 之后 `isUserVIP()` 改为从多签事实推导，缓存在 `vipUsers`。
- `config.adminUserID` 保留仅用于本地运维（例如只读模式切换），不再授予跨节点权限。
- `tempVIP`（Redis 键）废弃，改为带 `notAfter` 的多签事实；Redis 只做缓存。

**这一步不能省。** 只要 `config.adminUserID` 还能授予 VIP，
这个账号的主人就仍是全网唯一权威，前面所有去中心的设计都白做。

### 8.6 权限事实的判定

```
admin(userID)    = approved(P) where P.action = ROLE_GRANT(userID, role=admin)
weighted(userID) = approved(P) where P.action = ROLE_GRANT(userID, role=weighted)
                   且 factTime < P.notAfter（若填写）

locked(videoID, service, category, actionType)
  = approved(P) where P.action = LOCK_ISSUE(..., value=lock)
    AND 不存在更新的 approved(P') where P'.action = LOCK_ISSUE(..., value=unlock)
```

`approved()` 的定义见 §8.4，是纯函数。

**注意**：`approved()` 只依赖「提案 + 签名集合」，不依赖本地时钟。
唯一涉及时间的是 `notAfter`，它比较的是事实自带的时间戳，
因此不同节点仍然得到相同答案。


### 8.7 签名者集合的引导问题

多签有一个无法回避的递归：**谁来决定签名者集合？**

本提案的处理方式，按阶段分：

| 阶段 | 签名者集合来源 | 说明 |
| --- | --- | --- |
| 创世 | 首次部署时手工写死在配置 | 一次性，之后不再改 |
| 运行期 | 多签提案 `POLICY_CHANGE` | 需要现有阈值的签名 |
| 新增节点 | 多签提案 `POLICY_CHANGE` | 新节点不自动获得签名权 |

**创世这一次的单点无法消除**，任何分布式系统都如此（区块链需要创世块，
BT 需要种子 tracker）。区别在于它是**一次性的**，而不是持续存在的角色。

创世之后，`POLICY_CHANGE` 本身也走多签，因此：

- 单个签名者被入侵，无法改变签名者集合（需要达到阈值）。
- 签名者集合变更后，变更本身也是一条可审计的事实。

**需要评审明确**：创世时的签名者集合由谁确定、以什么方式记录。
本提案建议至少 3 个独立主体，且各自持有独立密钥。

### 8.8 过渡期：单节点也要能跑

多签在只有一个节点时不能变成「不可用」。处理方式：

| 部署形态 | `adminPolicy` | 行为 |
| --- | --- | --- |
| 单节点（现状） | `signers: ["self"], threshold: 1` | 等同于当前的 `config.adminUserID` |
| 多节点（联邦） | `signers: [至少 3 个], threshold: ceil(n/2)+1` | 真正的多签 |

单节点配置下，每次管理操作产生一条 `PROPOSAL_CREATE` + 一条 `PROPOSAL_SIGN`，
本地立即 `approved`。功能不受影响，只是多写两行。

**好处**：迁移到多节点时不需要改代码，只需要改 `adminPolicy` 的签名者集合
（通过 `POLICY_CHANGE` 提案，由当时的签名者批准）。这意味着 §13 的第 4、5 步
可以在完全不做联邦的情况下先落地。

## 9. 恶意节点的处理

### 9.1 能防住的

| 攻击 | 手段 |
| --- | --- |
| 冒充其他节点 | `peers.json` 钉公钥 + Ed25519 签名 |
| 篡改已传播事实 | 签名覆盖 payload 哈希 |
| 重放旧事实 | `(origin, seq)` 唯一约束 |
| 伪造自洽但虚假的片段 | 接收方重算 UUID，只能伪造与自身签名一致的条目 |
| 分发可执行文件 | 协议层只允许 JSON，见 §10 |
| 注入客户端配置 | 配置独立签名，节点无权决定，见 §10 |

### 9.2 防不住的

| 攻击 | 说明 |
| --- | --- |
| 节点伪造任意用户的提交 | §4 的直接结果，无法在服务端验证 |
| 节点灌入大量合法格式的垃圾 | 只能靠配额与下游投票压制 |
| 节点自身被完全接管 | 它能做的事等于「它有权做的事」 |

### 9.3 让破坏可回收（重点）

这是本提案认为最有价值的部分，也是当前代码最需要改的地方。

当前 `src/dao/voteRepository.ts`：

```ts
export function incrementSegmentVotes(UUID: SegmentUUID, amount: number, ...): Promise<void> {
    return connection.prepare("run",
        `UPDATE public."sponsorTimes" SET "votes" = "votes" + ? WHERE "UUID" = ?`,
        [amount, UUID]) as Promise<void>;
}
```

`votes` 是不可溯源的累计值。一旦发现某节点污染数据，
无法区分「哪些票是它投的」，只能整表重算。

改成事实表后，「删除一个节点的全部贡献」变成一条带 `origin` 的 `DELETE`，
再重算受影响的缓存。清理是分钟级操作，而非全库重建。

同样的原则适用于所有聚合：**合并数据时不要丢掉来源标签。**

### 9.4 吊销

- 吊销写进 `peers.json`（删除该条目），或标 `enabled: false`。
- 吊销后拒绝该 origin 的所有新事实，包括其离线期间积压的事实。
- `peers.json` 是本地文件，不需要全网广播，也不需要版本号单调性——
  它只影响本节点，改错了改回来即可。

## 10. 防「传播病毒」：协议层只传数据

当前代码里存在一条真实路径，需要单独指出：

`src/routes/getOta.ts` 让客户端从**它连接的节点**获取配置，客户端再应用该配置。
`doc/OTA.md` 明确记录：

> 本版本不做配置签名，镜像和仓库应由可信维护者管理。

在开放节点网络里，这意味着任何节点都能向连上它的客户端下发任意配置。
当前配置项有限（如 `sponsorRegex`），危害可控；但只要新增任何具有
「指定地址 / 加载脚本 / 自定义端点」语义的配置项，这就是远程控制面。

**建议在本提案落地前先修复这一条**，且修复方式与联邦无关：

1. 配置由客户端内置公钥验证签名，节点只负责搬运。
2. 节点返回的配置校验失败时丢弃，保留上一份有效配置。

其它规则：

| 内容 | 规则 |
| --- | --- |
| 片段、视频元数据、用户名 | JSON，可来自任何节点 |
| 配置 | 只认客户端内置签名 |
| 数据库导出（`dumpDatabase`） | 必须签名 + 哈希，且只能人工导入 |
| HTML / 脚本 / 二进制 | 协议层不接受 |

现有 `src/middleware/apiCsp.ts` 已经设置
`script-src 'none'; object-src 'none'`，方向一致，建议同时补 `X-Content-Type-Options: nosniff`。

## 11. 可用性与冷启动

### 11.1 不做「订阅批准」

如果新节点的数据在获得认可前不可见，新节点将长期为空，
而本项目强依赖用户提交量。因此：

**提交路径无门槛。** 节点收到的提交立刻对本地用户可见，
同步到其他节点是异步的附加收益，不是可见性的前提。

**读取路径默认全开。** 所有来源的数据默认可用，附带置信度标记，
由客户端或用户决定是否收紧。

### 11.2 置信度来自本地信号

| 信号 | 来源 | 可否被外部伪造 |
| --- | --- | --- |
| 本地用户对该片段的净投票 | 本地事实 | 否 |
| 提交者在本地库的信誉 | 本地 | 否 |
| 本地举报记录 | 本地 | 否 |
| 「还有几个节点也有这条」 | 外部 | 可伪造，仅作参考 |

因为 `getSubmissionUUID` 是内容派生的，同一条片段在不同节点 ID 相同，
「有多少独立来源」可以直接计数，无需额外映射表。

分级建议：

| 档位 | 条件 | 默认行为 |
| --- | --- | --- |
| 高 | 本地净票为正，或 ≥3 独立来源 | 正常自动跳过 |
| 中 | 单一来源，本地尚无投票 | 展示，是否自动跳过由用户配置 |
| 低 | 本地净票为负，或被举报 | 隐藏，可手动查看 |

现有 `src/service/segment/segmentSelection.ts` 的 `getBestChoice`
已按 `votes + reputation` 选择片段，置信度可作为该层的附加维度接入。

### 11.3 引导

新节点首次启动时，从 `peers.json` 里的任一节点拉一次全量快照。
快照是「当前所有事实的一次导出」，导入后即可自治。

**种子没有持续权限。** 它只在首次同步时被读取，之后节点的行为不依赖它是否存在。

## 12. 已知代价与未决问题

1. **规模上限。** 「每台存全表 + 全网互传」的写入放大等于节点数。
   按此模型，几十个节点是现实上限。若要支持更多节点，
   必须引入分片，而分片与「完整大表」的目标冲突。

2. **`globalSalt` 与隐私。**
   `hashedIP = getHash(...)` 依赖 `config.globalSalt`。
   跨节点共享 salt 可以实现 IP 维度去重，但也让任意节点能对已知 IP
   反查哈希，构成跨站关联。建议各节点使用独立 salt，放弃跨节点 IP 去重。

3. **历史数据没有对应事实。**
   上线时库中已有大量 `sponsorTimes` 行与计数，需要一次带版本的
   签名快照作为基线，并把既有票数记为不可拆分的 `__baseline__` 元素。

4. **删除与合规。**
   物理删除不会传播。需要墓碑事实，且墓碑保留期应长于最慢节点的离线窗口。
   真删除需要带外协调，无法自动化。

5. **传播延迟期间的行为差异。**
   多签提案在传播到所有节点之前，某用户可能在一个节点已是 admin、
   在另一个节点还不是。这是传播延迟，不是判定分歧：一旦事实到齐，结果必然相同。
   运维上需要注意：新授予的权限不会立刻在全网生效。

6. **查询性能。**
   净票数需要聚合事实表。缓解方式是保留派生缓存（`sponsorTimes.votes`），
   由定时任务或触发器维护，查询路径不变。

## 13. 建议的实施顺序

按「独立有用」排序，每一步都能单独评审与回滚。

1. **OTA 配置签名 + 客户端校验。** 与联邦无关，修复 §10 指出的问题。
2. **响应头补 `nosniff`，`/api/*` 限定为 JSON。** 小改动，堵住内容嗅探面。
3. **投票事实表 + 与现有 `votes` 双写。** 不改 API，验证两边算出的值一致。
4. **多签提案机制：`PROPOSAL_CREATE` / `PROPOSAL_SIGN` + `approved()` 纯函数。**
   可先在单节点内用多个测试密钥验证判定逻辑，不涉及网络。
5. **VIP 迁移：现有 `vipUsers` 转成多签事实，废弃 `config.adminUserID` 的授权作用。**
   这一步必须做，否则权限仍是单点，见 §8.5。
6. **封禁 / 锁定改为多签事实判定。** 判定逻辑抽成纯函数，便于测试。
7. **`sponsorTimes` 派生字段降级为缓存。** 前面几步稳定后再做。
8. **节点间同步：`peers.json` + 签名校验 + 全量拉取。**
9. **置信度分级接入查询层。**

第 1、2 步建议优先于其它所有工作。第 4、5 步在不做联邦的情况下也能改善现状。

## 14. 需要评审拍板的问题

1. 是否接受「只同步事实，不同步结论」这条基线？它是后面所有步骤的前提。
2. 多签阈值定多少？候选集多少节点？（例如 3-of-5）
3. 现有 `vipUsers` 里的账号如何转成多签事实？需要谁参与签署？
4. 规模目标是多少个节点？这直接决定是否需要分片。
5. 是否先只做第 1~7 步（不涉及节点间同步，但提升安全与可维护性）？

## 参考

- `doc/Mirror-Deployment.md` — 现有只读镜像模型
- `doc/Mirror-Status.md` — 现有镜像签名上报协议
- `doc/OTA.md` — 配置下发现状
- `doc/Segment-Architecture.md` — 片段 UUID 与查询架构
- `plan/00-overview.md` — 现有工程化计划
