# PostgreSQL 备份与加密 ZIP

Go 服务使用 `pg_dump --format=custom --compress=gzip:1` 生成完整的 PostgreSQL 归档，包含 `public` 和 `private`。本地文件名含 UTC 时间及随机 UUID，以 `.dump` 结尾。开启上传后，先用 `dumpDatabase.s3Upload.zipPassword` 将整个归档封装为 WinZip AES-256 加密 ZIP，再用 AWS SDK 发起签名 PUT。S3 对象名为 `<path>/database-<时间>-<UUID>.dump.zip`。

本地保留可直接交给 `pg_restore` 的原始文件。ZIP 文件名和条目名称可见，内容需要密码才能解密。密码不会加入对象元数据，未配置密码时禁止启用上传。使用独立的高强度随机密码，并将历次密码与备份分开保管。`config.json5` 应限制访问并排除在版本控制之外。轮换密码不会更改已生成的 ZIP。

## 配置

以下内容合并到现有 `config.json5`。示例中的凭据和 ZIP 密码留空，需在实际部署配置中填写。只信任在配置文件中启用并指定的 HTTPS 端点、桶和路径前缀。支持 AWS S3、Cloudflare R2 等支持路径式访问的 S3 兼容存储。使用 TLS 1.2 或更高版本并校验证书，连接固定到配置中的协议、主机及端口，不跟随重定向，也不使用环境代理。仅 `127.0.0.1` 允许 HTTP，适用于本机服务和隔离测试。

```json
{
  "mode": "production",
  "crons": { "enabled": true },
  "dumpDatabase": {
    "enabled": true,
    "schedule": "0 6 * * *",
    "appExportPath": "/usr/src/export",
    "s3Upload": {
      "enabled": true,
      "endpoint": "https://s3.us-east-1.amazonaws.com",
      "bucket": "private-database-backups",
      "region": "us-east-1",
      "path": "database-backups",
      "accessKeyId": "",
      "secretAccessKey": "",
      "zipPassword": ""
    }
  }
}
```

AWS S3 的 `endpoint` 使用与桶所在区域匹配的区域端点，`region` 填写相同区域。Cloudflare R2 的 `endpoint` 使用 `https://<账户ID>.r2.cloudflarestorage.com`，`region` 填写 `auto`。端点中不重复填写桶名。桶和前缀分别填写在 `bucket` 与 `path`。凭据只需该目标的对象写入权限。

`dumpDatabase_s3Upload_accessKeyId` 和 `dumpDatabase_s3Upload_secretAccessKey` 可为已经配置的目标提供凭据。单独通过环境变量启用上传或替换端点、桶及路径会导致配置校验失败。请将 `zipPassword` 写入不提交到 Git 的 `config.json5`，为每个环境使用独立密码。

- 开启镜像的主站按 `mirror.backupSchedule` 执行，`internal.dump`、白名单快照及日期归档共用一轮导出。`dumpDatabase.enabled=false` 时仅生成镜像所需文件。
- 关闭镜像的生产主站需同时开启 `crons.enabled` 和 `dumpDatabase.enabled`。`dumpDatabase.schedule` 默认每天上海时间 06:00 执行。只读服务和从镜像不会自动执行完整备份。
- 同一进程中正在执行的任务会合并重复触发。加密和 S3 上传在释放数据库快照锁后执行。临时 ZIP 位于归档目录，需要额外磁盘空间。失败时保留已完成的本地 `.dump`，不回退到上传明文。单次 PUT 存在存储服务的对象大小限制。
- `mirror.cleanupManagedBackups` 默认关闭。开启后，新快照发布时检查本节点在 `private.mirror_state` 登记的历史快照。只清理已超过 `mirror.backupDays`、非当前且三个文件均通过 SHA-256 校验的快照。旧版未登记目录、内容被改动或有额外文件的目录、单独保留的日期归档及 S3 对象均不自动删除。

## 备份范围与访问权限

这是**包含私有数据的运维备份**，不是原先可公开分发的 CSV 数据集：

- 保存到私有存储桶，不能通过公开静态目录暴露 `appExportPath`；如以前用 Nginx 公开整个导出目录，升级时需取消该暴露或改用独立私有目录。
- 新建本地导出目录权限为 `0700`，备份文件权限为 `0600`（支持 POSIX 权限的平台）。不改变既有目录的权限。
- 不包含文件系统中的 `config.json5`、节点 `identity.json`、PostgreSQL 集群角色、文件缓存；这些需另行备份。
- 使用 `--no-owner --no-acl --no-publications --no-subscriptions`，恢复时由目标账号拥有对象；数据库授权和复制设置需按目标部署重新配置。
- `pg_dump` 客户端主版本不能旧于数据库服务器。当前 CI 应用镜像包含 PostgreSQL 18 客户端，恢复建议使用相同主版本的数据库和工具。

## 手动运行与恢复验证

在已配置的主站工作目录下使用 `bsb -config config.json5 backup`。开发二进制路径为 `./dist/bsb`。镜像主站需要先完成首次初始化。关闭镜像时，手动命令会创建一次完整日期归档，上传仍需 `s3Upload.enabled=true`。

恢复 S3 对象时，使用支持 WinZip AES 的解压工具，例如 `7z x database-DATE-UUID.dump.zip`，在密码提示中输入对应密码。避免将密码作为命令行参数写入历史记录。确认解压后的文件为 PostgreSQL `.dump` 后，在专用空库中验证。

```sh
pg_restore --list /path/to/database-DATE-UUID.dump
createdb bsb_restore_check
pg_restore --exit-on-error --no-owner --no-acl --dbname=bsb_restore_check /path/to/database-DATE-UUID.dump
```

`TestHTTPSIntegrations` 使用本机 TLS 服务器模拟远程域名，验证 HTTPS 上传、计数、重定向和跨域限制。`TestEncryptedBackup` 使用回环模拟 S3 和真实 PostgreSQL，验证配置加载、重复触发、请求签名、密码错误、归档内容一致性、还原到新库和上传失败后的本地保留。`TestManagedRetention` 验证快照保留范围。
