#!/bin/sh
set -eu

repo_root="$(CDPATH= cd -- "$(dirname "$0")" && pwd)"
exec "$repo_root/scripts/deploy-production.sh" "${1:-overseas}"
