#!/usr/bin/env python3
"""Incremental local & official hybrid usage collector for Claude, Antigravity, and Codex."""

from datetime import datetime
import glob
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import time

CACHE_DIR = os.path.expanduser("~/.cache/ai-usage-indicator")
CACHE_PATH = os.path.join(CACHE_DIR, "file_cache_v4.json")
SNAPSHOT_PATH = os.path.join(CACHE_DIR, "last_snapshot.json")
CLAUDE_OFFICIAL_PATH = os.path.join(CACHE_DIR, "claude_official_quota.json")
CLAUDE_PLAN_HISTORY_PATH = os.path.expanduser("~/.config/Claude/plan-usage-history.json")
AGY_OFFICIAL_PATH = os.path.join(CACHE_DIR, "agy_official_quota.json")

WINDOW_LOOKBACK_SEC = 8 * 86400
BLOCK_DURATION_SEC = 5 * 3600
WEEK_DURATION_SEC = 7 * 86400

AGY_ACTIVE_REFRESH_SEC = 120
AGY_IDLE_REFRESH_SEC = 900
AGY_RETRY_BACKOFF_SEC = 120

DEFAULT_CONFIG = {
    "show_antigravity": True,
    "claude_5h": 0,
    "claude_7d": 0,
    "agy_5h": 0,
    "agy_7d": 0,
    "codex_5h": 0,
    "codex_7d": 0,
    "claude_cap_5h_usd": 175.0,
    "claude_cap_7d_usd": 3500.0,
    "agy_cap_5h_usd": 20.0,
    "agy_cap_7d_usd": 85.0,
}


def load_extension_config():
    """Load anchors, caps, and visibility from GSettings, falling back to generic defaults."""
    cfg = dict(DEFAULT_CONFIG)
    try:
        from gi.repository import Gio

        script_dir = os.path.dirname(os.path.abspath(__file__))
        candidate_dirs = [
            os.path.join(script_dir, "schemas"),
            os.path.expanduser(
                "~/.local/share/gnome-shell/extensions/ai-usage-indicator@local/schemas"
            ),
        ]
        schema = None
        for sdir in candidate_dirs:
            if os.path.exists(os.path.join(sdir, "gschemas.compiled")):
                src = Gio.SettingsSchemaSource.new_from_directory(
                    sdir, Gio.SettingsSchemaSource.get_default(), False
                )
                schema = src.lookup("org.gnome.shell.extensions.ai-usage-indicator", False)
                if schema is not None:
                    break
        if schema is not None:
            settings = Gio.Settings.new_full(schema, None, None)
            if schema.has_key("show-antigravity"):
                cfg["show_antigravity"] = bool(settings.get_boolean("show-antigravity"))
            int64_keys = [
                ("claude-5h-reset-epoch", "claude_5h"),
                ("claude-7d-reset-anchor", "claude_7d"),
                ("agy-5h-reset-epoch", "agy_5h"),
                ("agy-7d-reset-anchor", "agy_7d"),
                ("codex-5h-reset-epoch", "codex_5h"),
                ("codex-7d-reset-anchor", "codex_7d"),
            ]
            for gkey, dkey in int64_keys:
                if schema.has_key(gkey):
                    cfg[dkey] = int(settings.get_int64(gkey))
            double_keys = [
                ("claude-cap-5h-usd", "claude_cap_5h_usd"),
                ("claude-cap-7d-usd", "claude_cap_7d_usd"),
                ("agy-cap-5h-usd", "agy_cap_5h_usd"),
                ("agy-cap-7d-usd", "agy_cap_7d_usd"),
            ]
            for gkey, dkey in double_keys:
                if schema.has_key(gkey):
                    cfg[dkey] = float(settings.get_double(gkey))
    except Exception:
        pass
    return cfg


def find_agy_binary():
    """Locate the official Antigravity CLI (`agy`) binary if installed."""
    found = shutil.which("agy")
    if found:
        return found
    for candidate in ("~/.gemini/bin/agy", "~/.local/bin/agy"):
        expanded = os.path.expanduser(candidate)
        if os.path.isfile(expanded) and os.access(expanded, os.X_OK):
            return expanded
    return None


def parse_iso_timestamp(ts_str):
    """Parse an ISO-8601 timestamp string into UTC epoch seconds."""
    if not isinstance(ts_str, str) or not ts_str:
        return None
    normalized = ts_str[:-1] + "+00:00" if ts_str.endswith("Z") else ts_str
    try:
        dt = datetime.fromisoformat(normalized)
        if dt.tzinfo is None:
            dt = dt.astimezone()
        return dt.timestamp()
    except ValueError:
        return None


