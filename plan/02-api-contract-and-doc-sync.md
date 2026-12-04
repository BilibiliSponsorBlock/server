# 阶段 2: API 契约与文档对齐

## 目标

把 `doc/API.md` 中的用户期望和当前代码实际行为对齐，形成重构期间的验收标准。这里的重点是“记录差异”，不是马上修正所有差异。

## 输入

- 用户事实源：`doc/API.md`
- 业务规则补充：`doc/Category.md`、`doc/Category-Types.md`、`doc/Creating Segments.md`
- 代码事实源：`src/app.ts`、`src/routes/*.ts`
- 测试事实源：`test/cases/*.ts`

## 步骤

1. 从 `src/app.ts` 提取公开路由清单。
   - 验证：每个公开 API 都能映射到一个 route handler。

2. 对 `segment` 主链建立契约表。
   - `GET /api/skipSegments`
   - `GET /api/skipSegments/:prefix`
   - `POST /api/skipSegments`
   - `GET /api/searchSegments`
   - `GET /api/segmentInfo`
   - 验证：记录参数、状态码、响应体字段、缓存头。

3. 对 `vote` 主链建立契约表。
   - `GET /api/voteOnSponsorTime`
   - `POST /api/voteOnSponsorTime`
   - 验证：记录普通投票、撤销投票、类别投票、VIP/TempVIP/提交者特殊规则。

4. 标记文档与代码差异。
   - 例：文档说“无数据返回 404”，但某些接口当前可能返回 `[]`。
   - 验证：每个差异都注明“保留当前行为”还是“后续按文档修正”。

5. 增加轻量契约测试。
   - 优先使用现有 `test/cases` 风格。
   - 只验证关键状态码和响应结构，不做脆弱快照。

## 输出

建议新增：

- `doc/API_CONTRACT_CURRENT.md`
- 或 `test/CONTRACT_COVERAGE.md`

## 完成标准

- `segment` 和 `vote` 主链的核心端点都有当前契约记录。
- 后续重构可以明确判断“行为是否被改变”。
- 如果需要改变行为，必须单独列为修复任务，不能混入重构提交。

## 不做

- 不统一所有错误响应格式。
- 不把所有 wiki 文档迁移成 OpenAPI。
- 不新增破坏性 API 行为。
