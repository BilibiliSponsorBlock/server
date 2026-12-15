# 参与贡献

感谢你愿意改进 Bilibili SponsorBlock 服务端。提交 Issue 或 Pull Request 前，请先阅读本指南。

## 开始之前

- 先搜索已有 Issue 和 Pull Request，避免重复讨论。
- 缺陷报告请提供复现步骤、预期结果和实际结果；删除访问令牌、Cookie、真实用户标识、个人信息和生产数据。
- 新功能或较大的结构调整，建议先开 Issue 说明问题和方案，得到维护者反馈后再投入实现。
- 只提交与当前问题相关的改动。不要把格式化全仓、无关重构或生成文件混入修复。

## 本地开发

- 服务端使用 Go 1.27.5 或更高版本；TypeScript 仅用于 `web/` 前端，前端构建需要 Node.js 26 或更高版本。下列命令从仓库根目录运行。
- 按 [README](README.MD) 用环境变量或 `config.json5` 配置本地 PostgreSQL 和 Redis。不要使用或复制生产数据与凭据。
- 常用检查：

  ```sh
  make test-go
  make web
  # 配好隔离依赖及 BSB_GO_TEST=1 后运行完整检查
  make check-go
  ```

- `make test-go` 对 `cmd/`、`internal/` 和 `test/` 运行带竞态检测的 Go 测试。依赖 PostgreSQL、Redis 或完整服务进程的用例需要 `BSB_GO_TEST=1`；连接方式见[隔离测试](doc/Go-Server.md#隔离测试)。只使用可丢弃的回环测试服务和 `bsb_test_*` 数据库，测试会写入、清理测试数据。
- `make web` 安装并构建前端。已有依赖时可用 `npm --prefix web run build`；开发服务器使用 `npm --prefix web run dev`。根目录没有 npm 工程。
- 修改 API、数据库结构、部署方式或用户可见行为时，同步更新相应文档和迁移说明。
- Go 入口位于 `cmd/bsb/`，业务逻辑及原生测试位于 `internal/server/`，跨进程 HTTP 测试位于 `test/`。SQL 使用 `internal/server/sql/` 的嵌入查询及业务模块中的参数化语句，事务内始终复用同一执行器。更详细的边界见[片段架构说明](doc/Segment-Architecture.md)。

## 提交格式

提交标题使用 Conventional Commits 风格：

```text
<type>(可选范围): <简短、明确的描述>
```

推荐类型：

| 类型 | 用途 |
| --- | --- |
| `feat` | 新功能 |
| `fix` | 缺陷修复 |
| `docs` | 文档变更 |
| `refactor` | 不改变外部行为的代码整理 |
| `perf` | 性能改进 |
| `test` | 测试变更 |
| `build` | 构建、依赖或打包配置 |
| `ci` | CI 工作流 |
| `chore` | 其他维护工作 |

示例：

```text
feat(cid): validate replacement previews
fix(api): reject malformed segment ranges
docs: explain local PostgreSQL setup
```

标题使用英文，采用祈使、具体的描述，建议不超过 72 个字符，不要以句号结尾。需要不兼容变更时，在提交正文中说明影响和迁移方式；可使用 `BREAKING CHANGE: ...` 标记。

## Git 身份与隐私

公开贡献会关联到提交记录以及提交所用的 GitHub 账号，可能会暴露你的用户名、头像和其他公开信息。

如果你不希望公开真实姓名或个人邮箱：

1. 使用专门的、不会暴露真实姓名或个人资料的 GitHub 账号，并检查其用户名、头像、简介、关联网站及公开活动。该账号仍会公开显示在贡献记录中；不要使用可识别自己的复用用户名。
2. 在 GitHub 的 **Settings → Emails** 中启用保持邮箱地址私密，并使用 GitHub 为该账号提供的 `noreply` 地址。优先复制设置页给出的完整地址；常见格式为 `<数字ID>+<用户名>@users.noreply.github.com`。
3. 仅在本仓库配置提交身份，避免意外改动其他项目的身份：

   ```sh
   git config user.name "你的公开化名"
   git config user.email "你的GitHub-noreply地址"
   git config --show-origin --get-regexp '^user\.(name|email)$'
   ```

4. 推送前检查提交。

## Pull Request

- 目标分支为 `master`。每个 PR 聚焦一个问题，说明背景、方案、用户可见影响和验证方式，并关联相关 Issue。
- 保持改动易于审查；对关键逻辑补充测试。不要提交 `node_modules`、构建产物、本地配置、数据库导出或真实凭据。
- PR 描述中列出实际运行的检查；未运行的检查请说明原因。CI 通过不替代对数据库迁移、隐私和部署影响的说明。
- 维护者可能要求拆分改动、补充测试或修改设计。请在讨论中回应，并在更新后说明已解决的意见。

## 讨论方式

保持尊重、具体和协作。围绕问题与代码讨论，不攻击个人；欢迎提出不同意见，也请说明可复现证据或设计依据。维护者负责最终合并决定，并可关闭重复、离题、无法复现或违反行为规范的讨论。

贡献内容按仓库的 AGPL-3.0-only 许可提供。提交 PR 前请确认你有权提交这些内容，并同意仓库 PR 模板中的许可条款。