def claude_rates(model):
    """Return USD per 1M tokens: (in, cache_5m, cache_1h, cache_read, out)."""
    m = (model or "").lower()
    if "opus" in m:
        return (15.0, 18.75, 30.0, 1.50, 75.0)
    if "haiku" in m:
        return (1.0, 1.25, 2.0, 0.10, 5.0)
    return (3.0, 3.75, 6.0, 0.30, 15.0)


def agy_rates(model):
    """Return USD per 1M tokens: (in, cache_read, out)."""
    m = (model or "").lower()
    if "opus" in m:
        return (15.0, 1.50, 75.0)
    if "sonnet" in m or "gpt" in m or "o1" in m or "o3" in m:
        return (3.0, 0.30, 15.0)
    if "flash" in m:
        return (0.30, 0.03, 2.50)
    if "carbon" in m or "argon" in m:
        return (1.25, 0.125, 10.0)
    return (2.50, 0.25, 15.0)


def codex_rates(model):
    """Return USD per 1M tokens: (in, cache_read, out)."""
    m = (model or "").lower()
    if "mini" in m or "nano" in m:
        return (0.40, 0.10, 1.60)
    if "pro" in m:
        return (15.0, 3.75, 60.0)
    return (2.0, 0.50, 8.0)


def classify_agy_pool(model):
    """Classify an Antigravity model into 'gemini' or 'other' (Claude/GPT)."""
    m = (model or "").lower()
    if any(tok in m for tok in ("claude", "gpt", "o1", "o3")):
        return "other"
    return "gemini"


def parse_claude_file(path):
    """Parse a Claude Code JSONL file and return deduplicated usage records."""
    by_key = {}
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for idx, line in enumerate(f):
                line = line.strip()
                if not line:
                    continue
                try:
                    d = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(d, dict):
                    continue
                msg = d.get("message")
                if not isinstance(msg, dict) or "usage" not in msg:
                    continue
                ts_epoch = parse_iso_timestamp(d.get("timestamp"))
                if ts_epoch is None:
                    continue
                u = msg.get("usage")
                if not isinstance(u, dict):
                    continue

                inp = int(u.get("input_tokens") or 0)
                cc = int(u.get("cache_creation_input_tokens") or 0)
                cr = int(u.get("cache_read_input_tokens") or 0)
                out = int(u.get("output_tokens") or 0)
                cc_obj = u.get("cache_creation")
                cc_dict = cc_obj if isinstance(cc_obj, dict) else {}
                cc1h = int(cc_dict.get("ephemeral_1h_input_tokens") or 0)
                cc5m = int(cc_dict.get("ephemeral_5m_input_tokens") or 0)

                if inp == 0 and cc == 0 and cr == 0 and out == 0:
                    iterations = u.get("iterations")
                    if isinstance(iterations, list) and iterations:
                        cc1h = 0
                        cc5m = 0
                        for it in iterations:
                            if not isinstance(it, dict):
                                continue
                            inp += int(it.get("input_tokens") or 0)
                            cc += int(it.get("cache_creation_input_tokens") or 0)
                            cr += int(it.get("cache_read_input_tokens") or 0)
                            out += int(it.get("output_tokens") or 0)
                            it_cc = it.get("cache_creation")
                            if isinstance(it_cc, dict):
                                cc1h += int(it_cc.get("ephemeral_1h_input_tokens") or 0)
                                cc5m += int(it_cc.get("ephemeral_5m_input_tokens") or 0)

                if cc5m + cc1h == 0 and cc > 0:
                    cc5m = cc

                r_in, r_c5, r_c1, r_cr, r_out = claude_rates(msg.get("model"))
                cost_usd = (
                    inp * r_in + cc5m * r_c5 + cc1h * r_c1 + cr * r_cr + out * r_out
                ) / 1_000_000.0

                key = msg.get("id") or d.get("requestId") or f"line_{idx}"
                by_key[key] = [ts_epoch, inp, cc, cr, out, round(cost_usd, 6), "claude"]
    except OSError:
        return []
    return list(by_key.values())


