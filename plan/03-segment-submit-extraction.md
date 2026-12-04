# 阶段 3: 抽取 Segment 提交流程

## 目标

让 `src/routes/postSkipSegments.ts` 逐步变薄，但保持 `POST /api/skipSegments` 行为不变。

## 当前问题

`postSkipSegments.ts` 同时负责：

- query/body 参数预处理
- 私有用户 ID hash
- cid 补全
- Redis 锁
- 字段验证
- 用户警告检查
- 视频时长变化处理
- 分类锁定检查
- 重复提交检查
- 自动审核
- 写入 public/private DB
- 保存 videoInfo
- 清理缓存
- HTTP 响应

## 推荐抽取顺序

### 3.1 输入解析

创建 `src/service/segment/submitSegmentInput.ts`。

迁移内容：

- `preprocessInput`
- query/body 兼容逻辑
- 默认 `actionType`
- `description` 默认值
- 逗号小数转换
- `userAgent` 解析

验证：

- `postSkipSegments` 相关测试通过。
- 单独补充输入解析测试，覆盖 query 提交、body 提交、默认 actionType。

### 3.2 基础验证

创建 `src/service/segment/segmentValidation.ts`。

迁移内容：

- `checkInvalidFields`
- 单个 segment 时间规则
- category/actionType 支持关系
- POI / full / sponsor 最短时长规则

验证：

- 400 类测试行为不变。
- 返回文案暂不修改。

### 3.3 用户与审核规则

创建 `src/service/segment/segmentSubmissionRules.ts`。

迁移内容：

- `checkUserActiveWarning`
- `autoModerateSubmission`
- `checkByAutoModerator`
- `mergeTimeSegments`
- `canSubmit` 权限检查调用

验证：

- warning、automod、权限相关测试通过。
- 自动审核的 80% 规则有最小单测覆盖。

### 3.4 视频时长与锁定类别

创建 `src/service/segment/videoDurationChange.ts`。

迁移内容：

- `updateDataIfVideoDurationChange`
- 删除 lock category 的触发逻辑保留原行为

验证：

- 视频时长变化会隐藏旧片段。
- cid 错误仍返回原状态码和原文案。

### 3.5 写入与结果构造

创建 `src/service/segment/segmentSubmission.ts`。

迁移内容：

- UUID 生成
- sponsorTimes 插入
- private sponsorTimes 插入
- `saveVideoInfo`
- 返回 `[{ UUID, category, segment }]`

验证：

- 成功提交返回结构不变。
- DB 写入字段不变。
- cache invalidation 不丢失。

## 路由最终形态

`postSkipSegments` 最终只保留：

1. 调用输入解析。
2. 获取 IP。
3. 调用提交服务。
4. 把服务结果映射成当前 HTTP 响应。

## 完成标准

- `postSkipSegments.ts` 明显变薄。
- 每次抽取都能独立通过测试。
- 没有引入全局 DI 框架。
- 没有改变 API 状态码和响应体。
