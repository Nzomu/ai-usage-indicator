#!/usr/bin/env python3
"""Claude Code statusLine hook: records official rate_limits and prints a concise bar."""

import json
import os
import sys
import tempfile
import time

OFFICIAL_PATH = os.path.expanduser("~/.cache/ai-usage-indicator/claude_official_quota.json")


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

    model_info = data.get("model") if isinstance(data.get("model"), dict) else {}
    model_name = model_info.get("display_name") or model_info.get("id") or "Claude"
    ctx_info = data.get("context_window") if isinstance(data.get("context_window"), dict) else {}
    ctx_pct = ctx_info.get("used_percentage")

    rate_limits = data.get("rate_limits") if isinstance(data.get("rate_limits"), dict) else {}
    five_hour = rate_limits.get("five_hour") if isinstance(rate_limits.get("five_hour"), dict) else None
    seven_day = rate_limits.get("seven_day") if isinstance(rate_limits.get("seven_day"), dict) else None

    if five_hour is not None or seven_day is not None:
        payload = {
            "updated_at": int(time.time()),
            "model": model_name,
            "five_hour": five_hour,
            "seven_day": seven_day,
        }
        try:
            atomic_write_json(OFFICIAL_PATH, payload)
        except OSError:
            pass

    parts = [str(model_name)]
    if isinstance(ctx_pct, (int, float)):
        parts.append(f"Ctx {ctx_pct:.0f}%")
    if five_hour and isinstance(five_hour.get("used_percentage"), (int, float)):
        parts.append(f"5h {five_hour['used_percentage']:.0f}%")
    if seven_day and isinstance(seven_day.get("used_percentage"), (int, float)):
        parts.append(f"7d {seven_day['used_percentage']:.0f}%")

    print(" | ".join(parts))


if __name__ == "__main__":
    main()
