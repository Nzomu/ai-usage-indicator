#!/usr/bin/env python3
"""Antigravity CLI statusLine hook: records official quota buckets and prints a concise bar."""

from datetime import datetime
import json
import os
import sys
import tempfile
import time

OFFICIAL_PATH = os.path.expanduser("~/.cache/ai-usage-indicator/agy_official_quota.json")


def atomic_write_json(path, payload):
    parent = os.path.dirname(path)
    os.makedirs(parent, exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".tmp_", suffix=".json", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, separators=(",", ":"))
        os.replace(tmp_path, path)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass


def parse_reset_epoch(entry, now_epoch):
    reset_in = entry.get("reset_in_seconds")
    if isinstance(reset_in, (int, float)):
        return int(now_epoch + max(0.0, float(reset_in)))
    reset_time = entry.get("reset_time")
    if isinstance(reset_time, (int, float)):
        return int(reset_time)
    if isinstance(reset_time, str) and reset_time:
        norm = reset_time[:-1] + "+00:00" if reset_time.endswith("Z") else reset_time
        try:
            dt = datetime.fromisoformat(norm)
            if dt.tzinfo is None:
                dt = dt.astimezone()
            return int(dt.timestamp())
        except ValueError:
            pass
    return None


def main():
    raw = sys.stdin.read()
    if not raw or not raw.strip():
        return
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return
    if not isinstance(data, dict):
        return

    now_epoch = time.time()
    model_info = data.get("model") if isinstance(data.get("model"), dict) else {}
    model_name = model_info.get("display_name") or model_info.get("id") or "Antigravity"
    ctx_info = data.get("context_window") if isinstance(data.get("context_window"), dict) else {}
    ctx_pct = ctx_info.get("used_percentage")

    quota = data.get("quota") if isinstance(data.get("quota"), dict) else {}
    best = {"5h": None, "7d": None}
    raw_buckets = {}

    for bucket_id, entry in quota.items():
        if not isinstance(entry, dict) or entry.get("disabled"):
            continue
        rf = entry.get("remaining_fraction")
        if not isinstance(rf, (int, float)):
            continue
        used_pct = round((1.0 - max(0.0, min(1.0, float(rf)))) * 100.0, 1)
        resets_at = parse_reset_epoch(entry, now_epoch)
        item = {
            "bucket": bucket_id,
            "used_percentage": used_pct,
            "resets_at": resets_at,
        }
        raw_buckets[bucket_id] = item

        bid = bucket_id.lower()
        if "week" in bid or "7d" in bid:
            win = "7d"
        elif "5h" in bid or "hour" in bid:
            win = "5h"
        elif resets_at is not None and (resets_at - now_epoch) > 6 * 3600:
            win = "7d"
        else:
            win = "5h"

        if best[win] is None or used_pct > best[win]["used_percentage"]:
            best[win] = item

    if best["5h"] is not None or best["7d"] is not None:
        payload = {
            "updated_at": int(now_epoch),
            "model": model_name,
            "5h": best["5h"],
            "7d": best["7d"],
            "raw_buckets": raw_buckets,
        }
        try:
            atomic_write_json(OFFICIAL_PATH, payload)
        except OSError:
            pass

    parts = [str(model_name)]
    if isinstance(ctx_pct, (int, float)):
        parts.append(f"Ctx {ctx_pct:.0f}%")
    if best["5h"] is not None:
        parts.append(f"5h {best['5h']['used_percentage']:.0f}%")
    if best["7d"] is not None:
        parts.append(f"7d {best['7d']['used_percentage']:.0f}%")

    print(" | ".join(parts))


if __name__ == "__main__":
    main()
