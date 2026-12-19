import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const GAUGE_WIDTH_PX = 240;
const STALE_SYNC_SEC = 1800;

const WINDOW_DEFS = [
    {key: '5h', shortLabel: '5h', label: '5時間枠'},
    {key: 'today', shortLabel: '今日', label: '今日'},
    {key: '7d', shortLabel: '7d', label: '週間枠'},
];

function formatTokens(n) {
    const val = Math.max(0, Number(n) || 0);
    if (val >= 1000000000)
        return `${(val / 1000000000).toFixed(2)}B`;
    if (val >= 1000000)
        return `${(val / 1000000).toFixed(1)}M`;
    if (val >= 100000)
        return `${Math.round(val / 1000)}k`;
    if (val >= 1000) {
        const k = (val / 1000).toFixed(1).replace(/\.0$/, '');
        return `${k}k`;
    }
    return `${Math.round(val)}`;
}

function formatCount(n) {
    const val = Math.max(0, Math.round(Number(n) || 0));
    return val.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function formatCost(usd) {
    const val = Math.max(0, Number(usd) || 0);
    if (val < 0.005)
        return '$0';
    if (val < 10)
        return `$${val.toFixed(2)}`;
    if (val < 100)
        return `$${val.toFixed(1)}`;
    return `$${formatCount(Math.round(val))}`;
}

function formatTimeFromEpoch(epochSec) {
    if (!epochSec)
        return '';
    const dt = GLib.DateTime.new_from_unix_local(Math.floor(epochSec));
    return dt ? dt.format('%H:%M') : '';
}

function formatResetClock(epochSec, nowSec) {
    if (!epochSec)
        return '';
    const dt = GLib.DateTime.new_from_unix_local(Math.floor(epochSec));
    if (!dt)
        return '';
    if (epochSec - nowSec >= 86400)
        return `${dt.format('%m/%d %H:%M')}にリセット`;
    return `${dt.format('%H:%M')}にリセット`;
}

function formatRemainingDuration(epochSec, nowSec) {
    if (!epochSec || epochSec <= nowSec)
        return '';
    const diff = Math.max(0, Math.floor(epochSec - nowSec));
    const days = Math.floor(diff / 86400);
    const hours = Math.floor((diff % 86400) / 3600);
    const mins = Math.floor((diff % 3600) / 60);
    if (days > 0)
        return `${days}d ${hours}h`;
    if (hours > 0)
        return `${hours}h ${mins}m`;
    return `${mins}m`;
}

function formatTimeHMS(epochSec) {
    if (!epochSec)
        return '--:--:--';
    const dt = GLib.DateTime.new_from_unix_local(Math.floor(epochSec));
    return dt ? dt.format('%H:%M:%S') : '--:--:--';
}

function computeTotalTokens(bucket) {
    if (!bucket)
        return 0;
    return (
        (bucket.input || 0) +
        (bucket.cache_create || 0) +
        (bucket.cache_read || 0) +
        (bucket.output || 0)
    );
}

function getStatusClass(usedPct) {
    if (usedPct >= 90)
        return 'ai-usage-status-red';
    if (usedPct >= 70)
        return 'ai-usage-status-amber';
    return 'ai-usage-status-green';
}

const AIUsageIndicator = GObject.registerClass(
class AIUsageIndicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.5, 'AI Usage Indicator');
        this._extension = extension;
        this._settings = extension.getSettings();
        this._cancellable = new Gio.Cancellable();
        this._lastData = null;
        this._lastFetchMs = 0;
        this._isCollecting = false;
        this._timerId = 0;
        this._debounceTimerId = 0;
        this._planMonitor = null;
        this._planMonitorId = 0;
        this._settingsChangedIds = [];

        this._buildPanelBox();
        this._buildMenu();
        this._setupPlanHistoryMonitor();

        this._settingsChangedIds.push(
            this._settings.connect('changed', (_settings, key) => {
                if (key === 'refresh-interval')
                    this._resetTimer();
                if (key.endsWith('-reset-epoch') || key.endsWith('-reset-anchor')) {
                    this._refresh();
                    return;
                }
                this._render();
            })
        );

        this._menuOpenId = this.menu.connect('open-state-changed', (_menu, isOpen) => {
            if (isOpen && (Date.now() - this._lastFetchMs > 10000))
                this._refresh();
        });

        this._render();
        this._resetTimer();
        this._refresh();
    }

    _createPanelPill(defaultText) {
        const box = new St.BoxLayout({
            style_class: 'ai-usage-panel-pill',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const dot = new St.Label({
            text: '●',
            style_class: 'ai-usage-dot ai-usage-status-muted',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const label = new St.Label({
            text: defaultText,
            style_class: 'ai-usage-panel-label',
            y_align: Clutter.ActorAlign.CENTER,
        });
        box.add_child(dot);
        box.add_child(label);
        return {box, dot, label};
    }

    _buildPanelBox() {
        const panelBox = new St.BoxLayout({
            style_class: 'ai-usage-panel-box',
            y_align: Clutter.ActorAlign.CENTER,
        });

        this._claudePill = this._createPanelPill('C --');
        this._divCA = new St.Label({
            text: '|',
            style_class: 'ai-usage-panel-divider',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._agyPill = this._createPanelPill('A --');
        this._divAX = new St.Label({
            text: '|',
            style_class: 'ai-usage-panel-divider',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._codexPill = this._createPanelPill('X --');
        this._emptyPanelLabel = new St.Label({
            text: 'AI',
            style_class: 'ai-usage-panel-label ai-usage-status-muted',
            y_align: Clutter.ActorAlign.CENTER,
        });

        panelBox.add_child(this._claudePill.box);
        panelBox.add_child(this._divCA);
        panelBox.add_child(this._agyPill.box);
        panelBox.add_child(this._divAX);
        panelBox.add_child(this._codexPill.box);
        panelBox.add_child(this._emptyPanelLabel);

        this.add_child(panelBox);
    }

    _buildMenu() {
        const switcherItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'ai-usage-switcher-item',
        });
        switcherItem.remove_style_class_name('popup-inactive-menu-item');

        const switcherCol = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'ai-usage-switcher-col',
        });

        const switcherRow = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'ai-usage-switcher-row',
        });

        const switcherLabel = new St.Label({
            text: '表示枠:',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'ai-usage-switcher-title',
        });
        switcherRow.add_child(switcherLabel);

        this._windowButtons = {};
        for (const win of WINDOW_DEFS) {
            const btn = new St.Button({
                label: win.label,
                can_focus: true,
                style_class: 'ai-usage-pill-btn',
            });
            btn.connect('clicked', () => {
                this._settings.set_string('primary-window', win.key);
            });
            this._windowButtons[win.key] = btn;
            switcherRow.add_child(btn);
        }

        this._subtitleLabel = new St.Label({
            text: 'Claude/Codex=使用済み% / Antigravity=残り%',
            style_class: 'ai-usage-muted-text',
        });

        switcherCol.add_child(switcherRow);
        switcherCol.add_child(this._subtitleLabel);
        switcherItem.add_child(switcherCol);
        this.menu.addMenuItem(switcherItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._claudeCard = this._createProviderCard('Claude', false);
        this.menu.addMenuItem(this._claudeCard.item);

        this._sepCA = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this._sepCA);

        this._agyCard = this._createProviderCard('Antigravity (Gemini)', true);
        this.menu.addMenuItem(this._agyCard.item);

        this._sepAX = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this._sepAX);

        this._codexCard = this._createProviderCard('Codex', false);
        this.menu.addMenuItem(this._codexCard.item);

        this._emptyMenuItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
        });
        this._emptyMenuItem.remove_style_class_name('popup-inactive-menu-item');
        this._emptyMenuItem.add_child(new St.Label({
            text: '表示するサービスがOFFです（設定から選択してください）',
            style_class: 'ai-usage-muted-text',
        }));
        this.menu.addMenuItem(this._emptyMenuItem);

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this._refreshItem = new PopupMenu.PopupMenuItem('↻ 今すぐ更新 (最終: --:--:--)');
        this._refreshItem.connect('activate', () => {
            this._refresh(true);
        });
        this.menu.addMenuItem(this._refreshItem);

        const prefsItem = new PopupMenu.PopupMenuItem('⚙ 表示サービス・上限の較正...');
        prefsItem.connect('activate', () => {
            this._extension.openPreferences();
        });
        this.menu.addMenuItem(prefsItem);
    }

    _createProviderCard(title, includeOtherPool) {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'ai-usage-card-item',
        });
        item.remove_style_class_name('popup-inactive-menu-item');

        const box = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            style_class: 'ai-usage-card',
        });

        const headerRow = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'ai-usage-card-header',
        });

        const leftHeader = new St.BoxLayout({
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'ai-usage-card-title-box',
        });

        const titleLabel = new St.Label({
            text: title,
            style_class: 'ai-usage-card-title',
            y_align: Clutter.ActorAlign.CENTER,
        });
        const badgeLabel = new St.Label({
            text: '[換算]',
            style_class: 'ai-usage-badge ai-usage-badge-est',
            y_align: Clutter.ActorAlign.CENTER,
        });
        leftHeader.add_child(titleLabel);
        leftHeader.add_child(badgeLabel);

        const summaryLabel = new St.Label({
            text: '--%',
            style_class: 'ai-usage-card-summary ai-usage-status-muted',
            y_align: Clutter.ActorAlign.CENTER,
        });

        headerRow.add_child(leftHeader);
        headerRow.add_child(summaryLabel);
        box.add_child(headerRow);

        const gaugeTrack = new St.BoxLayout({
            style_class: 'ai-usage-gauge-track',
            width: GAUGE_WIDTH_PX,
        });
        const gaugeFill = new St.Widget({
            style_class: 'ai-usage-gauge-fill ai-usage-status-green',
            style: 'width: 0px;',
        });
        gaugeTrack.add_child(gaugeFill);
        box.add_child(gaugeTrack);

        const windowLines = {};
        for (const win of WINDOW_DEFS) {
            const lbl = new St.Label({
                text: `${win.label}: --`,
                style_class: 'ai-usage-window-line',
            });
            windowLines[win.key] = lbl;
            box.add_child(lbl);
        }

        let otherPoolLabel = null;
        if (includeOtherPool) {
            otherPoolLabel = new St.Label({
                text: 'Claude/GPT枠: 5h 100% left · Weekly 100% left',
                style_class: 'ai-usage-other-pool',
            });
            box.add_child(otherPoolLabel);
        }

        const breakdownLabel = new St.Label({
            text: '内訳: --',
            style_class: 'ai-usage-breakdown',
        });
        box.add_child(breakdownLabel);

        item.add_child(box);

        return {
            item,
            badgeLabel,
            summaryLabel,
            gaugeFill,
            windowLines,
            otherPoolLabel,
            breakdownLabel,
        };
    }

    _setupPlanHistoryMonitor() {
        try {
            const planPath = GLib.build_filenamev([
                GLib.get_home_dir(),
                '.config',
                'Claude',
                'plan-usage-history.json',
            ]);
            const file = Gio.File.new_for_path(planPath);
            this._planMonitor = file.monitor_file(Gio.FileMonitorFlags.NONE, null);
            this._planMonitorId = this._planMonitor.connect(
                'changed',
                (_mon, _f, _other, eventType) => {
                    if (
                        eventType === Gio.FileMonitorEvent.CHANGED ||
                        eventType === Gio.FileMonitorEvent.CREATED ||
                        eventType === Gio.FileMonitorEvent.CHANGES_DONE_HINT
                    ) {
                        if (this._debounceTimerId)
                            GLib.Source.remove(this._debounceTimerId);
                        this._debounceTimerId = GLib.timeout_add_seconds(
                            GLib.PRIORITY_DEFAULT,
                            1,
                            () => {
                                this._debounceTimerId = 0;
                                this._refresh();
                                return GLib.SOURCE_REMOVE;
                            }
                        );
                    }
                }
            );
        } catch (_e) {
            this._planMonitor = null;
        }
    }

    _resetTimer() {
        if (this._timerId) {
            GLib.Source.remove(this._timerId);
            this._timerId = 0;
        }
        const interval = Math.max(15, this._settings.get_int('refresh-interval'));
        this._timerId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, interval, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });
    }

    _refresh(force = false) {
        if (this._isCollecting)
            return;

        const collectorPath = GLib.build_filenamev([this._extension.path, 'collector.py']);
        const argv = force ? ['python3', collectorPath, '--force'] : ['python3', collectorPath];
        this._isCollecting = true;

        try {
            const proc = Gio.Subprocess.new(
                argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE
            );
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                this._isCollecting = false;
                try {
                    const [ok, stdout, stderr] = p.communicate_utf8_finish(res);
                    if (!ok || !stdout) {
                        if (stderr)
                            log(`[ai-usage-indicator] collector error: ${stderr}`);
                        return;
                    }
                    const parsed = JSON.parse(stdout);
                    this._lastData = parsed;
                    this._lastFetchMs = Date.now();
                    this._render();
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        logError(e, '[ai-usage-indicator] failed to parse collector output');
                }
            });
        } catch (e) {
            this._isCollecting = false;
            logError(e, '[ai-usage-indicator] failed to spawn collector.py');
        }
    }

    _getCapsUsd(prefix) {
        return {
            '5h': Math.max(0.5, this._settings.get_double(`${prefix}-cap-5h-usd`)),
            'today': Math.max(0.5, this._settings.get_double(`${prefix}-cap-today-usd`)),
            '7d': Math.max(1.0, this._settings.get_double(`${prefix}-cap-7d-usd`)),
        };
    }

    _resolveWindowState(providerData, capsUsd, winKey, nowSec = Math.floor(Date.now() / 1000)) {
        const bucket = providerData?.[winKey];
        const costUsd = bucket?.cost_usd || 0;
        const capUsd = capsUsd[winKey];
        const off = providerData?.official?.[winKey];

        if (off && typeof off.used_percentage === 'number') {
            const hasRem = typeof off.remaining_percentage === 'number';
            const leftPct = hasRem
                ? Math.max(0, Math.min(100, Math.round(off.remaining_percentage)))
                : Math.max(0, Math.min(100, 100 - Math.max(0, Math.round(off.used_percentage))));
            const usedPct = hasRem
                ? Math.max(0, Math.min(100, 100 - leftPct))
                : Math.max(0, Math.round(off.used_percentage));
            const updatedAt = off.updated_at || null;
            const isStale = Boolean(updatedAt && (nowSec - updatedAt) >= STALE_SYNC_SEC);
            return {
                bucket,
                costUsd,
                capUsd,
                usedPct,
                leftPct,
                isOfficial: true,
                isStale,
                source: off.source || 'official',
                updatedAt,
                resetAt: off.resets_at ?? bucket?.reset_at ?? null,
            };
        }

        const usedPct = Math.max(0, Math.round((costUsd / capUsd) * 100));
        return {
            bucket,
            costUsd,
            capUsd,
            usedPct,
            leftPct: Math.max(0, Math.min(100, 100 - usedPct)),
            isOfficial: false,
            isStale: false,
            source: 'estimate',
            updatedAt: null,
            resetAt: bucket?.reset_at ?? null,
        };
    }

    _setStatusClasses(actor, statusClass) {
        for (const cls of [
            'ai-usage-status-green',
            'ai-usage-status-amber',
            'ai-usage-status-red',
            'ai-usage-status-muted',
        ]) {
            actor.remove_style_class_name(cls);
        }
        actor.add_style_class_name(statusClass);
    }

    _showAsLeft(providerKey, percentMode) {
        if (percentMode === 'left')
            return true;
        if (percentMode === 'used')
            return false;
        return providerKey === 'antigravity';
    }

    _applyBadge(badgeLabel, state, freshLabel) {
        badgeLabel.remove_style_class_name('ai-usage-badge-official');
        badgeLabel.remove_style_class_name('ai-usage-badge-stale');
        badgeLabel.remove_style_class_name('ai-usage-badge-est');

        if (state.isOfficial) {
            const syncStr = state.updatedAt ? ` ${formatTimeFromEpoch(state.updatedAt)}` : '';
            if (state.isStale) {
                badgeLabel.text = `[旧同期${syncStr}]`;
                badgeLabel.add_style_class_name('ai-usage-badge-stale');
            } else {
                badgeLabel.text = `[${freshLabel}${syncStr}]`;
                badgeLabel.add_style_class_name('ai-usage-badge-official');
            }
        } else {
            badgeLabel.text = '[換算]';
            badgeLabel.add_style_class_name('ai-usage-badge-est');
        }
    }

    _formatPanelText(prefixChar, state, panelFormat, showAsLeft) {
        const costStr = formatCost(state.costUsd);
        const staleMark = (state.isOfficial && state.isStale) ? '~' : '';

        if (panelFormat === 'cost')
            return `${prefixChar} ${costStr}`;
        if (panelFormat === 'tokens')
            return `${prefixChar} ${formatTokens(computeTotalTokens(state.bucket))}`;

        if (showAsLeft) {
            if (panelFormat === 'percent')
                return `${prefixChar} ${state.leftPct}%残${staleMark}`;
            return `${prefixChar} ${state.leftPct}%残${staleMark} ${costStr}`;
        }

        if (panelFormat === 'percent')
            return `${prefixChar} ${state.usedPct}%${staleMark}`;
        return `${prefixChar} ${costStr} ${state.usedPct}%${staleMark}`;
    }

    _renderUsedStyleCard(card, providerData, capsUsd, primaryWindow, showAsLeft, nowSec, isClaude) {
        const primary = this._resolveWindowState(providerData, capsUsd, primaryWindow, nowSec);
        const statusClass = getStatusClass(primary.usedPct);

        const freshLabel = primary.source === 'plan_history' ? 'Chat+Code同期' : '公式実値';
        this._applyBadge(card.badgeLabel, primary, freshLabel);

        card.summaryLabel.text = showAsLeft
            ? `${primary.leftPct}%残 (${primary.usedPct}%使用)`
            : `${primary.usedPct}% 使用済み`;
        this._setStatusClasses(card.summaryLabel, statusClass);

        const barPct = showAsLeft ? primary.leftPct : primary.usedPct;
        const ratio = Math.max(0, Math.min(1, barPct / 100));
        const fillPx = barPct > 0 ? Math.max(4, Math.round(GAUGE_WIDTH_PX * ratio)) : 0;
        card.gaugeFill.style = `width: ${fillPx}px;`;
        this._setStatusClasses(card.gaugeFill, statusClass);

        const subPrefix = isClaude ? 'Code' : 'ログ';
        for (const win of WINDOW_DEFS) {
            const st = this._resolveWindowState(providerData, capsUsd, win.key, nowSec);
            const pctLabel = showAsLeft ? `${st.leftPct}%残` : `${st.usedPct}% 使用済み`;
            let line;

            if (win.key === '5h') {
                if (st.resetAt && st.resetAt > nowSec) {
                    const costPart = st.isOfficial
                        ? (st.costUsd >= 0.01 ? ` (${subPrefix}分 ${formatCost(st.costUsd)})` : '')
                        : ` (${formatCost(st.costUsd)} / ${formatCost(st.capUsd)})`;
                    line = `${win.label}: ${pctLabel}${costPart} · ${formatResetClock(st.resetAt, nowSec)}`;
                } else if (providerData?.last_block) {
                    const lb = providerData.last_block;
                    line = `${win.label}: ${pctLabel} · リセット済 (前回 ${formatTimeFromEpoch(lb.start)}-${formatTimeFromEpoch(lb.end)}: ${formatCost(lb.cost_usd)})`;
                } else {
                    line = `${win.label}: ${pctLabel} · 待機中`;
                }
            } else if (win.key === '7d') {
                const rst = st.resetAt && st.resetAt > nowSec
                    ? ` · ${formatResetClock(st.resetAt, nowSec)}`
                    : '';
                const costPart = st.isOfficial
                    ? (st.costUsd >= 0.01 ? ` (${subPrefix}分 ${formatCost(st.costUsd)})` : '')
                    : ` (${formatCost(st.costUsd)} / ${formatCost(st.capUsd)})`;
                line = `${win.label}: ${pctLabel}${costPart}${rst}`;
            } else {
                const labelSuffix = isClaude ? ' (Code)' : '';
                line = `${win.label}${labelSuffix}: ${formatCost(st.costUsd)} / ${formatCost(st.capUsd)} · ${formatCount(st.bucket?.turns || 0)}回`;
            }

            const lbl = card.windowLines[win.key];
            lbl.text = line;
            if (win.key === primaryWindow)
                lbl.add_style_class_name('ai-usage-window-active');
            else
                lbl.remove_style_class_name('ai-usage-window-active');
        }

        const winShort = WINDOW_DEFS.find(w => w.key === primaryWindow)?.shortLabel ?? primaryWindow;
        const outTok = primary.bucket?.output || 0;
        const newInTok = (primary.bucket?.input || 0) + (primary.bucket?.cache_create || 0);
        const cacheReadTok = primary.bucket?.cache_read || 0;
        const bdPrefix = isClaude ? 'Code内訳' : '内訳';
        card.breakdownLabel.text =
            `${bdPrefix}(${winShort}): 出力 ${formatTokens(outTok)} · 新規入力 ${formatTokens(newInTok)} · Cache読込 ${formatTokens(cacheReadTok)}`;
    }

    _renderAgyCard(card, providerData, otherData, capsUsd, primaryWindow, showAsLeft, nowSec) {
        const primary = this._resolveWindowState(providerData, capsUsd, primaryWindow, nowSec);
        const statusClass = getStatusClass(primary.usedPct);

        this._applyBadge(card.badgeLabel, primary, '公式同期');

        card.summaryLabel.text = showAsLeft
            ? `${primary.leftPct}% left (${primary.usedPct}%使用)`
            : `${primary.usedPct}% 使用済み (${primary.leftPct}% left)`;
        this._setStatusClasses(card.summaryLabel, statusClass);

        const barPct = showAsLeft ? primary.leftPct : primary.usedPct;
        const ratio = Math.max(0, Math.min(1, barPct / 100));
        const fillPx = barPct > 0 ? Math.max(4, Math.round(GAUGE_WIDTH_PX * ratio)) : 0;
        card.gaugeFill.style = `width: ${fillPx}px;`;
        this._setStatusClasses(card.gaugeFill, statusClass);

        for (const win of WINDOW_DEFS) {
            const st = this._resolveWindowState(providerData, capsUsd, win.key, nowSec);
            const pctLabel = showAsLeft ? `${st.leftPct}% left` : `${st.usedPct}% 使用済み`;
            let line;

            if (win.key === '5h' || win.key === '7d') {
                const rem = formatRemainingDuration(st.resetAt, nowSec);
                const remStr = rem
                    ? ` · 残り ${rem}`
                    : (win.key === '5h' ? ' · 待機中' : '');
                const costPart = st.isOfficial
                    ? (st.costUsd >= 0.01 ? ` (ログ分 ${formatCost(st.costUsd)})` : '')
                    : ` (${formatCost(st.costUsd)} / ${formatCost(st.capUsd)})`;
                line = `${win.label}: ${pctLabel}${costPart}${remStr}`;
            } else {
                line = `${win.label}: ${formatCost(st.costUsd)} / ${formatCost(st.capUsd)} · ${formatCount(st.bucket?.turns || 0)}回`;
            }

            const lbl = card.windowLines[win.key];
            lbl.text = line;
            if (win.key === primaryWindow)
                lbl.add_style_class_name('ai-usage-window-active');
            else
                lbl.remove_style_class_name('ai-usage-window-active');
        }

        if (card.otherPoolLabel) {
            const off5 = otherData?.official?.['5h'];
            const off7 = otherData?.official?.['7d'];
            const other5hLeft = typeof off5?.remaining_percentage === 'number'
                ? Math.max(0, Math.min(100, Math.round(off5.remaining_percentage)))
                : Math.max(0, Math.min(100, 100 - Math.round(((otherData?.['5h']?.cost_usd || 0) / 20.0) * 100)));
            const other7dLeft = typeof off7?.remaining_percentage === 'number'
                ? Math.max(0, Math.min(100, Math.round(off7.remaining_percentage)))
                : Math.max(0, Math.min(100, 100 - Math.round(((otherData?.['7d']?.cost_usd || 0) / 85.0) * 100)));
            card.otherPoolLabel.text =
                `Claude/GPT枠: 5h ${other5hLeft}% left · Weekly ${other7dLeft}% left`;
        }

        const winShort = WINDOW_DEFS.find(w => w.key === primaryWindow)?.shortLabel ?? primaryWindow;
        const outTok = primary.bucket?.output || 0;
        const newInTok = (primary.bucket?.input || 0) + (primary.bucket?.cache_create || 0);
        const cacheReadTok = primary.bucket?.cache_read || 0;
        card.breakdownLabel.text =
            `内訳(${winShort}): 出力 ${formatTokens(outTok)} · 新規入力 ${formatTokens(newInTok)} · Cache読込 ${formatTokens(cacheReadTok)}`;
    }

    _updateVisibility(showClaude, showAgy, showCodex) {
        const anyShown = showClaude || showAgy || showCodex;

        this._claudePill.box.visible = showClaude;
        this._divCA.visible = showClaude && (showAgy || showCodex);
        this._agyPill.box.visible = showAgy;
        this._divAX.visible = showAgy && showCodex;
        this._codexPill.box.visible = showCodex;
        this._emptyPanelLabel.visible = !anyShown;

        this._claudeCard.item.visible = showClaude;
        this._sepCA.visible = showClaude && (showAgy || showCodex);
        this._agyCard.item.visible = showAgy;
        this._sepAX.visible = showAgy && showCodex;
        this._codexCard.item.visible = showCodex;
        this._emptyMenuItem.visible = !anyShown;
    }

    _render() {
        const showClaude = this._settings.get_boolean('show-claude');
        const showAgy = this._settings.get_boolean('show-antigravity');
        const showCodex = this._settings.get_boolean('show-codex');
        const primaryWindow = this._settings.get_string('primary-window');
        const panelFormat = this._settings.get_string('panel-format');
        const percentMode = this._settings.get_string('percent-mode');

        this._updateVisibility(showClaude, showAgy, showCodex);

        for (const win of WINDOW_DEFS) {
            const btn = this._windowButtons[win.key];
            if (win.key === primaryWindow)
                btn.add_style_class_name('ai-usage-pill-active');
            else
                btn.remove_style_class_name('ai-usage-pill-active');
        }

        if (percentMode === 'used')
            this._subtitleLabel.text = 'すべて「使用済み%」で統一表示中';
        else if (percentMode === 'left')
            this._subtitleLabel.text = 'すべて「残り%」で統一表示中';
        else
            this._subtitleLabel.text = 'Claude/Codex=使用済み% · Antigravity=残り%';

        if (!this._lastData)
            return;

        const nowSec = Math.floor(Date.now() / 1000);

        if (showClaude) {
            const claudeCaps = this._getCapsUsd('claude');
            const claudeShowLeft = this._showAsLeft('claude', percentMode);
            const claudeState = this._resolveWindowState(this._lastData.claude, claudeCaps, primaryWindow, nowSec);
            this._setStatusClasses(this._claudePill.dot, getStatusClass(claudeState.usedPct));
            this._claudePill.label.text = this._formatPanelText('C', claudeState, panelFormat, claudeShowLeft);
            this._renderUsedStyleCard(
                this._claudeCard,
                this._lastData.claude,
                claudeCaps,
                primaryWindow,
                claudeShowLeft,
                nowSec,
                true
            );
        }

        if (showAgy) {
            const agyCaps = this._getCapsUsd('agy');
            const agyShowLeft = this._showAsLeft('antigravity', percentMode);
            const agyState = this._resolveWindowState(this._lastData.antigravity, agyCaps, primaryWindow, nowSec);
            this._setStatusClasses(this._agyPill.dot, getStatusClass(agyState.usedPct));
            this._agyPill.label.text = this._formatPanelText('A', agyState, panelFormat, agyShowLeft);
            this._renderAgyCard(
                this._agyCard,
                this._lastData.antigravity,
                this._lastData.antigravity_other,
                agyCaps,
                primaryWindow,
                agyShowLeft,
                nowSec
            );
        }

        if (showCodex) {
            const codexCaps = this._getCapsUsd('codex');
            const codexShowLeft = this._showAsLeft('codex', percentMode);
            const codexState = this._resolveWindowState(this._lastData.codex, codexCaps, primaryWindow, nowSec);
            this._setStatusClasses(this._codexPill.dot, getStatusClass(codexState.usedPct));
            this._codexPill.label.text = this._formatPanelText('X', codexState, panelFormat, codexShowLeft);
            this._renderUsedStyleCard(
                this._codexCard,
                this._lastData.codex,
                codexCaps,
                primaryWindow,
                codexShowLeft,
                nowSec,
                false
            );
        }

        this._refreshItem.label.text = `↻ 今すぐ更新 (最終: ${formatTimeHMS(this._lastData.updated_at)})`;
    }

    destroy() {
        if (this._timerId) {
            GLib.Source.remove(this._timerId);
            this._timerId = 0;
        }
        if (this._debounceTimerId) {
            GLib.Source.remove(this._debounceTimerId);
            this._debounceTimerId = 0;
        }
        if (this._planMonitor) {
            if (this._planMonitorId) {
                this._planMonitor.disconnect(this._planMonitorId);
                this._planMonitorId = 0;
            }
            this._planMonitor.cancel();
            this._planMonitor = null;
        }
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._menuOpenId && this.menu) {
            this.menu.disconnect(this._menuOpenId);
            this._menuOpenId = 0;
        }
        for (const id of this._settingsChangedIds)
            this._settings.disconnect(id);
        this._settingsChangedIds = [];
        this._settings = null;
        this._extension = null;
        super.destroy();
    }
});

export default class AIUsageExtension extends Extension {
    enable() {
        this._indicator = new AIUsageIndicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator, 1, 'right');
    }

    disable() {
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }
}
