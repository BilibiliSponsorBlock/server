# Re: Bilibili Sponsor Block 服务端

本项目是 Bilibili Sponsor Block 浏览器插件的服务端，为插件提供片段数据、社区 API 和相关服务。它基于 Hanydd 的原项目移植和持续开发，尽量保持兼容，同时完善服务端功能与部署体验。

## 开发流程

服务端使用 Node.js 22，前端使用 React 与 Vite。开发时从仓库根目录安装依赖、准备本地配置与 PostgreSQL/Redis，再启动服务：

```sh
npm ci
npm run dev
```

常用检查命令：

```sh
npm run tsc
npm run lint
npm test
npm run web:build
```

`npm test` 会重置专用测试数据库中的数据；请确认配置指向可丢弃的本地测试库。完整本地配置、测试环境和代码目录说明见[开发指南](doc/Development.md)。提交格式与 PR 流程见[贡献指南](CONTRIBUTING.md)。

## 文档

入口见[文档索引](doc/README.md)。安全问题的私下报告方式见[安全政策](SECURITY.md)。

## 致谢

感谢 Bilibili Sponsor Block 原项目开发者 Hanydd 公开服务端代码并持续维护项目；感谢所有提供反馈、测试和代码贡献的开发者，以及报告问题和提交片段数据的社区用户。

感谢 [Bilibili Blocker](https://github.com/guoyunhe/bilibili-blocker) 分享内容分类思路与公开规则名单。服务端的分类、名单来源及导入方式见[内容标记规范](doc/Content-Classification.md)。

## 许可

本项目遵循 AGPL-3.0-only 开源协议。
