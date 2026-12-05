# 阶段 1: 恢复测试基线

## 目标

在任何重构前，先让现有测试入口可运行。当前已知问题是测试导入了旧路径：

- `../src/utils/redis`
- `../../src/utils/redis`
- `../../src/utils/redisKeys`

而当前实现位于：

- `src/service/redis/redis.ts`
- `src/service/redis/redisKeys.ts`

## 范围

只修测试基础设施和兼容入口，不改业务行为。

优先选择最小改动：

1. 如果测试旧路径很多，先在 `src/utils/redis.ts` 和 `src/utils/redisKeys.ts` 增加兼容 re-export。
2. 如果旧路径只有少量引用，也可以直接改测试 import。
3. 不在本阶段重写 Mocha 结构，不引入新测试框架。

## 步骤

1. 修复 Redis 测试导入路径。
   - 验证：`npm test` 不再因 `Cannot find module '../src/utils/redis'` 失败。

2. 跑通默认 PostgreSQL 测试。
   - 验证：`npm test` 完整结束并记录失败用例。
   - 如果用例失败，区分“测试入口问题”和“业务断言失败”。

3. 明确 PostgreSQL / Redis 测试运行方式。
   - 默认 `npm test` 读取 `config/test.json`，连接 `localhost:5432`，使用 `ci_db_user` / `ci_db_pass` 和专用数据库 `bsb_test_ci`；先准备 PostgreSQL、Redis 和测试账号权限。
   - `TEST_POSTGRES=1` 保留为读取 `config/ci.json` 的兼容入口，两种配置均使用 PostgreSQL。
   - 验证：记录 `docker/docker-compose-ci.yml` 提供的服务与本地连接是否匹配，并记录实际运行结果。

4. 输出测试状态文档。
   - 建议文件：`test/TEST_BASELINE.md`
   - 内容：当前日期、命令、通过/失败摘要、阻塞项、后续优先级。

## 完成标准

- `npm run tsc` 通过。
- `npm run lint` 无新增 error。
- `npm test` 至少能进入 Mocha 用例执行阶段。
- 所有失败都有分类，而不是停在编译/导入错误。

## 不做

- 不重写所有测试。
- 不引入 `supertest`、`jest`、`vitest`。
- 不调整业务 API 响应。
