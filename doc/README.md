# 文档索引

## 开发与协作

- [开发指南](Development.md)：环境要求、本地启动、测试数据库和目录结构。
- [贡献指南](../CONTRIBUTING.md)：提交格式、署名隐私、代码检查和 Pull Request 流程。
- [安全政策](../SECURITY.md)：漏洞私下报告和凭据处理。

## API 与功能

部分从 SponsorBlock 继承的旧接口尚无完整的本地说明，可参考[原项目 API 文档](https://wiki.sponsor.ajayyy.app/index.php/API_Docs)。

- [内容标记规范](Content-Classification.md)：视频和 UP 主标签、分类、证据与投票状态。
- [内容标记 API](Content-Classification-API.md)：提交、投票、批量查询和分类名单分页接口。
- [CID 替换与片段迁移](CID-Migration.md)：验证规则、迁移接口、原子写入和缓存。
- [插件版本更新 API](Extension-Update-API.md)：稳定版查询、发布鉴权和专用密钥。
- [OTA](OTA.md)：OTA 功能说明。
- [每日跳过统计](Daily-Skip-Stats.md)：采集设计、隐私边界和数据规则。
- [每日跳过统计评审](Daily-Skip-Stats-Review.md)：设计评审记录与验证结果。
- [贡献统计 API](Contribution-Stats-API.md)：贡献统计接口与查询约束。
- [网站统计 API](Web-Statistics-API.md)：网站概览、历史和排行榜接口。
- [网站托管](Web-Hosting.md)：服务端前端静态资源托管方式。

## 架构与数据

- [分类配置](Category-Configuration.md)：片段分类配置、动作支持和旧配置兼容。
- [片段架构](Segment-Architecture.md)：查询、投稿、投票、事务、可见性与缓存边界。
- [数据库结构](DatabaseSchema.md)：公开与私有 schema、表和索引。
- [服务迁移与升级流程](Service-Migration-and-Upgrade-Workflow.md)：服务角色迁移、数据库切换和升级约束。

## 部署与发布

- [CI/CD 构建与发布](CI-CD.md)：检查与镜像工作流触发规则、标签和产物。
- [主站构建与部署](Production-Deployment.md)：生产配置、CI 产物部署、健康检查和回滚。