def parse_antigravity_file(path):
    """Parse an Antigravity transcript.jsonl file and return deduplicated records."""
    by_key = {}
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for idx, line in enumerate(f):
                line = line.strip()
                if not line:
                    continue
                try:
                    d = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(d, dict):
                    continue
                if "input_tokens" not in d and "output_tokens" not in d:
                    continue
                ts_epoch = parse_iso_timestamp(d.get("created_at"))
                if ts_epoch is None:
                    continue

                inp = int(d.get("input_tokens") or 0)
                cc = 0
                cr = int(d.get("cache_read_tokens") or 0)
                out = int(d.get("output_tokens") or 0)

                model = d.get("model")
                r_in, r_cr, r_out = agy_rates(model)
                cost_usd = (inp * r_in + cr * r_cr + out * r_out) / 1_000_000.0
                pool = classify_agy_pool(model)

                step_idx = d.get("step_index")
                key = ("step", step_idx) if step_idx is not None else ("line", idx)
                by_key[key] = [ts_epoch, inp, cc, cr, out, round(cost_usd, 6), pool]
    except OSError:
        return []
    return list(by_key.values())


def parse_codex_file(path):
    """Parse an OpenAI Codex session JSONL file and return deduplicated records."""
    records = []
    current_model = "codex"
    prev_total = None
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    d = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(d, dict):
                    continue

                dtype = d.get("type")
                payload = d.get("payload")
                if not isinstance(payload, dict):
                    continue

                if dtype == "turn_context":
                    if payload.get("model"):
                        current_model = str(payload["model"])
                    continue

                if dtype != "event_msg" or payload.get("type") != "token_count":
                    continue

                ts_epoch = parse_iso_timestamp(d.get("timestamp"))
                if ts_epoch is None:
                    continue

                info = payload.get("info") if isinstance(payload.get("info"), dict) else {}
                tot_info = info.get("total_token_usage")
                if isinstance(tot_info, dict) and tot_info.get("total_tokens") is not None:
                    cur_total = int(tot_info["total_tokens"])
                    if prev_total is not None and cur_total == prev_total:
                        continue
                    prev_total = cur_total

                last = info.get("last_token_usage")
                if not isinstance(last, dict):
                    continue

                raw_in = int(last.get("input_tokens") or 0)
                cr = int(last.get("cached_input_tokens") or 0)
                cc = int(last.get("cache_write_input_tokens") or 0)
                out = int(last.get("output_tokens") or 0)
                tot_last = int(last.get("total_tokens") or 0)

                if raw_in == 0 and cr == 0 and cc == 0 and out == 0:
                    if tot_last <= 0:
                        continue
                    uncached_in = tot_last
                else:
                    uncached_in = max(0, raw_in - cr)

                r_in, r_cr, r_out = codex_rates(current_model)
                cost_usd = ((uncached_in + cc) * r_in + cr * r_cr + out * r_out) / 1_000_000.0

                rl = payload.get("rate_limits") if isinstance(payload.get("rate_limits"), dict) else None
                records.append([ts_epoch, uncached_in, cc, cr, out, round(cost_usd, 6), rl])
    except OSError:
        return []
    return records


def load_json_file(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError):
        return None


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
        raise


def load_cache():
    data = load_json_file(CACHE_PATH)
    if isinstance(data, dict) and isinstance(data.get("files"), dict):
        return data["files"]
    return {}


def collect_records(patterns, parser_fn, prev_cache, next_cache, cutoff_mtime, recursive=False):
    all_records = []
    dirty = False
    seen_paths = set()
    max_mtime = 0.0

    for pattern in patterns:
        for path in glob.glob(os.path.expanduser(pattern), recursive=recursive):
            if path in seen_paths:
                continue
            seen_paths.add(path)
            try:
                st = os.stat(path)
            except OSError:
                continue
            if st.st_mtime > max_mtime:
                max_mtime = st.st_mtime
            if st.st_mtime < cutoff_mtime:
                continue

            cached = prev_cache.get(path)
            if (
                isinstance(cached, dict)
                and cached.get("mtime_ns") == st.st_mtime_ns
                and cached.get("size") == st.st_size
                and isinstance(cached.get("records"), list)
            ):
                records = cached["records"]
            else:
                records = parser_fn(path)
                dirty = True

            next_cache[path] = {
                "mtime_ns": st.st_mtime_ns,
                "size": st.st_size,
                "records": records,
            }
            all_records.extend(records)

    return all_records, dirty, max_mtime


def make_empty_bucket():
    return {
        "turns": 0,
        "input": 0,
        "cache_create": 0,
        "cache_read": 0,
        "output": 0,
        "cost_usd": 0.0,
    }


def add_to_bucket(bucket, inp, cc, cr, out, cost):
    bucket["turns"] += 1
    bucket["input"] += inp
    bucket["cache_create"] += cc
    bucket["cache_read"] += cr
    bucket["output"] += out
    bucket["cost_usd"] += cost


