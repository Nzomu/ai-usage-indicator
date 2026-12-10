# AI Usage Indicator (GNOME Shell Extension)

GNOME Shell（45 / 46 / 47）のトップバー右側に、**Claude**・**Antigravity**・**Codex** の利用状況を常時表示する拡張機能です。ローカルログと公式 CLI（`agy usage --json`）を組み合わせて集計します。

## 主な機能

- **表示サービスの選択**: 設定画面のスイッチから、Claude（`C`）・Antigravity（`A`）・Codex（`X`）のうち普段使っているツールだけをトップバーとメニューに表示できます。
- **複数ソースのハイブリッド集計**:
  - **Claude**: Claude Desktop の `~/.config/Claude/plan-usage-history.json`（通常チャット＋Code 合算の公式 %）を監視しつつ、次回更新までの Claude Code 消費分（`~/.claude/projects/`）をリアルタイムで加算します。CLI の `statusLine` 連携にも対応しています。
  - **Antigravity**: 公式 CLI（`agy usage --json`）が存在する場合は Gemini 枠・Claude/GPT 枠の公式クォータ残量とリセット時刻を自動取得・キャッシュし、次回取得までの消費分を `~/.gemini/antigravity/brain/` のトランスクリプトから補完します（`agy` 未導入時はローカルログ単体で換算）。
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

## アンインストール

```bash
gnome-extensions uninstall ai-usage-indicator@local
rm -rf ~/.cache/ai-usage-indicator
```

## データの扱い・免責事項

- **データの扱い**: 独自サーバーへのテレメトリ送信は一切行いません。ローカルのログ・設定ファイルの読み取り、`~/.cache/ai-usage-indicator/` への集計キャッシュ保存、およびインストール済みの公式 `agy usage --json` コマンド呼び出し（Antigravity 表示有効時のみ）で動作します。
- **非公式ツール**: 本ソフトウェアは個人開発の非公式ツールであり、Anthropic・Google・OpenAI とは提携していません。Claude、Google Antigravity、OpenAI Codex などの名称は各社の商標または登録商標です。
- **数値の精度**: 表示される換算額や使用率はローカルのログと設定値から算出した目安であり、各サービスの公式な請求額・利用枠残量を保証するものではありません。本ソフトウェアの利用によって生じたいかなる損害についても、作者は責任を負いません。

## ライセンス

本リポジトリのソースコードは **MIT License** のもとで公開しています。

```text
MIT License

Copyright (c) 2026 Nzomu

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

