# 阶段 6: 缓存、锁、数据访问边界收束

## 目标

在 `segment` 和 `vote` 主链抽取后，统一整理缓存失效、Redis 锁和数据库访问边界，降低遗漏和交叉依赖。

## 缓存边界

当前缓存相关逻辑分布在：

- `src/utils/queryCacher.ts`
- `src/service/redis/redisKeys.ts`
- `src/routes/postSkipSegments.ts`
- `src/routes/voteOnSponsorTime.ts`
- `src/dao/skipSegment.ts`
- `src/dao/portVideo.ts`

建议新增：

- `src/service/segment/segmentCache.ts`
- `src/service/vote/voteCache.ts`

先封装业务动作，不封装 Redis 细节：

- `clearAfterSegmentSubmitted(videoInfo)`
- `clearAfterSegmentVotesChanged(segmentInfo)`
- `clearAfterCategoryChanged(segmentInfo)`
- `clearAfterVideoDurationChanged(videoID, service)`

验证：

- 提交后 GET 能看到新片段。
- 投票后 GET 能看到 vote 变化。
- 类别变化后 hash 查询和 BVID 查询缓存都失效。

## 锁边界

当前锁 key 直接散在业务流程中：

- `postSkipSegment:${videoID}.${userID}`
- `voteOnSponsorTime:${UUID}.${paramUserID}`
- port video 相关锁

建议新增：

- `src/service/segment/segmentLocks.ts`
- `src/service/vote/voteLocks.ts`

只封装 key 生成和 acquire/release 模板，避免锁 key 被多处手写。

验证：

- 重复提交仍返回 429。
- 并发投票仍返回 429 或当前等价行为。
- `finally` 中释放锁的行为不变。

## 数据访问边界

不要急着做泛型 Repository。优先增加按用例命名的 DAO 函数：

- `findActiveWarningsForUser`
- `findDuplicateSegment`
- `findPreviousVisibleSubmissions`
- `insertSubmittedSegment`
- `insertPrivateSubmission`
- `findSegmentForVote`
- `findExistingVote`
- `updateSegmentVotes`
- `upsertPrivateVote`
- `findCategoryVote`
- `upsertCategoryVote`

验证：

- 路由和 service 中直接 `db.prepare` 数量下降。
- SQL 仍集中在 `dao/`，业务规则在 `service/`。

## 事务评估

当前 `db` 和 `privateDB` 均使用 Postgres 适配器，访问同一个数据库中的 `public` 和 `private` schema。阶段 6 评估跨 schema 写入边界并做局部封装。

需要记录：

- 哪些流程的 public/private 写入尚未处于同一事务，存在写入不一致风险。
- 跨 schema 事务是否始终通过同一个连接执行，以及提交后的缓存失效边界。
- 现有 transaction API 是否覆盖这些流程。

## 完成标准

- segment/vote 主链缓存失效入口可枚举。
- 锁 key 不再散落在多个 route/service 中。
- 新增 SQL 优先落到 `dao/`。
- 不做无关 DAO 大迁移。
