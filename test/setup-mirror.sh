#!/usr/bin/env bash
# Run with bash test/setup-mirror.sh. Never contacts a Docker daemon or a primary.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/docker"
cp docker/{setup-mirror.sh,compose.mirror.yml} "$work/docker/"
cd "$work"

# Keep the fake CLI ahead of any real Docker installation, including in child shells.
mkdir bin
export PATH="$PWD/bin:$PATH"
mock_docker() {
    case "$*" in
        'compose version --short') printf '%s\n' "${VERSION:-2.24.0}" ;;
        'volume ls '*) printf '%s\n' "${VOLUMES:-}" ;;
        'ps -aq '*) printf '%s\n' "${CONTAINERS:-}" ;;
        *)
            [[ -f $BSB_ENV_PATH && ! -v MIRROR_TOKEN && ! -v POSTGRES_PASSWORD ]] || return 1
            [[ $* == "compose --project-name bsb-mirror --project-directory . --env-file $BSB_ENV_PATH -f docker/compose.mirror.yml "* ]] || return 1
            case "$*" in
                *' config --quiet')
                    printf 'config\n' >> calls
                    [[ ! -v FAIL_CONFIG ]] ;;
                *' up -d --pull always --no-build')
                    [[ $BSB_ENV_PATH == ./.env ]] || return 1
                    printf 'up\n' >> calls
                    [[ ! -v FAIL_UP ]] ;;
                *) return 1 ;;
            esac ;;
    esac
}
{
    printf '#!/usr/bin/env bash\n'
    declare -f mock_docker
    printf 'mock_docker "$@"\n'
} > bin/docker
chmod +x bin/docker
[[ $(command -v docker) == "$PWD/bin/docker" ]]
export POSTGRES_PASSWORD=ignored MIRROR_TOKEN=ignored
token="$(openssl rand -hex 4)-1234-4321-9876-$(openssl rand -hex 6).$(openssl rand -hex 21)A"
url=https://mirror.example.com:8443
name='测试 # $HOME $(touch unexpected)'
input=$(printf '%s/\n%s\n%s' "$url" "$name" "$token")

run_setup() {
    : > calls
    bash docker/setup-mirror.sh > output 2>&1
}

expect_failure() {
    if run_setup; then
        printf 'Expected setup to stop at test line %s\n' "${BASH_LINENO[0]}" >&2
        exit 1
    fi
    [[ $(<output) != *"$token"* && ! -e .env && $(<calls) != *up* ]]
    ! compgen -G '.env.setup.*' >/dev/null
}

unset BSB_WATCHTOWER_REPLICAS WATCHTOWER_POLL_INTERVAL
BSB_WATCHTOWER_REPLICAS=2 expect_failure <<< "$input"
WATCHTOWER_POLL_INTERVAL=0 expect_failure <<< "$input"
VERSION=2.23.1 expect_failure <<< "$input"
VOLUMES=$'other\nbsb-mirror_database\nother' expect_failure <<< "$input"
VOLUMES=bsb-mirror_node-state expect_failure <<< "$input"
CONTAINERS=existing expect_failure <<< "$input"
for bad in http://example.com "$url/path" "$url?query" https://a.b:65536 https://user@example.com; do
    expect_failure <<< "${input/$url/$bad}"
done
expect_failure <<< "${input%?}B"
expect_failure <<< "$url"
FAIL_CONFIG=1 expect_failure <<< "$input"
[[ $(<calls) == config ]]

if FAIL_UP=1 run_setup <<< "$input"; then exit 1; fi
[[ $(<calls) == $'config\nup' && -f .env ]]
if [[ $OSTYPE == linux* ]]; then [[ $(stat -c '%a' .env) == 600 ]]; fi
saved=$(<.env)
[[ $saved == *"MIRROR_PUBLIC_URL=$url"* && $saved == *"MIRROR_NAME='$name'"* ]]
[[ $saved == *"MIRROR_TOKEN=$token"* && $saved =~ POSTGRES_PASSWORD=([0-9a-f]{64}) ]]
password=${BASH_REMATCH[1]}
[[ $(<output) != *"$token"* && $(<output) != *"$password"* ]]
VOLUMES=bsb-mirror_database run_setup </dev/null
[[ $(<calls) == $'config\nup' && $(<.env) == "$saved" && ! -e unexpected ]]
[[ $(<output) != *"$token"* && $(<output) != *"$password"* ]]

[[ $saved == *'BSB_WATCHTOWER_REPLICAS=1'* && $saved == *'WATCHTOWER_POLL_INTERVAL=3600'* ]]
mv .env default.env
BSB_WATCHTOWER_REPLICAS=0 WATCHTOWER_POLL_INTERVAL=7200 run_setup <<< "$input"
[[ $(<.env) == *'BSB_WATCHTOWER_REPLICAS=0'* && $(<.env) == *'WATCHTOWER_POLL_INTERVAL=7200'* ]]
run_setup </dev/null
[[ $(<.env) == *'BSB_WATCHTOWER_REPLICAS=0'* && $(<.env) == *'WATCHTOWER_POLL_INTERVAL=7200'* ]]

printf 'BSB_MODE=production\n' > .env
if run_setup <<< "$input"; then exit 1; fi
[[ $(<.env) == BSB_MODE=production && ! -s calls ]]
printf 'Mirror setup tests passed.\n'
