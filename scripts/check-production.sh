#!/bin/sh
set -eu

container="${CONTAINER_NAME:-bsb-server}"
status_url="${STATUS_URL:-http://127.0.0.1:9876/api/status}"
ready_url="${READY_URL:-http://127.0.0.1:9876/api/ready}"
log_window="${LOG_WINDOW:-1h}"
require_detailed_status="${REQUIRE_DETAILED_STATUS:-true}"

work_dir="$(mktemp -d)"
trap 'rm -rf "$work_dir"' EXIT

docker inspect "$container" > "$work_dir/inspect.json"
ready_code="$(curl -sS -o /dev/null -w '%{http_code}' "$ready_url" || true)"
if ! curl -fsS "$status_url" > "$work_dir/status.json"; then
    printf '{}\n' > "$work_dir/status.json"
fi
docker logs --since "$log_window" "$container" > "$work_dir/logs.txt" 2>&1 || true

python3 - "$work_dir" "$ready_code" "$log_window" "$require_detailed_status" <<'PY'
import collections
import datetime
import json
import pathlib
import re
import sys

work_dir = pathlib.Path(sys.argv[1])
ready_code = int(sys.argv[2] or 0)
log_window = sys.argv[3]
require_detailed_status = sys.argv[4].lower() == "true"

inspect = json.loads((work_dir / "inspect.json").read_text(encoding="utf-8"))[0]
try:
    status = json.loads((work_dir / "status.json").read_text(encoding="utf-8"))
except json.JSONDecodeError:
    status = {}

raw_logs = (work_dir / "logs.txt").read_text(encoding="utf-8", errors="replace")
logs = re.sub(r"\x1b\[[0-?]*[ -/]*[@-~]", "", raw_logs)

def sanitize(message: str) -> str:
    message = re.sub(
        r'(?i)(["\']?(?:userID|adminUserID|issuerUserID|targetUserID|hashedIP)["\']?\s*[:=]\s*["\']?)[^"\',\s}]+',
        r'\1<redacted>',
        message,
    )
    message = re.sub(r"[a-fA-F0-9]{32,}", "<hash>", message)
    message = re.sub(r"BV[0-9A-Za-z]{10}", "<video>", message)
    message = re.sub(r"(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)", "<ip>", message)
    message = re.sub(r"\b\d{10,}\b", "<number>", message)
    return message[:500]

events = collections.Counter()
level_counts = collections.Counter()
for line in logs.splitlines():
    json_start = line.find("{")
    if json_start >= 0:
        try:
            event = json.loads(line[json_start:])
        except json.JSONDecodeError:
            event = None
        if isinstance(event, dict) and event.get("level"):
            level = str(event["level"])
            level_counts[level] += 1
            if level in {"ERROR", "WARN"}:
                events[sanitize(str(event.get("message", "")))] += 1
            continue

    match = re.search(r"\b(ERROR|WARN|INFO|DEBUG)\s+\S+:\s*(.*)", line)
    if match:
        level_counts[match.group(1)] += 1
        if match.group(1) in {"ERROR", "WARN"}:
            events[sanitize(match.group(2).strip())] += 1

state = inspect.get("State", {})
db_version = status.get("db", -1)
redis_time = status.get("redisProcessTime", -1)
healthy = (
    bool(state.get("Running"))
    and ready_code == 200
    and (not require_detailed_status or (db_version != -1 and redis_time != -1))
)

summary = {
    "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    "healthy": healthy,
    "container": {
        "name": inspect.get("Name", "").lstrip("/"),
        "image": inspect.get("Config", {}).get("Image"),
        "running": state.get("Running", False),
        "health": state.get("Health", {}).get("Status", "not-configured"),
        "restartCount": inspect.get("RestartCount", 0),
        "startedAt": state.get("StartedAt"),
    },
    "readyHttp": ready_code,
    "status": {
        "commit": status.get("commit"),
        "uptime": status.get("uptime"),
        "db": db_version,
        "processTime": status.get("processTime"),
        "redisProcessTime": redis_time,
        "connections": status.get("connections"),
        "postgresStats": status.get("postgresStats"),
        "postgresPrivateStats": status.get("postgresPrivateStats"),
        "redisStats": status.get("redisStats"),
    },
    "logs": {
        "window": log_window,
        "bytes": len(raw_logs.encode("utf-8")),
        "lines": len(raw_logs.splitlines()),
        "levels": dict(level_counts),
        "topProblems": [{"count": count, "message": message} for message, count in events.most_common(10)],
    },
}

print(json.dumps(summary, ensure_ascii=False, separators=(",", ":")))
raise SystemExit(0 if healthy else 1)
PY
