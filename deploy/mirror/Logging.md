# 镜像访问日志

日志使用 JSON Lines，记录客户端 IP、截断到 256 字符的 User-Agent、Origin 和 Referer 的域名、Fetch Metadata、接口分类、状态码、耗时、缓存和限流结果。请求 ID 由 Nginx 生成。

不记录查询参数、视频标识、完整请求 URL、Cookie、Authorization 或请求体。来源域名最长 128 字符。请求头由客户端提供，可以伪造或缺失，只用于初步归类，不能作为身份认证依据。日志中的 IP 仅供内部排查，不应公开原始日志。

`req_limit=REJECTED` 表示请求速率超限，`conn_limit=REJECTED` 表示连接数超限。结合来源、接口、User-Agent 和时间分布判断批量请求、重试或共享出口。不要把所有 4xx 都视作限流。

## 安装

以下路径适用于 Debian 系 Nginx 安装。其他发行版需调整用户、用户组和二进制路径。

1. 将 `observability.conf.example` 安装为 `/etc/nginx/bsb-mirror-observability.conf`，在 `http {}` 中包含一次。
2. 创建 `/var/log/nginx/bsb-mirror`，权限为 `0750 www-data:adm`。站点使用 `nginx.conf.example` 中的 `access_log` 指令，替换旧日志指令，避免双写。
3. 将 `logrotate.conf.example` 安装为 `/etc/bsb-mirror-logrotate.conf`。不要同时放入 `/etc/logrotate.d`，新日志子目录也不匹配默认 `/var/log/nginx/*.log`。
4. 将本目录中的 service、timer 安装到 `/etc/systemd/system/`，运行 `systemctl daemon-reload` 和 `systemctl enable --now bsb-mirror-logrotate.timer`。
5. 运行 `logrotate --debug --state /var/lib/logrotate/bsb-mirror.status /etc/bsb-mirror-logrotate.conf` 和 `nginx -t`。通过后平滑重载 Nginx，检查新日志能解析为 JSON。

## 保留量

每五分钟检查一次，日志超过 64 MiB 或到达每日轮转时间时轮转，保留八份归档。最新一份延后一轮压缩，给 Nginx 异步 reopen 留出时间，其余归档压缩保存。轮转不使用 copytruncate。写入采用 32 KiB 缓冲，最多约五秒后刷新。

八份归档对应约 512 MiB 的轮转阈值总量，压缩后通常更小。这不是硬磁盘配额：活动文件、检查间隔内新增的数据、压缩过程和轮转失败都可能增加占用。应监控 timer/service 失败和目录大小。高流量下八份归档不保证覆盖八天。

切换前的旧日志不在新额度内，按原有规则保留和淘汰。不要为切换格式直接删除历史日志。
