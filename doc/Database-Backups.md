# PostgreSQL 定时备份与 S3 上传

`src/cronjob/dumpDatabase.ts` 是自动备份、手动备份和镜像快照共用的入口。同一轮备份只执行一次 `pg_dump --format=custom --compress=gzip:1`，生成包含结构、数据、索引、序列及 `public`、`private` 等 schema 的完整 PostgreSQL 归档。产物可直接交给 `pg_restore`。

生产模式启用 Mirror 时，入口等待 `createSnapshot()` 完成，再复用 `mirror.backupDirectory/<snapshot-id>/internal.dump`。镜像传输所需的白名单业务数据从这个完整归档离线提取为 `business.sql.gz`，不再为业务数据或日期归档重复读取数据库。未生成就绪快照时备份报错，不会另起一次 `pg_dump`。

旧逐表 CSV 导出处理器和 CSV 配置已移除，也不再生成 `database.zip`。对外同步请使用镜像快照和增量同步；完整归档包含私有数据，只用于运维恢复。

## 文件名与保留策略

保留日期归档时，每次成功备份生成一个新文件，例如：

```text
database-2026-12-12T06-00-00-123Z-3d26f19f-6cf8-4cb0-8878-40287790bce1.dump
```

日期时间为 **UTC**（文件名中的 `Z`）；毫秒及随机 UUID 避免同一天多次运行覆盖。文件位于 `dumpDatabase.appExportPath`，S3 上传使用同一个文件名，可添加 `s3Upload.path` 前缀。

- 生产 Mirror 开启且 `dumpDatabase.enabled=true` 时，完整 `internal.dump` 通过硬链接保留为日期归档；跨文件系统或不支持硬链接时回退到复制。复制在临时目录完成，再原子移动到最终路径。两条路径都不重新导出数据库。
- 生产 Mirror 开启且 `dumpDatabase.enabled=false` 时，只返回就绪的 `internal.dump` 路径，不另外保留日期归档，也不上传 S3；镜像快照照常生成。
- 无生产 Mirror 快照时，显式调用直接生成完整日期归档。只有 `pg_dump` 成功退出且产物非空，才将临时文件原子移动到最终路径并上传。
- 同一个进程中的并发触发共享正在执行的任务，避免重复执行。
- 日期归档的本地及 S3 历史均不自动删除；本工具只清理本次执行的临时文件。Mirror 按 `mirror.backupDays` 清理快照目录不会删除已保留的日期归档。
- S3 上传失败会保留完整本地备份，记录失败并让调用方收到错误；定时任务会捕获并记录错误。没有后台上传补偿任务，重新执行会生成一份新的备份。
- 存储桶自身配置的生命周期规则仍可能删除对象；本工具不会创建、修改或绕过这些规则。

## 配置

合并到现有根目录 `config.json`，保留原有 PostgreSQL 等配置：

```json
{
  "mode": "production",
  "readOnly": false,
  "crons": { "enabled": true },
  "dumpDatabase": {
    "enabled": true,
    "schedule": "0 6 * * *",
    "appExportPath": "/usr/src/export",
    "s3Upload": {
      "enabled": true,
      "endpoint": "https://ACCOUNT_ID.r2.cloudflarestorage.com",
      "bucket": "private-database-backups",
      "region": "auto",
      "path": "database-backups",
      "accessKeyId": "",
      "secretAccessKey": ""
    }
  }
}
```

自动备份仅在 `mode=production` 且 `readOnly=false` 时运行，统一由 Mirror runtime 调度，不再由通用 cron 重复启动；镜像节点模式不自动生成完整备份：

- `mode=production` 且 `mirror.enabled=true`：使用 `mirror.backupSchedule`；不依赖 `crons.enabled` 或 `dumpDatabase.enabled`。`dumpDatabase.enabled` 此时只控制额外日期归档和 S3 上传。
- `mode=production` 且 Mirror 关闭：需同时启用 `dumpDatabase.enabled`、`crons.enabled`，并且 `readOnly=false`，使用 `dumpDatabase.schedule`。默认 `0 6 * * *` 为进程本地时间每天 06:00。
- 显式手动运行不受自动任务开关限制；没有生产 Mirror 时，即使 `dumpDatabase.enabled=false`，仍生成完整日期归档并按 `s3Upload` 配置上传。

