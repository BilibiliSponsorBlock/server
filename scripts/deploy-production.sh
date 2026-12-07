#!/bin/sh
set -eu

profile="${1:-}"
case "$profile" in
    overseas)
        compose_file="docker/compose.prod.yml"
        container="bsb-server"
        ready_url="http://127.0.0.1:9876/api/ready"
        status_url="http://127.0.0.1:9876/api/status"
        config_path="${BSB_CONFIG_PATH:-config.json}"
        require_detailed_status="true"
        ;;
    *)
        echo "Usage: $0 overseas" >&2
        exit 2
        ;;
esac

repo_root="$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)"
cd "$repo_root"

branch="${DEPLOY_BRANCH:-master}"
if [ "$branch" != master ]; then
    echo "Production deployments must use master." >&2
    exit 1
fi
: "${BSB_IMAGE:?Set BSB_IMAGE to the verified CI image reference including @sha256 digest}"
case "$BSB_IMAGE" in
    ghcr.io/*@sha256:*) ;;
    *) echo "BSB_IMAGE must be a GHCR CI artifact pinned by digest." >&2; exit 1 ;;
esac
release_dir="$repo_root/.deploy"
release_file="$release_dir/$profile.env"
candidate_file="$release_dir/$profile.next.env"

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    echo "Tracked files are modified; commit or restore them before deploying." >&2
    exit 1
fi

if [ "${BSB_DEPLOY_AFTER_PULL:-0}" != "1" ]; then
    git fetch origin "$branch"
    git switch "$branch"
    git merge --ff-only "origin/$branch"
    BSB_DEPLOY_AFTER_PULL=1 exec "$repo_root/scripts/deploy-production.sh" "$profile"
fi

if [ ! -f "$config_path" ]; then
    echo "Missing config file: $config_path" >&2
    exit 1
fi

commit="$(git rev-parse HEAD)"
image="$BSB_IMAGE"
unset BSB_IMAGE
repo="${BSB_GITHUB_REPO:-$(git remote get-url origin | sed -E 's#^(https://github.com/|git@github.com:)##; s#\.git$##')}"
for workflow in checks.yml build-and-publish.yml; do
    runs="$(gh api "repos/$repo/actions/workflows/$workflow/runs?head_sha=$commit&branch=master&per_page=20")"
    printf '%s' "$runs" | python3 -c '
import json,sys
runs=json.load(sys.stdin)["workflow_runs"]
matching=[r for r in runs if r["head_sha"]==sys.argv[1] and r["head_branch"]=="master"]
if not matching or matching[0]["status"]!="completed" or matching[0]["conclusion"]!="success":
    raise SystemExit("The latest matching master workflow has not succeeded: "+sys.argv[2])
print(matching[0]["html_url"])
' "$commit" "$workflow"
done
previous_image="$(docker inspect "$container" --format '{{.Config.Image}}' 2>/dev/null || true)"
previous_commit=""
if [ -n "$previous_image" ]; then
    previous_commit="$(docker image inspect "$previous_image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' 2>/dev/null || true)"
fi

mkdir -p "$release_dir"
umask 077
trap 'if [ -f "$candidate_file" ]; then unlink "$candidate_file"; fi' EXIT
{
    printf 'BSB_IMAGE=%s\n' "$image"
    printf 'BSB_GIT_COMMIT=%s\n' "$commit"
} > "$candidate_file"

echo "Pulling CI artifact $image for $commit"
docker pull "$image"

image_commit="$(docker image inspect "$image" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}')"
if [ "$image_commit" != "$commit" ]; then
    echo "CI image commit $image_commit does not match master $commit" >&2
    exit 1
fi

if [ -f "$release_file" ]; then cp "$release_file" "$release_file.previous"; fi
cp "$config_path" "$release_dir/$profile.config.previous.json"
mv "$candidate_file" "$release_file"
rollback() {
    if [ -n "$previous_image" ] && [ -n "$previous_commit" ]; then
        {
            printf 'BSB_IMAGE=%s\n' "$previous_image"
            printf 'BSB_GIT_COMMIT=%s\n' "$previous_commit"
        } > "$release_file"
        echo "Rolling back to $previous_image" >&2
        docker compose --project-directory "$repo_root" --env-file "$release_file" -f "$compose_file" up -d --no-build --force-recreate server
    fi
    exit 1
}

echo "Deploying $image"
if ! docker compose --project-directory "$repo_root" --env-file "$release_file" -f "$compose_file" up -d --no-build --force-recreate server; then
    echo "Docker Compose failed to recreate the service." >&2
    rollback
fi

ready=0
for _ in $(seq 1 60); do
    health="$(docker inspect "$container" --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' 2>/dev/null || true)"
    if [ "$health" = "healthy" ] && curl -fsS "$ready_url" > /dev/null; then
        ready=1
        break
    fi
    sleep 2
done

if [ "$ready" -ne 1 ]; then
    echo "Deployment failed readiness checks." >&2
    docker logs --tail 100 "$container" >&2 || true
    rollback
fi

if ! CONTAINER_NAME="$container" READY_URL="$ready_url" STATUS_URL="$status_url" LOG_WINDOW=10m \
    REQUIRE_DETAILED_STATUS="$require_detailed_status" sh scripts/check-production.sh; then
    echo "Deployment failed the production check." >&2
    rollback
fi
echo "Deployed $image"
