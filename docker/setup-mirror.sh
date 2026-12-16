#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
compose_file=docker/compose.mirror.yml
marker='# BSB mirror - docker/setup-mirror.sh'

fail() {
    printf '错误：%s\n' "$1" >&2
    exit 1
}

# Compose 优先使用进程环境。避免其他部署的地址、令牌或密码覆盖本节点的配置。
unset POSTGRES_PASSWORD BSB_MODE MIRROR_ENABLED MIRROR_BACKUP_ON_STARTUP MIRROR_DIRECTORY_ENABLED \
    MIRROR_PRIMARY_URL MIRROR_PUBLIC_URL MIRROR_NAME MIRROR_TOKEN \
    mirror_primaryURL mirror_publicURL mirror_name mirror_token

compose() {
    local file=$1
    shift
    BSB_ENV_PATH="$file" docker compose --project-name bsb-mirror --project-directory . \
        --env-file "$file" -f "$compose_file" "$@"
}

valid_origin() {
    local label='[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?'
    local host="($label(\.$label)+|\[[0-9a-fA-F:.]+\])"
    local pattern="^https://$host(:[0-9]{1,5})?$"
    [[ $1 =~ $pattern ]] || return 1
    if [[ $1 =~ :([0-9]+)$ ]]; then
        local port=${BASH_REMATCH[1]}
        (( 10#$port >= 1 && 10#$port <= 65535 ))
    fi
}

valid_name() {
    local LC_ALL=C
    [[ $1 =~ [^[:space:]] && $1 != *[[:cntrl:]]* && $1 != *\\* && ${#1} -le 100 ]]
}

valid_token() {
    local id='[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}'
    # 32 字节的无填充 Base64URL 编码，末字符的低两位必须为零。
    [[ $1 =~ ^$id\.[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$ ]]
}

create_env() {
    local volumes containers origin name token password
    local replicas=${BSB_WATCHTOWER_REPLICAS:-1} interval=${WATCHTOWER_POLL_INTERVAL:-3600}
    [[ $replicas == 0 || $replicas == 1 ]] || fail 'BSB_WATCHTOWER_REPLICAS 只能为 0 或 1。'
    [[ $interval =~ ^[1-9][0-9]*$ ]] || fail 'WATCHTOWER_POLL_INTERVAL 必须是正整数秒数。'
    command -v openssl >/dev/null || fail '首次配置需要 OpenSSL。'
    volumes=$(docker volume ls --format '{{.Name}}')
    containers=$(docker ps -aq --filter label=com.docker.compose.project=bsb-mirror)
    if [[ -n $containers || $volumes =~ (^|$'\n')bsb-mirror_(database|node-state|backups|cid-cache)($|$'\n') ]]; then
        fail '检测到已有 bsb-mirror 容器或卷。请恢复原配置并保留节点身份卷，勿重新生成数据库密码。'
    fi

    while true; do
        IFS= read -rp '本节点公网 HTTPS 地址（如 https://mirror.example.com）：' origin || fail '已取消配置。'
        origin=${origin%/}
        valid_origin "$origin" && break
        printf '请使用 https://域名或公网 IP，可带端口，不能包含路径、参数或片段。\n' >&2
    done
    while true; do
        IFS= read -rp '节点名称 [Mirror]：' name || fail '已取消配置。'
        name=${name:-Mirror}
        valid_name "$name" && break
        printf '名称不能为空或超过 100 字节，不能包含反斜杠和控制字符。\n' >&2
    done
    while true; do
        IFS= read -rsp '主站 /admin/nodes 签发的邀请 Token（输入不显示）：' token || fail '已取消配置。'
        printf '\n' >&2
        valid_token "$token" && break
        printf 'Token 格式无效，请粘贴完整的邀请 Token。\n' >&2
    done

    password=$(openssl rand -hex 32)
    [[ $password =~ ^[0-9a-f]{64}$ ]] || fail '生成数据库密码失败。'
    # 同目录临时文件校验通过后再发布，ln -T 不会覆盖并发创建的 .env。
    tmp=$(mktemp -d ./.env.setup.XXXXXXXX)
    trap 'rm -f -- "$tmp/.env"; rmdir -- "$tmp"' EXIT
    trap 'exit 1' HUP INT TERM
    {
        printf '%s\n' "$marker" 'BSB_ENV_PATH=./.env' 'BSB_MODE=mirror' 'MIRROR_ENABLED=true' \
            'MIRROR_BACKUP_ON_STARTUP=true' 'MIRROR_DIRECTORY_ENABLED=true'
        printf 'BSB_WATCHTOWER_REPLICAS=%s\nWATCHTOWER_POLL_INTERVAL=%s\n' "$replicas" "$interval"
        printf 'POSTGRES_PASSWORD=%s\n' "$password"
        printf 'MIRROR_PUBLIC_URL=%s\n' "$origin"
        printf "MIRROR_NAME='%s'\n" "${name//\'/\\\'}"
        printf 'MIRROR_TOKEN=%s\n' "$token"
    } > "$tmp/.env"
    chmod 600 "$tmp/.env"
    compose "$tmp/.env" config --quiet
    ln -T -- "$tmp/.env" .env || fail '无法创建 .env，已有文件未被覆盖。'
    printf '配置已保存到 %s/.env，请妥善备份此文件和节点身份卷。\n' "$PWD"
}

[[ -f $compose_file ]] || fail '请将脚本与 compose.mirror.yml 一起放在 docker/ 目录。'
[[ ! -L .env ]] || fail '拒绝使用符号链接 .env。'
reuse=false
if [[ -e .env ]]; then
    [[ -f .env ]] && IFS= read -r first_line < .env && [[ $first_line == "$marker" ]] ||
        fail '已有其他 .env，未修改。请在独立目录部署，或使用原来的启动方式。'
    reuse=true
fi

version=$(docker compose version --short) || fail '需要 Docker Engine 和 Docker Compose 2.24.0 或更高版本。'
[[ $version =~ ^v?([0-9]+)\.([0-9]+)\. ]] &&
    (( BASH_REMATCH[1] > 2 || (BASH_REMATCH[1] == 2 && BASH_REMATCH[2] >= 24) )) ||
    fail '请升级到 Docker Compose 2.24.0 或更高版本。'

printf '%s\n' 'Watchtower 默认通过 /var/run/docker.sock 管理 Docker 并自动更新镜像节点服务。' \
    '如需关闭，首次运行前设置 BSB_WATCHTOWER_REPLICAS=0，已有节点请在 .env 中设置。'
if [[ $reuse == true ]]; then
    printf '复用已有镜像配置 .env，保留数据库密码和邀请 Token。\n'
    chmod 600 .env
    compose ./.env config --quiet
else
    create_env
fi
compose ./.env up -d --pull always --no-build
printf '%s\n' '已执行启动命令。首次同步可能需要一段时间，/api/ready 返回 200 后即可使用。' \
    '查看日志：docker compose --project-directory . --env-file .env -f docker/compose.mirror.yml logs -f server'
