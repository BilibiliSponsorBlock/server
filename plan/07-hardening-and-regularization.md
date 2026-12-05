# 阶段 7: 工程化加固与正规化

## 目标

在核心主链边界稳定后，补齐项目工程化短板，让后续维护更接近正规后端项目。

## 配置

问题：

- `config/config.json.example` 带注释，不是合法 JSON。
- `config.ts` 运行时类型校验较弱。
- 默认值、迁移逻辑、环境变量覆盖混在一个文件。

建议：

1. 保留兼容读取逻辑。
2. 新增合法 `config.example.json` 或明确改名为 `config.example.jsonc`。
3. 增加配置说明表。
4. 再评估是否引入轻量 schema 校验。

验证：

- 新用户按 README 能创建可启动配置。
- `npm run tsc` 通过。

## 脚本和运行方式

问题：

- `package.json` 声明 Node `>=18`，Dockerfile 使用 Node 22。
- `npm test` 依赖 PostgreSQL 和 Redis，需要保持测试配置与依赖服务说明一致。
- `nodemon` 当前会先跑测试再启动，开发体验较重。

建议：

- 保持 `npm test`、`npm run tsc` 入口，文档化默认 `config/test.json` 的 PostgreSQL/Redis 依赖，以及 `TEST_POSTGRES=1` 选择 `config/ci.json` 的兼容方式。
- 明确推荐 Node 版本。
- 在 README 中区分开发启动、测试启动、生产启动。

验证：

- README 命令能在新 clone 环境复现。

## 质量门禁

建议保留当前工具链，逐步增强：

- `npm run tsc`
- `npm run lint`
- `npm test`
- 覆盖率只作为参考，不作为短期硬门禁。

不建议短期启用：

- 全量 `noImplicitAny`
- 全量 `strictNullChecks`
- 大规模格式化

这些会造成大量无关 diff。

## 文档

建议补充：

- `doc/API_CONTRACT_CURRENT.md`
- `doc/DEPLOYMENT.md`
- `doc/CONFIGURATION.md`
- `doc/TESTING.md`
- `doc/ARCHITECTURE.md`

架构文档应描述当前事实和演进方向，避免写成理想架构。

## 观测与运维

已有 OpenTelemetry 入口。建议补：

- 如何启用。
- 推荐环境变量。
- `/api/status` 和 `/api/ready` 的使用方式。
- Redis/Postgres 高负载指标解释。

## 完成标准

- 新贡献者能按 README 跑起来。
- 测试命令和依赖服务清楚。
- 配置样例合法或明确标注 jsonc。
- 文档能解释当前架构，不误导后续重构。