def compute_7d_bounds(now_epoch, anchor_7d):
    """Compute [week_start, week_reset) from a repeating 7-day anchor timestamp."""
    if anchor_7d and anchor_7d > 0:
        k = math.floor((now_epoch - anchor_7d) / WEEK_DURATION_SEC) + 1
        week_reset = int(anchor_7d + k * WEEK_DURATION_SEC)
        week_start = week_reset - WEEK_DURATION_SEC
        return week_start, week_reset
    return int(now_epoch - WEEK_DURATION_SEC), None


def summarize_range(records, start_ts, end_ts):
    b = make_empty_bucket()
    for rec in records:
        ts, inp, cc, cr, out, cost = rec[:6]
        if start_ts <= ts < end_ts:
            add_to_bucket(b, inp, cc, cr, out, cost)
    if b["turns"] == 0:
        return None
    return {
        "start": int(start_ts),
        "end": int(end_ts),
        "turns": b["turns"],
        "cost_usd": round(b["cost_usd"], 4),
    }


def aggregate_windows(records, now_epoch, midnight_epoch, anchor_5h, anchor_7d):
    """Aggregate records into anchored 5h session window, today, and 7d weekly cycle."""
    cutoff_lookback = now_epoch - WINDOW_LOOKBACK_SEC
    recent = [rec for rec in records if rec[0] >= cutoff_lookback]
    recent.sort(key=lambda r: r[0])

    week_start, week_reset = compute_7d_bounds(now_epoch, anchor_7d)
    today_bucket = make_empty_bucket()
    week_bucket = make_empty_bucket()

    for rec in recent:
        ts, inp, cc, cr, out, cost = rec[:6]
        if ts >= week_start and (week_reset is None or ts < week_reset):
            add_to_bucket(week_bucket, inp, cc, cr, out, cost)
        if ts >= midnight_epoch:
            add_to_bucket(today_bucket, inp, cc, cr, out, cost)

    today_bucket["cost_usd"] = round(today_bucket["cost_usd"], 4)
    week_bucket["cost_usd"] = round(week_bucket["cost_usd"], 4)
    week_bucket["window_start"] = int(week_start)
    week_bucket["reset_at"] = week_reset

    if anchor_5h and anchor_5h > now_epoch:
        block_start = int(anchor_5h - BLOCK_DURATION_SEC)
        block_end = int(anchor_5h)
        five_h = make_empty_bucket()
        for rec in recent:
            ts, inp, cc, cr, out, cost = rec[:6]
            if block_start <= ts < block_end:
                add_to_bucket(five_h, inp, cc, cr, out, cost)
        five_h["cost_usd"] = round(five_h["cost_usd"], 4)
        five_h["block_start"] = block_start
        five_h["reset_at"] = block_end
        last_block = summarize_range(recent, block_start - BLOCK_DURATION_SEC, block_start)
    else:
        chain_from = anchor_5h if (anchor_5h and anchor_5h > cutoff_lookback) else cutoff_lookback
        blocks = []
        for rec in recent:
            ts, inp, cc, cr, out, cost = rec[:6]
            if ts < chain_from:
                continue
            if not blocks or ts >= blocks[-1]["start"] + BLOCK_DURATION_SEC:
                b = make_empty_bucket()
                b["start"] = ts
                b["end"] = ts + BLOCK_DURATION_SEC
                blocks.append(b)
            add_to_bucket(blocks[-1], inp, cc, cr, out, cost)

        def summarize_blk(blk):
            return {
                "start": int(blk["start"]),
                "end": int(blk["end"]),
                "turns": blk["turns"],
                "cost_usd": round(blk["cost_usd"], 4),
            }

        if blocks and blocks[-1]["end"] > now_epoch:
            active = blocks[-1]
            five_h = {
                "turns": active["turns"],
                "input": active["input"],
                "cache_create": active["cache_create"],
                "cache_read": active["cache_read"],
                "output": active["output"],
                "cost_usd": round(active["cost_usd"], 4),
                "block_start": int(active["start"]),
                "reset_at": int(active["end"]),
            }
            if len(blocks) >= 2:
                last_block = summarize_blk(blocks[-2])
            elif anchor_5h and anchor_5h > 0:
                last_block = summarize_range(recent, anchor_5h - BLOCK_DURATION_SEC, anchor_5h)
            else:
                last_block = None
        else:
            five_h = make_empty_bucket()
            five_h["block_start"] = None
            five_h["reset_at"] = None
            if blocks:
                last_block = summarize_blk(blocks[-1])
            elif anchor_5h and anchor_5h > 0:
                last_block = summarize_range(recent, anchor_5h - BLOCK_DURATION_SEC, anchor_5h)
            else:
                last_block = None

    return {
        "5h": five_h,
        "today": today_bucket,
        "7d": week_bucket,
        "last_block": last_block,
    }


