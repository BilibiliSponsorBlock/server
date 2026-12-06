# CI/CD 构建与发布

服务端使用两个独立的 GitHub Actions 工作流：

- [Server checks](../.github/workflows/checks.yml)：Node.js 22、PostgreSQL 16 和 Redis 7；运行前端构建、ESLint、TypeScript 编译及完整服务端测试。
- [Build and publish server](../.github/workflows/build-and-publish.yml)：构建 Docker 镜像并发布到 GitHub Container Registry（GHCR）。

## 触发规则

| 事件 | 检查 | 镜像构建与发布 |
| --- | --- | --- |
| 推送到 `master` | 运行 | 独立运行，发布 `dev` 与 `sha-<完整提交号>` |
| 针对 `master` 的 Pull Request | 运行 | 不运行 |
| 推送新建的 Git tag | 不运行 | 发布 `latest` 与 `sha-<完整提交号>` |
| 手动运行 | 分支上运行，tag 上跳过 | 仅 `master` 手动运行会发布 `dev` |

两个工作流彼此独立。`master` 推送时，检查失败不会自动阻止镜像构建或发布；因此镜像发布成功本身不能证明检查通过。tag 工作流仅在新 tag 推送时发布；手动运行 tag 构建、更新已有 tag 或删除 tag 不会发布镜像。

## 镜像

构建使用仓库根目录作为 context，显式指定 `docker/Dockerfile`，目标平台为 `linux/amd64`。镜像名按 GitHub 仓库名称转换为小写，默认路径为：

```text
ghcr.io/bilibilisponsorblock/server:dev
ghcr.io/bilibilisponsorblock/server:latest
ghcr.io/bilibilisponsorblock/server:sha-<完整提交号>
```

发布使用 GitHub Actions 内置 `GITHUB_TOKEN` 和 `packages: write` 权限，不需要另配 PAT。首次发布后，在 GitHub Packages 中检查镜像访问权限；私有镜像需要部署机器先登录 GHCR。Actions 运行摘要记录提交号、镜像标签和 digest。

## 部署要求

应用代码、Dockerfile、Compose 和运行配置的生产发布都必须部署与目标提交对应的 CI/CD 产物。提交并推送到 `master` 后，分别确认同一提交的 `Server checks` 与 `Build and publish server` 成功，再核对镜像的 SHA 标签、digest 和 OCI revision。

不要在本地或生产服务器自行构建镜像替代 CI 产物。完整切换、健康检查与回滚步骤见[主站构建与部署](Production-Deployment.md#ci-产物部署)。
