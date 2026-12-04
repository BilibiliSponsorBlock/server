# 阶段 4: 抽取 Segment 查询流程

## 目标

收束 `GET /api/skipSegments`、`GET /api/skipSegments/:prefix` 和 `GET /api/searchSegments` 的查询、筛选、分组逻辑。

## 当前重点文件

- `src/routes/getSkipSegments.ts`
- `src/routes/getSearchSegments.ts`
- `src/dao/skipSegment.ts`
- `src/utils/parseSkipSegments.ts`
- `src/utils/parseParams.ts`

## 推荐抽取顺序

### 4.1 参数解析与校验边界

保留现有 `parseSkipSegments` / `parseParams`，只补充测试和命名整理。

验证：

- `category` / `categories`
- `actionType` / `actionTypes`
- JSON 解析错误
- hash prefix 格式错误

### 4.2 分组和选择算法

创建 `src/service/segment/segmentSelection.ts`。

迁移内容：

- `getBestChoice`
- `chooseSegments`
- `buildSegmentGroups`
- `splitPercentOverlap`

验证：

- 使用纯函数测试覆盖 overlap、locked、POI、full video。
- 现有 `getSkipSegments` 用例通过。

### 4.3 shadow hidden 过滤

创建 `src/service/segment/segmentVisibility.ts`。

迁移内容：

- `prepareCategorySegments` 中 shadowHidden IP 查询与过滤逻辑。

验证：

- shadowHidden 片段只对原 IP 可见。
- 高负载时行为与当前一致。
- cache 行为不被改变。

### 4.4 hash 查询编排

创建 `src/service/segment/segmentQuery.ts`。

迁移内容：

- `getSegmentsByHash`
- BVID 查询通过 hash 前缀复用逻辑
- old client 的 `poi_highlight` 兼容

验证：

- `GET /api/skipSegments`
- `GET /api/skipSegments/:prefix`
- ETag 设置行为不变。

### 4.5 searchSegments 查询

`getSearchSegments.ts` 先只抽纯函数：

- `getSortField`
- `getLimit`
- `getPage`
- `filterSegments`

验证：

- 搜索过滤、分页、排序测试通过。

## 完成标准

- 查询选择算法可独立测试。
- 路由仍负责 HTTP 响应，不承担复杂分组规则。
- DAO 只负责取原始 DB 数据，不混入展示筛选规则。