def read_claude_plan_history(now_epoch, claude_records, cfg):
    """Read Claude Desktop's plan-usage-history.json (Chat + Code) and add post-sample Code delta."""
    data = load_json_file(CLAUDE_PLAN_HISTORY_PATH)
    if not isinstance(data, dict):
        return {}
    raw_samples = data.get("samples")
    if not isinstance(raw_samples, list) or not raw_samples:
        return {}

    samples = []
    for s in raw_samples:
        if (
            isinstance(s, dict)
            and isinstance(s.get("t"), (int, float))
            and isinstance(s.get("u"), dict)
        ):
            samples.append(s)
    if not samples:
        return {}

    samples.sort(key=lambda x: x["t"])
    last = samples[-1]
    sample_ts = float(last["t"]) / 1000.0
    u = last["u"]
    fh = u.get("fh")
    sd = u.get("sd")

    cap_5h = max(1.0, float(cfg.get("claude_cap_5h_usd") or 175.0))
    cap_7d = max(1.0, float(cfg.get("claude_cap_7d_usd") or 3500.0))
    anchor_5h = cfg.get("claude_5h") or 0
    anchor_7d = cfg.get("claude_7d") or 0

    post_sample_recs = [r for r in claude_records if r[0] > sample_ts]
    post_sample_recs.sort(key=lambda r: r[0])
    delta_cost_after_sample = sum(r[5] for r in post_sample_recs)

    result = {}

    if isinstance(fh, (int, float)) and (now_epoch - sample_ts) < BLOCK_DURATION_SEC:
        if fh == 0:
            if post_sample_recs:
                first_turn_ts = post_sample_recs[0][0]
                est_reset = int(first_turn_ts + BLOCK_DURATION_SEC)
                if est_reset > now_epoch:
                    live_fh = round(min(100.0, (delta_cost_after_sample / cap_5h) * 100.0), 1)
                    result["5h"] = {
                        "used_percentage": live_fh,
                        "resets_at": est_reset,
                        "updated_at": int(now_epoch),
                        "source": "plan_history",
                    }
            else:
                result["5h"] = {
                    "used_percentage": 0.0,
                    "resets_at": None,
                    "updated_at": int(sample_ts),
                    "source": "plan_history",
                }
        else:
            start_idx = len(samples) - 1
            while start_idx > 0:
                cur_fh = samples[start_idx]["u"].get("fh", 0) or 0
                prev_fh = samples[start_idx - 1]["u"].get("fh", 0) or 0
                gap_sec = (samples[start_idx]["t"] - samples[start_idx - 1]["t"]) / 1000.0
                if prev_fh == 0 or cur_fh < prev_fh or gap_sec >= BLOCK_DURATION_SEC:
                    break
                start_idx -= 1

            first_ts = float(samples[start_idx]["t"]) / 1000.0
            prev_ts = (
                float(samples[start_idx - 1]["t"]) / 1000.0
                if start_idx > 0
                else first_ts - 900.0
            )

            if anchor_5h > now_epoch and abs((anchor_5h - BLOCK_DURATION_SEC) - first_ts) <= 3600:
                est_reset = int(anchor_5h)
            else:
                code_starts = [
                    r[0]
                    for r in claude_records
                    if max(prev_ts, first_ts - 1800.0) < r[0] <= first_ts
                ]
                if code_starts:
                    est_reset = int(min(code_starts) + BLOCK_DURATION_SEC)
                elif (first_ts - prev_ts) <= 2700.0:
                    est_reset = int(((prev_ts + first_ts) / 2.0) + BLOCK_DURATION_SEC)
                else:
                    est_reset = int(first_ts + BLOCK_DURATION_SEC)

            if now_epoch < est_reset:
                live_fh = round(
                    min(100.0, float(fh) + (delta_cost_after_sample / cap_5h) * 100.0), 1
                )
                result["5h"] = {
                    "used_percentage": live_fh,
                    "resets_at": est_reset,
                    "updated_at": int(sample_ts),
                    "source": "plan_history",
                }

    week_start, week_reset = compute_7d_bounds(now_epoch, anchor_7d)
    if (
        isinstance(sd, (int, float))
        and sample_ts >= week_start
        and (week_reset is None or now_epoch < week_reset)
    ):
        live_sd = round(
            min(100.0, float(sd) + (delta_cost_after_sample / cap_7d) * 100.0), 1
        )
        result["7d"] = {
            "used_percentage": live_sd,
            "resets_at": week_reset,
            "updated_at": int(sample_ts),
            "source": "plan_history",
        }

    return result