生产镜像默认时区为 `Asia/Hong_Kong`；日期文件名始终使用 UTC。设置 `s3Upload.enabled=false` 仅关闭上传。`appExportPath`、`s3Upload` 配置名保持兼容；旧 `tables`、`minTimeBetweenMs`、`postgresExportPath` 字段可从现有 JSON 删除，遗留字段会被忽略，不会限制完整备份的表范围。消费旧 CSV 或 `database.zip` 的程序需改用适合其权限的镜像同步或日期归档。

凭据可通过现有 Compose 的 override 显式传给容器：

```yaml
services:
  server:
    environment:
      dumpDatabase_s3Upload_accessKeyId: ${BACKUP_S3_ACCESS_KEY_ID}
      dumpDatabase_s3Upload_secretAccessKey: ${BACKUP_S3_SECRET_ACCESS_KEY}
```

部署环境文件中填写这两个值，勿提交到 Git。**先在 JSON 中定义完整 `s3Upload` 字段**：配置加载器仅覆盖已有字段，且 Compose `--env-file` 不会自动把任意变量传入容器。应用本身不自动加载 `.env`。

生产 Compose 已把 `EXPORT_PATH` 挂载到 `/usr/src/export`。按现有 CI 产物部署流程更新应用及配置，不在生产服务器自行构建；环境变量更改需重新创建容器，单纯 restart 不会更新容器环境。生产 Mirror 的自动备份时间由 `mirror.backupSchedule` 控制，日期归档不再有独立定时任务。

## 备份范围与访问权限

这是**包含私有数据的运维备份**，不是原先可公开分发的 CSV 数据集：

- 保存到私有存储桶，不能通过公开静态目录暴露 `appExportPath`；如以前用 Nginx 公开整个导出目录，升级时需取消该暴露或改用独立私有目录。
- 新建本地导出目录权限为 `0700`，备份文件权限为 `0600`（支持 POSIX 权限的平台）。不改变既有目录的权限。
- 不包含文件系统中的 `config.json`、节点 `identity.json`、PostgreSQL 集群角色、文件缓存；这些需另行备份。
- 使用 `--no-owner --no-acl --no-publications --no-subscriptions`，恢复时由目标账号拥有对象；数据库授权和复制设置需按目标部署重新配置。
- `pg_dump` 客户端主版本不能旧于数据库服务器。当前 CI 应用镜像包含 PostgreSQL 18 客户端，恢复建议使用相同主版本的数据库和工具。

## 手动运行与恢复验证

在已有应用容器的 `/usr/src/app` 中，用该容器现有配置手动执行（输出成功保存的本地文件路径）：

```sh
node -e 'require("./dist/src/cronjob/dumpDatabase").dumpDatabase().then(file => console.log(file)).catch(error => { console.error(error); process.exitCode = 1; })'
```

归档可以先列出内容，再恢复到**新建的空测试数据库**验证；使用部署环境提供的 `PGHOST`、`PGPORT`、`PGUSER`、`PGPASSFILE` 或 `PGPASSWORD`：

```sh
pg_restore --list /path/to/database-DATE-UUID.dump
createdb bsb_restore_check
pg_restore --exit-on-error --no-owner --no-acl --dbname=bsb_restore_check /path/to/database-DATE-UUID.dump
```

不要把上面的检查数据库名替换成正在使用的生产数据库。

## 与 Mirror 快照的关系

生产 Mirror 的 `internal.dump`、`business.sql.gz` 和 `manifest.json` 共用一次完整数据库导出。`internal.dump` 用于完整恢复和可选的日期归档/S3，`business.sql.gz` 是从该归档离线筛出的白名单业务数据，用于镜像初始化；详见 [Mirror.md](Mirror.md)。Mirror 快照目录继续受 `mirror.backupDays` 管理，日期归档及已上传 S3 的文件不受此配置影响。启用日期归档只保留本次完成的完整文件，不扫描、补传或删除历史快照。
