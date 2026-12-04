#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
UUID="ai-usage-indicator@local"
EXT_DIR="$HOME/.local/share/gnome-shell/extensions/$UUID"
TMP_DIR="$SCRIPT_DIR/tmp"

cd "$SCRIPT_DIR"

mkdir -p "$TMP_DIR"
cleanup() {
    rm -rf "$TMP_DIR"
}
trap cleanup EXIT

glib-compile-schemas schemas/

gnome-extensions pack \
    --force \
    --extra-source=collector.py \
    --extra-source=stylesheet.css \
    --schema=schemas/org.gnome.shell.extensions.ai-usage-indicator.gschema.xml \
    -o "$TMP_DIR" \
    .

BUNDLE="$TMP_DIR/$UUID.shell-extension.zip"
gnome-extensions install --force "$BUNDLE"

chmod +x "$EXT_DIR/collector.py"

python3 - <<'PY'
import ast
import subprocess

uuid = "ai-usage-indicator@local"
raw = subprocess.check_output(
    ["gsettings", "get", "org.gnome.shell", "enabled-extensions"],
    text=True,
).strip()

if raw.startswith("@as "):
    items = []
else:
    items = ast.literal_eval(raw)

if uuid not in items:
    items.append(uuid)
    formatted = "[" + ", ".join(repr(x) for x in items) + "]"
    subprocess.check_call(
        ["gsettings", "set", "org.gnome.shell", "enabled-extensions", formatted]
    )
    print(f"Added {uuid} to enabled-extensions")
else:
    print(f"{uuid} already in enabled-extensions")
PY

echo "Installed to: $EXT_DIR"