def read_claude_official(now_epoch, claude_records, cfg):
    """Combine Claude Desktop plan-usage-history.json and CLI statusLine, preferring newer data."""
    merged = read_claude_plan_history(now_epoch, claude_records, cfg)

    cli_data = load_json_file(CLAUDE_OFFICIAL_PATH)
    if not isinstance(cli_data, dict):
        return merged
    updated_at = cli_data.get("updated_at")
    if not isinstance(updated_at, (int, float)):
        return merged

    cap_5h = max(1.0, float(cfg.get("claude_cap_5h_usd") or 175.0))
    cap_7d = max(1.0, float(cfg.get("claude_cap_7d_usd") or 3500.0))
    delta_after_cli = sum(r[5] for r in claude_records if r[0] > updated_at)

    specs = [
        ("five_hour", "5h", BLOCK_DURATION_SEC, cap_5h),
        ("seven_day", "7d", WEEK_DURATION_SEC, cap_7d),
    ]
    for src_key, dst_key, max_age, cap_usd in specs:
        entry = cli_data.get(src_key)
        if not isinstance(entry, dict):
            continue
        pct = entry.get("used_percentage")
        resets_at = entry.get("resets_at")
        if pct is None or not isinstance(resets_at, (int, float)):
            continue
        if resets_at > now_epoch and (now_epoch - updated_at) < max_age:
            existing = merged.get(dst_key)
            if existing is None or updated_at >= existing.get("updated_at", 0):
                live_pct = round(
                    min(100.0, float(pct) + (delta_after_cli / cap_usd) * 100.0), 1
                )
                merged[dst_key] = {
                    "used_percentage": live_pct,
                    "resets_at": int(resets_at),
                    "updated_at": int(updated_at),
                    "source": "statusline",
                }

    return merged


def fetch_agy_cli_usage(agy_bin, max_agy_mtime):
    """Invoke official `agy usage --json` and return normalized quota payload or None."""
    try:
        proc = subprocess.run(
            [agy_bin, "usage", "--json"],
            capture_output=True,
            text=True,
            timeout=12,
            check=False,
        )
        fetched_at = int(time.time())
        if proc.returncode != 0 or not proc.stdout:
            return None
        raw = json.loads(proc.stdout)
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError):
        return None

    if not isinstance(raw, dict) or raw.get("status") != "SUCCESS":
        return None
    groups = ((raw.get("command") or {}).get("data") or {}).get("groups")
    if not isinstance(groups, list) or not groups:
        return None

    pools = {"gemini": {}, "other": {}}
    for grp in groups:
        if not isinstance(grp, dict):
            continue
        gname = (grp.get("name") or "").lower()
        pool = "other" if ("claude" in gname or "gpt" in gname) else "gemini"
        buckets = grp.get("buckets")
        if not isinstance(buckets, list):
            continue
        for b in buckets:
            if not isinstance(b, dict) or b.get("disabled"):
                continue
            rf = b.get("remaining_fraction")
            if not isinstance(rf, (int, float)):
                continue
            rf_clamped = max(0.0, min(1.0, float(rf)))
            rem_pct = round(rf_clamped * 100.0, 2)
            used_pct = round((1.0 - rf_clamped) * 100.0, 2)
            win_tag = (b.get("window") or b.get("id") or "").lower()
            win = "7d" if ("week" in win_tag or "7d" in win_tag) else "5h"
            reset_ts = parse_iso_timestamp(b.get("reset_time"))
            pools[pool][win] = {
                "used_percentage": used_pct,
                "remaining_percentage": rem_pct,
                "resets_at": int(reset_ts) if reset_ts is not None else None,
                "updated_at": fetched_at,
                "bucket": b.get("id"),
                "source": "agy_cli",
            }

    if not pools["gemini"] and not pools["other"]:
        return None

    return {
        "updated_at": fetched_at,
        "last_attempt_at": fetched_at,
        "latest_log_mtime": float(max_agy_mtime),
        "source": "agy_cli",
        "5h": pools["gemini"].get("5h"),
        "7d": pools["gemini"].get("7d"),
        "other": pools["other"],
    }


