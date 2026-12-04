import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

function loadLastSnapshot() {
    const path = GLib.build_filenamev([
        GLib.get_home_dir(),
        '.cache',
        'ai-usage-indicator',
        'last_snapshot.json',
    ]);
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        if (!ok || !bytes)
            return null;
        return JSON.parse(new TextDecoder().decode(bytes));
    } catch (_e) {
        return null;
    }
}

function runCollectorSync(extensionPath) {
    const collectorPath = GLib.build_filenamev([extensionPath, 'collector.py']);
    try {
        const proc = Gio.Subprocess.new(
            ['python3', collectorPath],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
        );
        const [ok, stdout] = proc.communicate_utf8(null, null);
        if (ok && stdout)
            return JSON.parse(stdout);
    } catch (_e) {
        // Fallback to cached snapshot
    }
    return loadLastSnapshot();
}

function parseResetInput(text, nowSec) {
    const raw = (text || '').trim();
    if (!raw)
        return null;

    const durMatch = raw.match(/^(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?$/i);
    if (durMatch && (durMatch[1] || durMatch[2] || durMatch[3])) {
        const d = Number(durMatch[1] || 0);
        const h = Number(durMatch[2] || 0);
        const m = Number(durMatch[3] || 0);
        return nowSec + d * 86400 + h * 3600 + m * 60;
    }

    const nowDt = GLib.DateTime.new_from_unix_local(nowSec);
    const year = nowDt.get_year();

    const dtMatch = raw.match(/^(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})$/);
    if (dtMatch) {
        const mon = Number(dtMatch[1]);
        const day = Number(dtMatch[2]);
        const hr = Number(dtMatch[3]);
        const mn = Number(dtMatch[4]);
        let target = GLib.DateTime.new_local(year, mon, day, hr, mn, 0);
        if (target && target.to_unix() < nowSec - 30 * 86400)
            target = GLib.DateTime.new_local(year + 1, mon, day, hr, mn, 0);
        return target ? target.to_unix() : null;
    }

    const hmMatch = raw.match(/^(\d{1,2}):(\d{2})$/);
    if (hmMatch) {
        const hr = Number(hmMatch[1]);
        const mn = Number(hmMatch[2]);
        const target = GLib.DateTime.new_local(
            year,
            nowDt.get_month(),
            nowDt.get_day_of_month(),
            hr,
            mn,
            0
        );
        if (!target)
            return null;
        let epoch = target.to_unix();
        if (epoch <= nowSec)
            epoch += 86400;
        return epoch;
    }

    return undefined;
}

function formatEpochHint(epochSec, includeDate) {
    if (!epochSec || epochSec <= 0)
        return '';
    const dt = GLib.DateTime.new_from_unix_local(Math.floor(epochSec));
    if (!dt)
        return '';
    return dt.format(includeDate ? '%m/%d %H:%M' : '%H:%M');
}

