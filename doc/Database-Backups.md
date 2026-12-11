# PostgreSQL 定时备份与 S3 上传

`src/cronjob/dumpDatabase.ts` 使用 `pg_dump --format=custom` 生成完整应用数据库备份，包含结构、数据、索引、序列及 `public`、`private` 等 schema。产物是 PostgreSQL 自定义格式 `.dump`，可直接交给 `pg_restore`，不再逐表导出 CSV、等待固定 10 秒或生成 `database.zip`。

## 文件名与保留策略

每次成功备份生成一个新文件，例如：

```text
database-2026-12-12T06-00-00-123Z-3d26f19f-6cf8-4cb0-8878-40287790bce1.dump
```

日期时间为 **UTC**（文件名中的 `Z`）；毫秒及随机 UUID 避免同一天多次运行覆盖。文件位于 `dumpDatabase.appExportPath`，S3 上传使用同一个文件名，可添加 `s3Upload.path` 前缀。

- 只有 `pg_dump` 成功退出且产物非空，才将临时文件原子移动到最终路径并上传。
- 同一个进程中的并发触发共享正在执行的任务，避免重复执行。
- 本地及 S3 历史备份均不自动删除；本工具只清理本次执行的临时文件。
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

保留原有任务启用条件：`mode=production`、`readOnly=false`、`crons.enabled=true` 时，每天进程本地时间 06:00 执行。生产镜像默认时区为 `Asia/Hong_Kong`；文件名始终使用 UTC。设置 `s3Upload.enabled=false` 仅关闭上传，仍生成本地完整备份。

`dumpDatabase.enabled`、`tables`、`minTimeBetweenMs` 仍是旧 HTTP CSV 导出处理器的配置，不控制此定时任务，也不会限制完整备份的表范围。`appExportPath`、`s3Upload` 配置名保持兼容；无需新增数据库迁移。升级后不再更新原来的 `database.zip` 对象，消费该对象的外部程序需改为选择新的日期文件。

凭据可通过现有 Compose 的 override 显式传给容器：

```yaml
services:
  server:
    environment:
      dumpDatabase_s3Upload_accessKeyId: ${BACKUP_S3_ACCESS_KEY_ID}
      dumpDatabase_s3Upload_secretAccessKey: ${BACKUP_S3_SECRET_ACCESS_KEY}
```

部署环境文件中填写这两个值，勿提交到 Git。**先在 JSON 中定义完整 `s3Upload` 字段**：配置加载器仅覆盖已有字段，且 Compose `--env-file` 不会自动把任意变量传入容器。应用本身不自动加载 `.env`。

生产 Compose 已把 `EXPORT_PATH` 挂载到 `/usr/src/export`。按现有 CI 产物部署流程更新应用及配置，不在生产服务器自行构建；环境变量更改需重新创建容器，单纯 restart 不会更新容器环境。本文不要求修改 Mirror 备份配置。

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

## 与 Mirror 备份的区别

Mirror 的 `internal.dump` / `business.dump` / `manifest.json` 及 `mirror.backupDays` 保持原有行为；它们用于镜像初始化和增量同步，详见 [Mirror.md](Mirror.md)。本工具独立生成日期归档并上传到 S3，**不受 `mirror.backupDays` 影响**，也不会将 Mirror 目录里的历史文件自动上传或删除。