def resolve_agy_official(
    now_epoch, agy_gemini_records, agy_agg, max_agy_mtime, cfg, force_refresh
):
    """Return official Antigravity quotas for (gemini_pool, other_pool) via agy CLI + delta."""
    cached = load_json_file(AGY_OFFICIAL_PATH)
    if not isinstance(cached, dict):
        cached = {}

    updated_at = cached.get("updated_at")
    last_attempt_at = cached.get("last_attempt_at") or updated_at or 0
    cached_mtime = float(cached.get("latest_log_mtime") or 0.0)
    cached_source = cached.get("source")

    need_fetch = False
    if cfg.get("show_antigravity", True):
        if force_refresh:
            need_fetch = True
        elif not isinstance(updated_at, (int, float)):
            need_fetch = True
        elif cached_source != "agy_cli" and (now_epoch - updated_at) >= AGY_ACTIVE_REFRESH_SEC:
            need_fetch = True
        else:
            # Re-fetch if a reset boundary just passed
            for k in ("5h", "7d"):
                ent = cached.get(k)
                rst = ent.get("resets_at") if isinstance(ent, dict) else None
                if isinstance(rst, (int, float)) and rst <= now_epoch and updated_at < rst:
                    need_fetch = True
                    break
            if not need_fetch:
                if max_agy_mtime > cached_mtime + 0.5 and (now_epoch - updated_at) >= AGY_ACTIVE_REFRESH_SEC:
                    need_fetch = True
                elif (now_epoch - updated_at) >= AGY_IDLE_REFRESH_SEC:
                    need_fetch = True

        if need_fetch and not force_refresh and (now_epoch - last_attempt_at) < AGY_RETRY_BACKOFF_SEC:
            if isinstance(updated_at, (int, float)):
                need_fetch = False

    if need_fetch:
        agy_bin = find_agy_binary()
        if agy_bin:
            fresh = fetch_agy_cli_usage(agy_bin, max_agy_mtime)
            if fresh is not None:
                cached = fresh
                updated_at = fresh["updated_at"]
                try:
                    atomic_write_json(AGY_OFFICIAL_PATH, cached)
                except OSError:
                    pass
            elif cached:
                cached["last_attempt_at"] = int(now_epoch)
                try:
                    atomic_write_json(AGY_OFFICIAL_PATH, cached)
                except OSError:
                    pass

    if not isinstance(updated_at, (int, float)):
        return {}, {}

    # Discard completely stale caches (> 7 days old)
    if (now_epoch - updated_at) >= WEEK_DURATION_SEC:
        return {}, {}

    delta_after_fetch = sum(r[5] for r in agy_gemini_records if r[0] > updated_at)

    gemini_off = {}
    for key, cfg_cap_key, max_age in (
        ("5h", "agy_cap_5h_usd", BLOCK_DURATION_SEC),
        ("7d", "agy_cap_7d_usd", WEEK_DURATION_SEC),
    ):
        entry = cached.get(key)
        if not isinstance(entry, dict):
            continue
        pct = entry.get("used_percentage")
        if pct is None or (now_epoch - updated_at) >= max_age:
            continue
        resets_at = entry.get("resets_at")
        if isinstance(resets_at, (int, float)) and resets_at <= now_epoch:
            continue

        base_used = float(pct)
        base_rem = float(
            entry["remaining_percentage"]
            if isinstance(entry.get("remaining_percentage"), (int, float))
            else (100.0 - base_used)
        )

        delta_pct = 0.0
        if delta_after_fetch > 0:
            win_cost = float((agy_agg.get(key) or {}).get("cost_usd") or 0.0)
            if base_used >= 10.0 and win_cost > 0.5:
                eff_cap = win_cost / (base_used / 100.0)
            else:
                eff_cap = max(0.5, float(cfg.get(cfg_cap_key) or 20.0))
            delta_pct = (delta_after_fetch / max(0.5, eff_cap)) * 100.0

        live_used = round(min(100.0, base_used + delta_pct), 1)
        live_rem = round(max(0.0, base_rem - delta_pct), 1)

        gemini_off[key] = {
            "used_percentage": live_used,
            "remaining_percentage": live_rem,
            "resets_at": int(resets_at) if isinstance(resets_at, (int, float)) else None,
            "updated_at": int(updated_at),
            "bucket": entry.get("bucket"),
            "source": entry.get("source") or "agy_cli",
        }

    other_off = {}
    raw_other = cached.get("other")
    if isinstance(raw_other, dict):
        for key in ("5h", "7d"):
            entry = raw_other.get(key)
            if not isinstance(entry, dict):
                continue
            pct = entry.get("used_percentage")
            if pct is None:
                continue
            resets_at = entry.get("resets_at")
            if isinstance(resets_at, (int, float)) and resets_at <= now_epoch:
                continue
            base_used = float(pct)
            base_rem = float(
                entry["remaining_percentage"]
                if isinstance(entry.get("remaining_percentage"), (int, float))
                else (100.0 - base_used)
            )
            other_off[key] = {
                "used_percentage": round(base_used, 1),
                "remaining_percentage": round(base_rem, 1),
                "resets_at": int(resets_at) if isinstance(resets_at, (int, float)) else None,
                "updated_at": int(updated_at),
                "bucket": entry.get("bucket"),
                "source": entry.get("source") or "agy_cli",
            }

    return gemini_off, other_off


