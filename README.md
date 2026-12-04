# AI Usage Indicator (GNOME Shell Extension)

GNOME Shell（45 / 46 / 47）のトップバー右側に、**Claude**・**Antigravity**・**Codex** の利用状況を常時表示する拡張機能です。外部通信は行わず、ローカルのログと設定ファイルから集計します。

## 主な機能

- **表示サービスの選択**: 設定画面のスイッチから、Claude（`C`）・Antigravity（`A`）・Codex（`X`）のうち普段使っているツールだけをトップバーとメニューに表示できます。
- **複数ソースのハイブリッド集計**:
  - **Claude**: Claude Desktop の `~/.config/Claude/plan-usage-history.json`（通常チャット＋Code 合算の公式 %）を監視しつつ、次回更新までの Claude Code 消費分（`~/.claude/projects/`）をリアルタイムで加算します。CLI の `statusLine` 連携にも対応しています。
  - **Antigravity**: `~/.gemini/antigravity/brain/` のトランスクリプトからモデル単価別に集計し、Gemini 枠と Claude/GPT 枠を分けて表示します。
  - **Codex**: `~/.codex/sessions/` のセッションログからトークン数と `rate_limits` を読み取ります。
- **1クリック較正**: 各ツールの画面に表示されているリセット時刻（または残り時間）と現在の `%` を入力するだけで、5時間枠・週間枠の換算上限値を自動逆算します。
- **表記カスタマイズ**: `%のみ` / `API換算額 + %` / `API換算額のみ` / `合計トークン数` の切り替えと、「使用済み%」「残り%（`% left`）」の表示基準切り替えに対応しています。

## 動作環境

- GNOME Shell 45 / 46 / 47（Ubuntu 24.04 など）
- Python 3（標準ライブラリ + `python3-gi`）
- `glib-compile-schemas` / `gnome-extensions`

## インストール

```bash
git clone https://github.com/Nzomu/ai-usage-indicator.git
cd ai-usage-indicator
./install.sh
```

Wayland セッションでは新規拡張機能の初回認識に再ログインが必要です。一度ログアウトしてログインし直すと、右上のトップバーに表示されます。

## 設定・較正

トップバーのインジケーターをクリックし、「`⚙ 表示サービス・上限の較正...`」を開くか、以下のコマンドを実行します。

```bash
gnome-extensions prefs ai-usage-indicator@local
```

1. **表示するサービス**: Claude / Antigravity / Codex のスイッチを ON/OFF します。
2. **上限の較正**: 公式の使用量画面に出ているリセット時刻（例: `13:40` や `4h 24m`）と `%` を入力して「較正」を押すと、手元のプラン枠に合わせた割合表示になります。

## CLI `statusLine` 連携（任意）

Claude Code CLI や Antigravity CLI（`agy`）を使っている場合、`statusLine` に付属スクリプトを指定するとサーバーから返却される `rate_limits` / `quota` を直接取り込めます。

`~/.claude/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "python3 /path/to/ai-usage-indicator/claude_statusline.py",
    "padding": 0
  }
}
```

`~/.gemini/antigravity-cli/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "python3 /path/to/ai-usage-indicator/agy_statusline.py"
  }
}
```
