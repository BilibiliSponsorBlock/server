# SponsorBlockServer 渐进式工程化计划

## 定位

本计划替换原来的“大规模 Controller-Service-Repository 重建计划”。新的目标不是一次性换架构，而是在保持外部 API 行为不变的前提下，围绕 `segment` 和 `vote` 两条主链做小步抽取，让代码逐步具备可测试、可维护、可演进的边界。

## 基本判断

- `doc/` 是用户维护的业务与 API 事实源，重构时优先用它校验意图。
- `plan/` 只是执行计划，不代表当前代码事实。
- 现有测试数量不少，但当前 `npm test` 入口存在旧路径问题，必须先修复。
- `src/routes/postSkipSegments.ts`、`src/routes/getSkipSegments.ts`、`src/routes/voteOnSponsorTime.ts` 是优先改造对象。
- 暂不引入 `tsyringe`、Controller 基类、泛型 Repository 基类；先用普通函数、按用例命名的模块和现有 DAO 模式完成边界收束。

## 成功标准

每个阶段完成后都必须满足：

1. `npm run tsc` 通过。
2. `npm run lint` 无新增 error，尽量不新增 warning。
3. 当前阶段相关测试通过；如果现有测试入口不可用，必须先在阶段 1 修复。
4. API 状态码和响应体不因重构被静默改变。
5. 每个改动都能追溯到 `segment` / `vote` 主链或工程化基线。

## 阶段列表

| 阶段 | 文件 | 目标 |
| --- | --- | --- |
| 1 | `01-restore-test-baseline.md` | 修复现有测试入口，建立重构保护网 |
| 2 | `02-api-contract-and-doc-sync.md` | 对齐 `doc/API.md` 与当前实际行为，形成契约清单 |
| 3 | `03-segment-submit-extraction.md` | 小步抽取 `POST /api/skipSegments` 提交流程 |
| 4 | `04-segment-query-extraction.md` | 小步抽取 `GET /api/skipSegments` 查询与筛选流程 |
| 5 | `05-vote-flow-extraction.md` | 小步抽取 `POST/GET /api/voteOnSponsorTime` 投票流程 |
| 6 | `06-cache-lock-data-boundaries.md` | 收束缓存失效、锁 key、数据访问边界 |
| 7 | `07-hardening-and-regularization.md` | 补齐配置、部署、文档、质量门禁 |

## 执行原则

- 一次只迁移一个可验证行为切片。
- 先复制测试覆盖，再移动代码。
- 路由文件先变薄，不追求一次性变成 Controller。
- 新模块命名按业务用例，而不是按抽象层命名。
- 错误响应格式暂不统一为 JSON，避免破坏现有客户端。
- 发现无关问题只记录，不顺手重构。

## 推荐目标结构

短期目标结构：

```text
src/
  routes/
    postSkipSegments.ts
    getSkipSegments.ts
    voteOnSponsorTime.ts
  service/
    segment/
      submitSegmentInput.ts
      segmentValidation.ts
      segmentSubmission.ts
      segmentQuery.ts
    vote/
      voteInput.ts
      voteRules.ts
      voteMutation.ts
  dao/
    skipSegment.ts
    vote.ts
    warning.ts
    lockCategory.ts
```

这不是强制目录大迁移，而是后续阶段的收敛方向。每个文件只有在承接真实抽取时才创建。

## 提案（非执行计划）

以下文件是待评审的方向性提案，不属于上面的阶段序列，不代表已决定的实现。

| 文件 | 内容 |
| --- | --- |
| `08-federated-node-network.md` | 社区自建可写节点的联邦网络方案：只同步事实、判定本地计算，不含仲裁节点 |