def extract_codex_official(codex_records, now_epoch):
    """Extract latest non-expired server rate_limits embedded in Codex session JSONL."""
    latest_ts = -1.0
    latest_rl = None
    for rec in codex_records:
        if len(rec) >= 7 and isinstance(rec[6], dict) and rec[0] > latest_ts:
            latest_ts = rec[0]
            latest_rl = rec[6]
    if latest_rl is None:
        return {}

    result = {}
    specs = [("primary", "5h", BLOCK_DURATION_SEC), ("secondary", "7d", WEEK_DURATION_SEC)]
    for src_key, dst_key, max_age in specs:
        entry = latest_rl.get(src_key)
        if not isinstance(entry, dict):
            continue
        pct = entry.get("used_percent")
        resets_at = entry.get("resets_at")
        if pct is None or not isinstance(resets_at, (int, float)):
            continue
        if resets_at > now_epoch and (now_epoch - latest_ts) < max_age:
            result[dst_key] = {
                "used_percentage": float(pct),
                "resets_at": int(resets_at),
                "updated_at": int(latest_ts),
                "source": "codex_jsonl",
            }
    return result


def main():
    force_refresh = "--force" in sys.argv[1:]
    now_epoch = time.time()
    cutoff_mtime = now_epoch - WINDOW_LOOKBACK_SEC
    midnight_epoch = (
        datetime.now()
        .astimezone()
        .replace(hour=0, minute=0, second=0, microsecond=0)
        .timestamp()
    )

    cfg = load_extension_config()
    prev_cache = load_cache()
    next_cache = {}

    claude_patterns = [
        "~/.claude/projects/*/*.jsonl",
        "~/.claude/projects/*/*/subagents/*.jsonl",
    ]
    agy_patterns = [
        "~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl",
    ]
    codex_patterns = [
        "~/.codex/sessions/**/*.jsonl",
    ]

    claude_records, dirty_c, _ = collect_records(
        claude_patterns, parse_claude_file, prev_cache, next_cache, cutoff_mtime
    )
    agy_all_records, dirty_a, max_agy_mtime = collect_records(
        agy_patterns, parse_antigravity_file, prev_cache, next_cache, cutoff_mtime
    )
    codex_records, dirty_x, _ = collect_records(
        codex_patterns, parse_codex_file, prev_cache, next_cache, cutoff_mtime, recursive=True
    )

    if dirty_c or dirty_a or dirty_x or len(next_cache) != len(prev_cache):
        try:
            atomic_write_json(CACHE_PATH, {"files": next_cache})
        except OSError:
            pass

    agy_gemini_records = [r for r in agy_all_records if (len(r) < 7 or r[6] == "gemini")]
    agy_other_records = [r for r in agy_all_records if (len(r) >= 7 and r[6] == "other")]

    claude_agg = aggregate_windows(
        claude_records, now_epoch, midnight_epoch, cfg["claude_5h"], cfg["claude_7d"]
    )
    claude_agg["official"] = read_claude_official(now_epoch, claude_records, cfg)

    agy_agg = aggregate_windows(
        agy_gemini_records, now_epoch, midnight_epoch, cfg["agy_5h"], cfg["agy_7d"]
    )
    agy_other_agg = aggregate_windows(
        agy_other_records, now_epoch, midnight_epoch, 0, cfg["agy_7d"]
    )

    agy_gemini_off, agy_other_off = resolve_agy_official(
        now_epoch, agy_gemini_records, agy_agg, max_agy_mtime, cfg, force_refresh
    )
    agy_agg["official"] = agy_gemini_off
    agy_other_agg["official"] = agy_other_off

    codex_agg = aggregate_windows(
        codex_records, now_epoch, midnight_epoch, cfg["codex_5h"], cfg["codex_7d"]
    )
    codex_agg["official"] = extract_codex_official(codex_records, now_epoch)

    output = {
        "updated_at": int(now_epoch),
        "claude": claude_agg,
        "antigravity": agy_agg,
        "antigravity_other": agy_other_agg,
        "codex": codex_agg,
    }

    try:
        atomic_write_json(SNAPSHOT_PATH, output)
    except OSError:
        pass

    print(json.dumps(output, separators=(",", ":")))


if __name__ == "__main__":
    main()
