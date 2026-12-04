# Bilibili Sponsor Block服务端

Bilibili Sponsor Block是一个帮你跳过视频中恰饭部分的浏览器插件。本项目是插件的服务端代码，移植自YouTube的[Sponsor Block](https://github.com/ajayyy/SponsorBlockServer)。更详细的展示和安装请参考 <https://github.com/hanydd/BilibiliSponsorBlock。>

生产部署使用 Docker；从零部署请阅读下面的部署文档。本地开发步骤不等同于生产部署步骤。

本项目（包括此文档）正在开发中，更多功能敬请期待。

# 客户端

浏览器插件客户端的项目地址: <https://github.com/hanydd/BilibiliSponsorBlock>

# 构建项目

0. 安装node，git，npm，熟悉命令行工具。

1. 执行 `npm install` 安装依赖。

2. 将 `config.json.example` 重命名为 `config.json`，并且调整里面的参数。记得删除所有的注释。

    如果您想要链接postgres数据库，需要在`config.json`文件中配置数据库地址；如果没有配置数据库，那么将会在`database`文件夹中自动创建一个sqlite数据库。

3. 执行 `npm run test` 运行所有测试，执行 `npm run start` 启动项目。

# 开发

使用命令 `npm run dev` 启动服务，可以在项目文件发生变化的时候自动重启服务。

# API 文档

移植部分的代码暂时没有接口文档，可以暂时参考[原项目文档](https://wiki.sponsor.ajay.app/index.php/API_Docs)

## CID 替换与片段迁移

主站支持通过 `POST /api/cidReplacement` 上报同一 BV 的单 P 视频更换 CID。服务端验证新旧预览后，只迁移通过检查的片段，保留 UUID、投票和播放次数；证据不足的片段留在旧 CID。

接口、判定标准、原子写入、缓存限制及客户端接入见 [CID 迁移说明](doc/CID-Migration.md)。

# 部署文档

- [分类配置](doc/Category-Configuration.md)：统一分类定义、动作、来源和旧配置迁移。
- [主站构建与部署](doc/Production-Deployment.md)：环境依赖、应用配置、构建发布和运行检查。
- [镜像部署](doc/Mirror-Deployment.md)：网络要求、PostgreSQL 逻辑复制、Redis、Nginx 提交回源和验收。
- [镜像状态协议](doc/Mirror-Status.md)：可选的节点注册、签名上报和公开状态接口。


# 协议

本项目遵循 AGPL-3.0 开源协议。
