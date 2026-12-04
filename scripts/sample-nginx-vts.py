#!/usr/bin/env python3
"""Sample local Nginx VTS counters without reading access logs."""
import argparse
import json
import time
import urllib.request


CACHE_OUTCOMES = ("hit", "miss", "expired", "stale", "updating", "revalidated", "scarce")


def read_snapshot(url):
    started = time.monotonic()
    with urllib.request.urlopen(url, timeout=5) as response:
        data = json.load(response)
    return (started + time.monotonic()) / 2, data


def summarize(before, after, seconds):
    fields = ("requestCounter", "inBytes", "outBytes")
    differences = {key: after.get(key, 0) - before.get(key, 0) for key in fields}
    codes = ("2xx", "3xx", "4xx", "5xx", "bypass") + CACHE_OUTCOMES
    old_responses, new_responses = before.get("responses", {}), after.get("responses", {})
    responses = {key: new_responses.get(key, 0) - old_responses.get(key, 0) for key in codes}
    if seconds <= 0 or any(value < 0 for value in (*differences.values(), *responses.values())):
        return {"valid": False, "reason": "counter_reset"}
    lookups = sum(responses[key] for key in CACHE_OUTCOMES)
    return {
        "valid": True,
        "requests": differences["requestCounter"],
        "qps": round(differences["requestCounter"] / seconds, 3),
        "rxBytesPerSecond": round(differences["inBytes"] / seconds, 1),
        "txBytesPerSecond": round(differences["outBytes"] / seconds, 1),
        "responses": {key: responses[key] for key in ("2xx", "3xx", "4xx", "5xx")},
        "cache": {
            "lookups": lookups,
            "outcomes": {key: responses[key] for key in CACHE_OUTCOMES},
            "bypass": responses["bypass"],
            "hitRatio": round(responses["hit"] / lookups, 4) if lookups else None,
        },
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", default="http://127.0.0.1:9913/vts/format/json")
    parser.add_argument("--seconds", type=float, default=5)
    args = parser.parse_args()
    if not 1 <= args.seconds <= 300:
        parser.error("--seconds must be between 1 and 300")
    started, before = read_snapshot(args.url)
    time.sleep(args.seconds)
    ended, after = read_snapshot(args.url)
    duration = ended - started
    groups = {}
    for label, group, key in (
        ("api", "bsb_api_total", "api"),
        ("business", "bsb_api_kind", "business"),
        ("monitoring", "bsb_api_kind", "monitoring"),
        ("preflight", "bsb_api_kind", "preflight"),
    ):
        old = before.get("filterZones", {}).get(group, {}).get(key, {})
        new = after.get("filterZones", {}).get(group, {}).get(key, {})
        if before.get("loadMsec") != after.get("loadMsec"):
            groups[label] = {"valid": False, "reason": "nginx_reloaded_or_restarted"}
        else:
            groups[label] = summarize(old, new, duration)
    print(json.dumps({"windowSeconds": round(duration, 3), "groups": groups}, ensure_ascii=False))


if __name__ == "__main__":
    main()