function createSwitchRow(settings, key, title, subtitle) {
    const row = new Adw.SwitchRow({
        title,
        subtitle,
    });
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function createComboRow(settings, key, title, subtitle, options) {
    const model = new Gtk.StringList();
    for (const opt of options)
        model.append(opt.label);

    const row = new Adw.ComboRow({
        title,
        subtitle,
        model,
    });

    const syncFromSettings = () => {
        const cur = settings.get_string(key);
        const idx = options.findIndex(opt => opt.value === cur);
        if (idx >= 0 && row.selected !== idx)
            row.selected = idx;
    };

    syncFromSettings();

    row.connect('notify::selected', () => {
        const opt = options[row.selected];
        if (opt && settings.get_string(key) !== opt.value)
            settings.set_string(key, opt.value);
    });

    settings.connect(`changed::${key}`, syncFromSettings);
    return row;
}

function createSpinRow(settings, key, title, subtitle, minVal, maxVal, step, page, digits = 0) {
    const adjustment = new Gtk.Adjustment({
        lower: minVal,
        upper: maxVal,
        step_increment: step,
        page_increment: page,
    });

    const row = new Adw.SpinRow({
        title,
        subtitle,
        adjustment,
        numeric: true,
        digits,
    });

    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function createCalibrationRow(window, settings, extensionPath, opts) {
    const row = new Adw.ActionRow({
        title: opts.title,
        subtitle: opts.subtitle,
    });

    const resetEntry = new Gtk.Entry({
        placeholder_text: opts.resetPlaceholder,
        text: opts.initialResetText || '',
        valign: Gtk.Align.CENTER,
        width_chars: 11,
    });

    const spin = new Gtk.SpinButton({
        adjustment: new Gtk.Adjustment({
            lower: opts.inputAsLeft ? 0 : 1,
            upper: opts.inputAsLeft ? 99 : 100,
            step_increment: 1,
            page_increment: 10,
            value: opts.initialPctValue,
        }),
        numeric: true,
        valign: Gtk.Align.CENTER,
        width_chars: 4,
    });

    const unitLabel = new Gtk.Label({
        label: opts.inputAsLeft ? '% left' : '%使用',
        valign: Gtk.Align.CENTER,
    });

    const btn = new Gtk.Button({
        label: '較正',
        valign: Gtk.Align.CENTER,
    });
    btn.add_css_class('suggested-action');

    btn.connect('clicked', () => {
        const nowSec = Math.floor(Date.now() / 1000);
        const parsedReset = parseResetInput(resetEntry.get_text(), nowSec);
        if (parsedReset === undefined) {
            window.add_toast(new Adw.Toast({
                title: 'リセット時刻は「13:40」「12/03 19:12」「4h 24m」「2d 6h」形式で入力してください',
            }));
            return;
        }
        if (parsedReset !== null)
            settings.set_int64(opts.resetKey, parsedReset);

        const fresh = runCollectorSync(extensionPath);
        const prov = fresh?.[opts.snapshotKey];
        let costUsd = prov?.[opts.winKey]?.cost_usd || 0;
        let usedFallback = false;
        if (opts.winKey === '5h' && costUsd <= 0.01 && (prov?.last_block?.cost_usd || 0) > 0.01) {
            costUsd = prov.last_block.cost_usd;
            usedFallback = true;
        }

        if (!costUsd || costUsd <= 0.01) {
            window.add_toast(new Adw.Toast({
                title: '対象期間内のログ使用量が $0 のため上限を逆算できません（リセット時刻を確認してください）',
            }));
            return;
        }

        const rawInput = spin.get_value();
        const usedPct = opts.inputAsLeft ? Math.max(1, 100 - rawInput) : Math.max(1, rawInput);
        const rawCap = costUsd / (usedPct / 100.0);
        const clamped = Math.max(opts.minCap, Math.min(opts.maxCap, Math.round(rawCap * 10) / 10));
        settings.set_double(opts.capKey, clamped);

        const fbNote = usedFallback ? '（前回枠基準）' : '';
        window.add_toast(new Adw.Toast({
            title: `換算 $${costUsd.toFixed(2)}${fbNote} ÷ 使用${usedPct.toFixed(0)}% → 上限 $${clamped.toFixed(1)} に更新しました`,
        }));
    });

    row.add_suffix(resetEntry);
    row.add_suffix(spin);
    row.add_suffix(unitLabel);
    row.add_suffix(btn);
    return row;
}

function addProviderCalibrationGroup(page, window, settings, extensionPath, snapshot, cfg) {
    const prov = snapshot?.[cfg.snapshotKey];
    const nowSec = Math.floor(Date.now() / 1000);

    const cost5h = prov?.['5h']?.cost_usd || 0;
    const cost7d = prov?.['7d']?.cost_usd || 0;
    const cap5h = Math.max(0.5, settings.get_double(`${cfg.prefix}-cap-5h-usd`));
    const cap7d = Math.max(1.0, settings.get_double(`${cfg.prefix}-cap-7d-usd`));

    const curUsed5h = Math.min(100, Math.max(1, Math.round((cost5h / cap5h) * 100)));
    const curUsed7d = Math.min(100, Math.max(1, Math.round((cost7d / cap7d) * 100)));

    const init5hVal = cfg.inputAsLeft ? Math.max(0, Math.min(99, 100 - curUsed5h)) : curUsed5h;
    const init7dVal = cfg.inputAsLeft ? Math.max(0, Math.min(99, 100 - curUsed7d)) : curUsed7d;

    const reset5hEpoch = settings.get_int64(`${cfg.prefix}-5h-reset-epoch`);
    const reset7dEpoch = prov?.['7d']?.reset_at || settings.get_int64(`${cfg.prefix}-7d-reset-anchor`);

    const init5hText = reset5hEpoch > nowSec ? formatEpochHint(reset5hEpoch, false) : '';
    const init7dText = reset7dEpoch > nowSec ? formatEpochHint(reset7dEpoch, true) : '';

    const group = new Adw.PreferencesGroup({
        title: cfg.groupTitle,
        description: `現在集計: 5h $${cost5h.toFixed(2)} / 週間 $${cost7d.toFixed(2)}`,
    });

    settings.bind(cfg.showKey, group, 'visible', Gio.SettingsBindFlags.GET);

    group.add(createCalibrationRow(window, settings, extensionPath, {
        title: cfg.row5hTitle,
        subtitle: cfg.row5hSubtitle,
        resetPlaceholder: cfg.placeholder5h,
        initialResetText: init5hText,
        initialPctValue: init5hVal,
        inputAsLeft: cfg.inputAsLeft,
        resetKey: `${cfg.prefix}-5h-reset-epoch`,
        capKey: `${cfg.prefix}-cap-5h-usd`,
        snapshotKey: cfg.snapshotKey,
        winKey: '5h',
        minCap: cfg.min5h,
        maxCap: cfg.max5h,
    }));

    group.add(createCalibrationRow(window, settings, extensionPath, {
        title: cfg.row7dTitle,
        subtitle: cfg.row7dSubtitle,
        resetPlaceholder: cfg.placeholder7d,
        initialResetText: init7dText,
        initialPctValue: init7dVal,
        inputAsLeft: cfg.inputAsLeft,
        resetKey: `${cfg.prefix}-7d-reset-anchor`,
        capKey: `${cfg.prefix}-cap-7d-usd`,
        snapshotKey: cfg.snapshotKey,
        winKey: '7d',
        minCap: cfg.min7d,
        maxCap: cfg.max7d,
    }));

    group.add(createSpinRow(
        settings,
        `${cfg.prefix}-cap-5h-usd`,
        '5時間枠の上限 ($換算)',
        '自動較正または手動で調整',
        cfg.min5h,
        cfg.max5h,
        1.0,
        20.0,
        1
    ));

    group.add(createSpinRow(
        settings,
        `${cfg.prefix}-cap-today-usd`,
        '今日枠の上限 ($換算)',
        '1日あたりの目安上限',
        cfg.minToday,
        cfg.maxToday,
        10.0,
        100.0,
        1
    ));

    group.add(createSpinRow(
        settings,
        `${cfg.prefix}-cap-7d-usd`,
        '週間枠の上限 ($換算)',
        '自動較正または手動で調整',
        cfg.min7d,
        cfg.max7d,
        10.0,
        200.0,
        1
    ));

    page.add(group);
}

export default class AIUsagePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const snapshot = loadLastSnapshot();

        const page = new Adw.PreferencesPage({
            title: 'AI Usage 設定',
            icon_name: 'utilities-system-monitor-symbolic',
        });

        // Group 0: Selectable services
        const servicesGroup = new Adw.PreferencesGroup({
            title: '表示するサービス',
            description: '普段使っているツールだけをトップバーとメニューに表示できます。',
        });

        servicesGroup.add(createSwitchRow(
            settings,
            'show-claude',
            'Claude (C)',
            'Claude Desktop チャット・Claude Code'
        ));

        servicesGroup.add(createSwitchRow(
            settings,
            'show-antigravity',
            'Antigravity (A)',
            'Google Antigravity App / IDE / CLI'
        ));

        servicesGroup.add(createSwitchRow(
            settings,
            'show-codex',
            'Codex (X)',
            'OpenAI Codex CLI (~/.codex/sessions)'
        ));

        page.add(servicesGroup);

        // Group 1: Display settings
        const displayGroup = new Adw.PreferencesGroup({
            title: 'トップバー表示設定',
            description: '表示期間・%の向き（使用済み / 残り）・更新間隔を設定します。',
        });

        displayGroup.add(createComboRow(
            settings,
            'primary-window',
            '表示枠',
            'トップバーおよびメインゲージに表示する期間',
            [
                {value: '5h', label: '5時間枠'},
                {value: 'today', label: '今日 (0:00〜)'},
                {value: '7d', label: '週間枠 (7d)'},
            ]
        ));

        displayGroup.add(createComboRow(
            settings,
            'panel-format',
            'トップバー表示形式',
            'パネル上の表示テキスト形式',
            [
                {value: 'percent', label: '%のみ (推奨)'},
                {value: 'cost_pct', label: 'API換算額 + %'},
                {value: 'cost', label: 'API換算額のみ ($)'},
                {value: 'tokens', label: '合計トークン数'},
            ]
        ));

        displayGroup.add(createComboRow(
            settings,
            'percent-mode',
            '%の表示基準',
            'Claude/Codexは使用済み%、Antigravityは残り%がそれぞれの公式表記です',
            [
                {value: 'native', label: '公式画面に合わせる (C/X=使用% · A=残り%)'},
                {value: 'used', label: 'すべて「使用済み%」に統一'},
                {value: 'left', label: 'すべて「残り%」に統一'},
            ]
        ));

        displayGroup.add(createSpinRow(
            settings,
            'refresh-interval',
            '更新間隔（秒）',
            'ログファイルを再集計する間隔（15〜600秒）',
            15,
            600,
            15,
            60,
            0
        ));

        page.add(displayGroup);

        addProviderCalibrationGroup(page, window, settings, this.path, snapshot, {
            showKey: 'show-claude',
            prefix: 'claude',
            snapshotKey: 'claude',
            groupTitle: 'Claude — リセット時刻 & 使用済み%で較正',
            row5hTitle: '現在のセッション (5h) を較正',
            row5hSubtitle: 'リセット時刻（例 13:40）と「○○% 使用済み」を入力',
            placeholder5h: '例: 13:40',
            row7dTitle: '今週 (Weekly) を較正',
            row7dSubtitle: 'リセット日時（例 19:00 / 12/08 19:00）と「○○% 使用済み」を入力',
            placeholder7d: '例: 19:00',
            inputAsLeft: false,
            min5h: 1.0,
            max5h: 10000.0,
            minToday: 1.0,
            maxToday: 20000.0,
            min7d: 1.0,
            max7d: 50000.0,
        });

        addProviderCalibrationGroup(page, window, settings, this.path, snapshot, {
            showKey: 'show-antigravity',
            prefix: 'agy',
            snapshotKey: 'antigravity',
            groupTitle: 'Antigravity (Gemini) — 残り時間 & % left で較正',
            row5hTitle: '5h limit を較正',
            row5hSubtitle: '残り時間（例 4h 24m）と「○○% left」をそのまま入力',
            placeholder5h: '例: 4h 24m',
            row7dTitle: 'Weekly limit を較正',
            row7dSubtitle: '残り時間（例 2d 6h）と「○○% left」をそのまま入力',
            placeholder7d: '例: 2d 6h',
            inputAsLeft: true,
            min5h: 0.5,
            max5h: 5000.0,
            minToday: 0.5,
            maxToday: 10000.0,
            min7d: 1.0,
            max7d: 20000.0,
        });

        addProviderCalibrationGroup(page, window, settings, this.path, snapshot, {
            showKey: 'show-codex',
            prefix: 'codex',
            snapshotKey: 'codex',
            groupTitle: 'Codex — リセット時刻 & 使用済み%で較正',
            row5hTitle: '5時間枠を較正',
            row5hSubtitle: 'リセット時刻（例 18:00 / 3h 30m）と「○○% 使用済み」を入力',
            placeholder5h: '例: 3h 30m',
            row7dTitle: '週間枠を較正',
            row7dSubtitle: 'リセット日時（例 2d 12h）と「○○% 使用済み」を入力',
            placeholder7d: '例: 2d 12h',
            inputAsLeft: false,
            min5h: 0.5,
            max5h: 5000.0,
            minToday: 0.5,
            maxToday: 10000.0,
            min7d: 1.0,
            max7d: 20000.0,
        });

        window.add(page);
    }
}
