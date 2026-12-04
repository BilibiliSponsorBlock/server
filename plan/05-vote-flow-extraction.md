# 阶段 5: 抽取 Vote 投票流程

## 目标

让 `src/routes/voteOnSponsorTime.ts` 从“一个文件处理全部投票规则”变成薄路由加可测试业务模块。

## 当前职责

- HTTP 参数读取
- 用户 ID hash
- IP hash
- Redis 锁
- segment 查询
- VIP / TempVIP / shadow ban / warning 检查
- 普通投票规则
- 恶意投票规则
- 撤销投票规则
- 类别投票规则
- videoDuration 变化检查
- DB 写入 public/private vote
- cache invalidation

## 推荐抽取顺序

### 5.1 输入解析

创建 `src/service/vote/voteInput.ts`。

迁移内容：

- `UUID`
- `userID`
- `type`
- `category`
- GET/POST 兼容

验证：

- 缺少参数仍返回当前 400/200/404 行为。

### 5.2 投票前置上下文

创建 `src/service/vote/voteContext.ts`。

职责：

- 查询 segment
- 计算 `nonAnonUserID`
- 计算 per-segment vote userID
- 计算 hashedIP
- 查询 VIP / TempVIP / ban / own submission

验证：

- 不存在 segment 返回 404。
- shadow banned 用户仍按当前逻辑忽略投票。

### 5.3 普通投票规则

创建 `src/service/vote/normalVoteRules.ts`。

迁移内容：

- type 0 / 1 / 20 / 30 的合法性
- dead segment 投票限制
- locked segment / locked category 限制
- submitter / VIP / TempVIP 特权
- downvote 权重计算

验证：

- `test/cases/voteOnSponsorTime.ts` 中普通投票相关用例通过。
- 规则函数尽量纯函数化，DB 查询放在 context 或 DAO 中。

### 5.4 类别投票

创建 `src/service/vote/categoryVote.ts`。

迁移内容：

- 当前 `categoryVote`
- categoryVotes public/private 表写入
- 类别切换阈值计算
- locked category / locked segment 处理

验证：

- 类别投票、修改类别、VIP 立即修改、提交者修改规则全部通过。

### 5.5 视频时长变化检查

创建 `src/service/vote/voteVideoDuration.ts`。

迁移内容：

- `updateSegmentVideoDuration`
- `checkVideoDuration`
- `videoDurationChanged`

验证：

- VIP upvote 更新 videoDuration。
- downvote 触发隐藏过期片段。

### 5.6 写入与结果

创建 `src/service/vote/voteMutation.ts`。

迁移内容：

- private votes upsert/update
- public sponsorTimes votes 更新
- VIP upvote/downvote 后 hidden/locked 更新
- cache invalidation

验证：

- DB 状态和 HTTP 响应与当前一致。

## 路由最终形态

`voteOnSponsorTime` 最终只保留：

1. 解析输入。
2. 获取 IP。
3. 调用 `vote(...)` 或新的 vote service。
4. 映射 `{ status, message, json }` 到 Express response。

## 完成标准

- `voteOnSponsorTime.ts` 明显变薄。
- 类别投票和普通投票可以分别测试。
- `postSkipSegments.ts` 调用的 `vote(...)` 兼容入口保留，直到所有调用方迁移完成。
