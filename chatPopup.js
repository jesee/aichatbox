import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import { markdownToPango } from './markdown.js';
import {
    PROTOCOLS,
    PROVIDERS,
    formatShortcutLabel,
    getActiveConfig,
    getProviderPreset,
    saveActiveConfig,
    switchProvider,
} from './providers.js';

const DEFAULT_SHORTCUT = '<Super><Alt>z';
const IGNORED_MODIFIER_KEYS = new Set([
    Clutter.KEY_Shift_L, Clutter.KEY_Shift_R,
    Clutter.KEY_Control_L, Clutter.KEY_Control_R,
    Clutter.KEY_Alt_L, Clutter.KEY_Alt_R,
    Clutter.KEY_Meta_L, Clutter.KEY_Meta_R,
    Clutter.KEY_Super_L, Clutter.KEY_Super_R,
    Clutter.KEY_Hyper_L, Clutter.KEY_Hyper_R,
    Clutter.KEY_Caps_Lock, Clutter.KEY_Num_Lock,
    Clutter.KEY_Scroll_Lock,
]);

function buildAccelerator(keyval, state) {
    let mods = '';
    if (state & Clutter.ModifierType.CONTROL_MASK)
        mods += '<Control>';
    if (state & Clutter.ModifierType.MOD1_MASK)
        mods += '<Alt>';
    if (state & (Clutter.ModifierType.SUPER_MASK | Clutter.ModifierType.MOD4_MASK))
        mods += '<Super>';
    if (state & Clutter.ModifierType.SHIFT_MASK)
        mods += '<Shift>';
    if (!mods)
        return null;
    // Require at least one primary modifier (not Shift alone)
    if (mods === '<Shift>')
        return null;
    const keyName = Clutter.keyval_name(keyval);
    if (!keyName)
        return null;
    const normalizedKey = keyName.length === 1 ? keyName.toLowerCase() : keyName;
    return `${mods}${normalizedKey}`;
}

function makeSelectableLabel(text, styleClass) {
    const label = new St.Label({
        text: text || '',
        style_class: styleClass,
        reactive: true,
        x_expand: false,
    });
    const ct = label.clutter_text;
    ct.line_wrap = true;
    ct.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
    ct.ellipsize = Pango.EllipsizeMode.NONE;
    ct.selectable = true;
    ct.reactive = true;
    ct.selection_color = new Clutter.Color({ red: 53, green: 132, blue: 228, alpha: 255 });
    ct.selected_text_color = new Clutter.Color({ red: 255, green: 255, blue: 255, alpha: 255 });

    ct.connect('button-press-event', () => {
        ct.grab_key_focus();
        return Clutter.EVENT_PROPAGATE;
    });
    ct.connect('key-press-event', (_actor, event) => {
        const state = event.get_state();
        if (!(state & Clutter.ModifierType.CONTROL_MASK))
            return Clutter.EVENT_PROPAGATE;
        const sym = event.get_key_symbol();
        if (sym !== Clutter.KEY_c && sym !== Clutter.KEY_C)
            return Clutter.EVENT_PROPAGATE;
        const selected = ct.get_selection();
        if (!selected)
            return Clutter.EVENT_PROPAGATE;
        St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, selected);
        return Clutter.EVENT_STOP;
    });
    return label;
}

export class ChatPopup {
    constructor(settings, aiClient, openPrefsCallback) {
        this._settings = settings;
        this._aiClient = aiClient;
        this._openPrefs = openPrefsCallback;

        this._overlay = null;
        this._card = null;
        this._header = null;
        this._settingsBox = null;
        this._maxBubbleTextW = 380;
        this._bubbleLabels = [];
        this._headerButtons = [];
        this._drag = null;
        this._customPos = null;
        this._lastMonitorIndex = -1;
        this._grab = null;
        this._isOpen = false;
        this._activeView = 'chat';

        this._messages = [];
        this._isStreaming = false;
        this._chatCancellable = null;
        this._modelsCancellable = null;

        this._scrollTimerId = null;
        this._streamFlushId = null;
        this._pendingStreamText = null;
        this._activeAssistantLabel = null;
        this._activeAssistantBubble = null;
        this._focusTimerId = null;

        this._capturingShortcut = false;
        this._captureHandlerId = null;
        this._settingsViewBuilt = false;

        this._settingsSignalIds = [
            this._settings.connect('changed::provider-id', () => this._refreshHeaderModel()),
            this._settings.connect('changed::model-id', () => this._refreshHeaderModel()),
            this._settings.connect('changed::toggle-shortcut', () => this._refreshShortcutButton()),
            this._settings.connect('changed::show-indicator', () => this._refreshIndicatorToggle()),
        ];
    }

    get isOpen() {
        return this._isOpen;
    }

    toggle() {
        if (this._isOpen)
            this.close();
        else
            this.open();
    }

    open() {
        if (this._isOpen)
            return;

        if (!this._overlay)
            this._buildBaseUI();

        this._applyCardDimensions();
        this._refreshHeaderModel();
        if (this._settingsViewBuilt && this._activeView === 'settings')
            this._syncSettingsFields();

        const uiGroup = Main.layoutManager.uiGroup;
        const kb = Main.layoutManager.keyboardBox;
        if (!this._overlay.get_parent()) {
            if (kb && kb.get_parent() === uiGroup)
                uiGroup.insert_child_below(this._overlay, kb);
            else
                uiGroup.add_child(this._overlay);
        } else if (kb && kb.get_parent() === uiGroup) {
            uiGroup.set_child_below_sibling(this._overlay, kb);
        }

        this._overlay.show();
        this._grab = Main.pushModal(this._overlay, { actionMode: Shell.ActionMode.POPUP });
        this._isOpen = true;

        this._scheduleFocusInput();
    }

    close() {
        if (!this._isOpen)
            return;

        this._stopShortcutCapture();
        this._drag = null;
        this._clearTimer('_focusTimerId');
        this._clearTimer('_scrollTimerId');

        if (this._grab) {
            Main.popModal(this._grab);
            this._grab = null;
        }
        if (this._overlay)
            this._overlay.hide();

        this._isOpen = false;
    }

    destroy() {
        this._cancelStream();
        this._cancelModelsFetch();
        this.close();

        this._clearTimer('_streamFlushId');
        this._clearTimer('_scrollTimerId');
        this._clearTimer('_focusTimerId');

        for (const id of this._settingsSignalIds)
            this._settings.disconnect(id);
        this._settingsSignalIds = [];

        if (this._overlay) {
            if (this._overlay.get_parent())
                this._overlay.get_parent().remove_child(this._overlay);
            this._overlay.destroy();
            this._overlay = null;
        }
        this._card = null;
        this._header = null;
        this._settingsBox = null;
        this._bubbleLabels = [];
        this._headerButtons = [];
        this._drag = null;
        this._customPos = null;
        this._messages = [];
    }

    _clearTimer(prop) {
        if (this[prop]) {
            GLib.source_remove(this[prop]);
            this[prop] = null;
        }
    }

    _scheduleFocusInput() {
        this._clearTimer('_focusTimerId');
        this._focusTimerId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._focusTimerId = null;
            if (this._isOpen && this._activeView === 'chat' && this._inputEntry)
                this._inputEntry.clutter_text.grab_key_focus();
            return GLib.SOURCE_REMOVE;
        });
    }

    _applyCardDimensions() {
        if (!this._overlay || !this._card)
            return;
        const monitor = Main.layoutManager.currentMonitor || Main.layoutManager.primaryMonitor;
        const monitorIndex = monitor.index ?? 0;
        if (this._lastMonitorIndex !== monitorIndex) {
            this._customPos = null;
            this._lastMonitorIndex = monitorIndex;
        }

        this._overlay.set_position(monitor.x, monitor.y);
        this._overlay.set_size(monitor.width, monitor.height);

        const prefW = this._settings.get_int('popup-width') || 520;
        const prefH = this._settings.get_int('popup-height') || 600;
        const w = Math.max(360, Math.min(prefW, monitor.width - 40));
        const h = Math.max(320, Math.min(prefH, monitor.height - 60));

        this._card.set_size(w, h);
        const contentW = Math.max(280, w - 44);
        this._maxBubbleTextW = Math.max(180, contentW - 64);
        if (this._msgList)
            this._msgList.set_width(contentW);
        if (this._settingsBox)
            this._settingsBox.set_width(contentW);
        for (const item of this._bubbleLabels) {
            if (item.label?.get_parent())
                this._fitBubbleLabelWidth(item.label);
        }

        const pos = this._customPos
            ? this._clampCardPosition(this._customPos.x, this._customPos.y, w, h, monitor.width, monitor.height)
            : {
                x: Math.round((monitor.width - w) / 2),
                y: Math.round((monitor.height - h) / 2),
            };
        this._card.set_position(pos.x, pos.y);
    }

    _clampCardPosition(x, y, w, h, areaW, areaH) {
        const keepX = Math.min(80, Math.round(w / 2));
        const nx = Math.min(Math.max(x, -w + keepX), areaW - keepX);
        const ny = Math.min(Math.max(y, 0), Math.max(0, areaH - 44));
        return { x: Math.round(nx), y: Math.round(ny) };
    }

    _isPointInHeaderButtons(px, py) {
        for (const btn of this._headerButtons) {
            if (!btn || !btn.visible)
                continue;
            const [bx, by] = btn.get_transformed_position();
            const [bw, bh] = btn.get_transformed_size();
            if (px >= bx && px <= bx + bw && py >= by && py <= by + bh)
                return true;
        }
        return false;
    }

    _onDragCapturedEvent(event) {
        if (this._capturingShortcut || !this._isOpen || !this._card || !this._header)
            return Clutter.EVENT_PROPAGATE;

        const type = event.type();
        if (type === Clutter.EventType.BUTTON_PRESS) {
            if (event.get_button() !== Clutter.BUTTON_PRIMARY)
                return Clutter.EVENT_PROPAGATE;
            const [px, py] = event.get_coords();
            const [hx, hy] = this._header.get_transformed_position();
            const [hw, hh] = this._header.get_transformed_size();
            const inHeader = px >= hx && px <= hx + hw && py >= hy && py <= hy + hh;
            if (!inHeader || this._isPointInHeaderButtons(px, py))
                return Clutter.EVENT_PROPAGATE;

            const [ax, ay] = this._card.get_position();
            this._drag = { ax, ay, px, py, moved: false };
            return Clutter.EVENT_PROPAGATE;
        }

        if (!this._drag)
            return Clutter.EVENT_PROPAGATE;

        if (type === Clutter.EventType.MOTION) {
            const [px, py] = event.get_coords();
            if (!this._drag.moved) {
                if (Math.abs(px - this._drag.px) < 3 && Math.abs(py - this._drag.py) < 3)
                    return Clutter.EVENT_PROPAGATE;
                this._drag.moved = true;
            }
            const [ow, oh] = this._overlay.get_size();
            const [cw, ch] = this._card.get_size();
            const rawX = this._drag.ax + (px - this._drag.px);
            const rawY = this._drag.ay + (py - this._drag.py);
            const clamped = this._clampCardPosition(rawX, rawY, cw, ch, ow, oh);
            this._card.set_position(clamped.x, clamped.y);
            this._customPos = clamped;
            return Clutter.EVENT_STOP;
        }

        if (type === Clutter.EventType.BUTTON_RELEASE) {
            const wasMoved = this._drag.moved;
            this._drag = null;
            return wasMoved ? Clutter.EVENT_STOP : Clutter.EVENT_PROPAGATE;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    _buildBaseUI() {
        this._overlay = new St.Widget({
            style_class: 'ai-chatbox-overlay',
            reactive: true,
            visible: false,
            layout_manager: new Clutter.FixedLayout(),
        });

        this._overlay.connect('captured-event', (_actor, event) => this._onDragCapturedEvent(event));

        this._overlay.connect('button-press-event', (_actor, event) => {
            if (!this._card)
                return Clutter.EVENT_PROPAGATE;
            const [ex, ey] = event.get_coords();
            const [cx, cy] = this._card.get_transformed_position();
            const [cw, ch] = this._card.get_transformed_size();
            const inside = ex >= cx && ex <= cx + cw && ey >= cy && ey <= cy + ch;
            if (!inside) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._overlay.connect('key-press-event', (_actor, event) => {
            if (this._capturingShortcut)
                return Clutter.EVENT_PROPAGATE;
            if (event.get_key_symbol() === Clutter.KEY_Escape) {
                if (this._activeView === 'settings')
                    this._switchView('chat');
                else
                    this.close();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });

        this._card = new St.BoxLayout({
            vertical: true,
            style_class: 'ai-chatbox-card',
            reactive: true,
            clip_to_allocation: true,
        });
        this._overlay.add_child(this._card);

        this._buildHeader();
        this._buildChatView();
    }

    _buildHeader() {
        const header = new St.BoxLayout({
            style_class: 'ai-chatbox-header',
            reactive: true,
            x_expand: true,
        });
        this._header = header;

        const titleBtn = new St.Button({
            style_class: 'ai-chatbox-model-pill',
            can_focus: true,
            track_hover: true,
            x_expand: false,
        });
        const titleRow = new St.BoxLayout({ style_class: 'ai-chatbox-row-gap' });
        titleRow.add_child(new St.Icon({
            icon_name: 'chat-message-new-symbolic',
            icon_size: 14,
            style_class: 'ai-chatbox-accent-icon',
        }));
        this._headerModelLabel = new St.Label({
            text: 'AI Chatbox',
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'ai-chatbox-model-label',
        });
        titleRow.add_child(this._headerModelLabel);
        titleBtn.set_child(titleRow);
        titleBtn.connect('clicked', () => {
            this._switchView(this._activeView === 'settings' ? 'chat' : 'settings');
        });
        header.add_child(titleBtn);

        header.add_child(new St.Widget({ x_expand: true, reactive: true }));

        this._newChatBtn = new St.Button({
            style_class: 'ai-chatbox-header-btn',
            can_focus: false,
            track_hover: true,
        });
        const newChatBox = new St.BoxLayout({ style_class: 'ai-chatbox-row-gap' });
        newChatBox.add_child(new St.Icon({ icon_name: 'list-add-symbolic', icon_size: 14 }));
        newChatBox.add_child(new St.Label({
            text: '新对话',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._newChatBtn.set_child(newChatBox);
        this._newChatBtn.connect('clicked', () => this._newChat());
        header.add_child(this._newChatBtn);

        this._settingsBtn = new St.Button({
            style_class: 'ai-chatbox-icon-btn',
            can_focus: true,
            track_hover: true,
        });
        this._settingsBtn.set_child(new St.Icon({
            icon_name: 'emblem-system-symbolic',
            icon_size: 15,
        }));
        this._settingsBtn.connect('clicked', () => {
            this._switchView(this._activeView === 'settings' ? 'chat' : 'settings');
        });
        header.add_child(this._settingsBtn);

        const closeBtn = new St.Button({
            style_class: 'ai-chatbox-icon-btn',
            can_focus: true,
            track_hover: true,
        });
        closeBtn.set_child(new St.Icon({
            icon_name: 'window-close-symbolic',
            icon_size: 15,
        }));
        closeBtn.connect('clicked', () => this.close());
        header.add_child(closeBtn);

        this._headerButtons = [titleBtn, this._newChatBtn, this._settingsBtn, closeBtn];
        this._card.add_child(header);
    }

    _buildChatView() {
        this._chatContainer = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            y_expand: true,
            style_class: 'ai-chatbox-body',
        });

        this._msgScroll = new St.ScrollView({
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
            y_expand: true,
            clip_to_allocation: true,
            style_class: 'ai-chatbox-scroll',
        });
        this._msgScroll.vadjustment.connect('notify::value', () => {
            this._card?.queue_redraw();
        });

        this._msgList = new St.BoxLayout({
            vertical: true,
            x_expand: false,
            style_class: 'ai-chatbox-messages',
        });
        this._msgScroll.add_child(this._msgList);
        this._chatContainer.add_child(this._msgScroll);

        this._renderEmptyState();

        // Bottom input bar
        const inputWrap = new St.BoxLayout({
            style_class: 'ai-chatbox-input-wrap',
            x_expand: true,
        });

        this._inputEntry = new St.Entry({
            hint_text: '输入问题… (Enter 发送，Shift+Enter 换行)',
            style_class: 'ai-chatbox-input',
            can_focus: true,
            reactive: true,
            x_expand: true,
        });
        this._inputEntry.connect('button-press-event', () => {
            this._inputEntry.clutter_text.grab_key_focus();
            return Clutter.EVENT_PROPAGATE;
        });
        const ct = this._inputEntry.clutter_text;
        ct.single_line_mode = false;
        ct.line_wrap = true;
        ct.line_wrap_mode = Pango.WrapMode.WORD_CHAR;
        ct.editable = true;
        ct.reactive = true;
        ct.selectable = true;
        ct.connect('button-press-event', () => {
            ct.grab_key_focus();
            return Clutter.EVENT_PROPAGATE;
        });
        ct.connect('key-press-event', (_actor, event) => {
            const sym = event.get_key_symbol();
            if (sym !== Clutter.KEY_Return && sym !== Clutter.KEY_KP_Enter)
                return Clutter.EVENT_PROPAGATE;

            const state = event.get_state();
            if (state & (Clutter.ModifierType.SHIFT_MASK | Clutter.ModifierType.CONTROL_MASK)) {
                ct.delete_selection();
                ct.insert_text('\n', ct.get_cursor_position());
                return Clutter.EVENT_STOP;
            }
            this._onSendOrStop();
            return Clutter.EVENT_STOP;
        });
        inputWrap.add_child(this._inputEntry);

        this._sendBtn = new St.Button({
            style_class: 'ai-chatbox-send-btn',
            can_focus: false,
            track_hover: true,
            y_align: Clutter.ActorAlign.END,
        });
        this._sendIcon = new St.Icon({
            icon_name: 'go-up-symbolic',
            icon_size: 16,
        });
        this._sendBtn.set_child(this._sendIcon);
        this._sendBtn.connect('clicked', () => this._onSendOrStop());
        inputWrap.add_child(this._sendBtn);

        this._chatContainer.add_child(inputWrap);
        this._card.add_child(this._chatContainer);
    }

    _renderEmptyState() {
        this._msgList.destroy_all_children();
        const cfg = getActiveConfig(this._settings);
        const preset = getProviderPreset(cfg.providerId);
        const box = new St.BoxLayout({
            vertical: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
            y_expand: true,
            style_class: 'ai-chatbox-empty',
        });
        box.add_child(new St.Label({
            text: cfg.apiKey || !preset.requiresKey
                ? `当前模型：${preset.name} / ${cfg.modelId || '未选择模型'}`
                : '尚未配置 API Key，点击右上角 ⚙ 设置',
            style_class: 'ai-chatbox-empty-title',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        const shortcut = this._settings.get_strv('toggle-shortcut')[0] || DEFAULT_SHORTCUT;
        box.add_child(new St.Label({
            text: `${formatShortcutLabel(shortcut)} 唤出/收起 · Enter 发送 · Esc 关闭`,
            style_class: 'ai-chatbox-empty-hint',
            x_align: Clutter.ActorAlign.CENTER,
        }));
        this._emptyBox = box;
        this._msgList.add_child(box);
    }

    _refreshHeaderModel() {
        if (!this._headerModelLabel)
            return;
        const cfg = getActiveConfig(this._settings);
        const preset = getProviderPreset(cfg.providerId);
        const modelText = cfg.modelId ? cfg.modelId : '未设置模型';
        this._headerModelLabel.set_text(`${preset.name} · ${modelText}`);
        if (this._messages.length === 0 && this._msgList)
            this._renderEmptyState();
    }

    _switchView(viewName) {
        if (this._activeView === viewName)
            return;
        this._stopShortcutCapture();
        this._activeView = viewName;

        if (viewName === 'settings') {
            if (!this._settingsViewBuilt)
                this._buildSettingsView();
            this._syncSettingsFields();
            this._chatContainer.hide();
            this._settingsScroll.show();
            this._settingsBtn.add_style_pseudo_class('checked');
        } else {
            if (this._settingsScroll)
                this._settingsScroll.hide();
            this._chatContainer.show();
            this._settingsBtn.remove_style_pseudo_class('checked');
            this._scheduleFocusInput();
        }
    }

    _newChat() {
        this._cancelStream();
        this._messages = [];
        this._bubbleLabels = [];
        this._activeAssistantLabel = null;
        this._activeAssistantBubble = null;
        this._renderEmptyState();
        if (this._activeView !== 'chat')
            this._switchView('chat');
        else
            this._scheduleFocusInput();
    }

    _fitBubbleLabelWidth(label) {
        if (!label)
            return;
        const maxTextW = this._maxBubbleTextW || 380;
        const [, natW] = label.clutter_text.get_preferred_width(-1);
        if (natW > maxTextW)
            label.set_width(maxTextW);
        else
            label.set_width(-1);
    }

    _setBubbleContent(label, text, isMarkdown) {
        if (!label)
            return;
        const raw = text || '';
        label._rawText = raw;
        if (isMarkdown) {
            try {
                label.clutter_text.set_markup(markdownToPango(raw));
            } catch {
                label.clutter_text.set_text(raw);
            }
        } else {
            label.clutter_text.set_text(raw);
        }
        this._fitBubbleLabelWidth(label);
        label.queue_relayout();
        this._msgList?.queue_relayout();
    }

    _appendMessageBubble(role, text) {
        if (this._emptyBox && this._emptyBox.get_parent()) {
            this._msgList.remove_child(this._emptyBox);
            this._emptyBox.destroy();
            this._emptyBox = null;
        }

        const isUser = role === 'user';
        const row = new St.BoxLayout({
            vertical: false,
            x_expand: true,
            style_class: 'ai-chatbox-msg-row',
        });

        const bubble = new St.BoxLayout({
            vertical: true,
            style_class: isUser ? 'ai-chatbox-bubble-user' : 'ai-chatbox-bubble-ai',
        });

        const label = makeSelectableLabel('', 'ai-chatbox-msg-text');
        bubble.add_child(label);
        this._setBubbleContent(label, text, !isUser);
        this._bubbleLabels.push({ label });

        if (!isUser) {
            const footer = new St.BoxLayout({
                x_expand: true,
                x_align: Clutter.ActorAlign.END,
                style_class: 'ai-chatbox-bubble-footer',
            });
            const copyBtn = new St.Button({
                style_class: 'ai-chatbox-mini-btn',
                can_focus: false,
                track_hover: true,
            });
            const copyLabel = new St.Label({ text: '复制' });
            copyBtn.set_child(copyLabel);
            copyBtn.connect('clicked', () => {
                const content = label._rawText || label.get_text();
                if (content) {
                    St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, content);
                    copyLabel.set_text('已复制');
                    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1200, () => {
                        if (copyLabel.get_parent())
                            copyLabel.set_text('复制');
                        return GLib.SOURCE_REMOVE;
                    });
                }
            });
            footer.add_child(copyBtn);
            bubble.add_child(footer);
        }

        if (isUser) {
            row.add_child(new St.Widget({ x_expand: true }));
            row.add_child(bubble);
        } else {
            row.add_child(bubble);
            row.add_child(new St.Widget({ x_expand: true }));
        }
        this._msgList.add_child(row);
        this._scheduleScrollBottom();
        return { bubble, label };
    }

    _scheduleScrollBottom() {
        if (this._scrollTimerId)
            return;
        this._scrollTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 30, () => {
            this._scrollTimerId = null;
            if (!this._msgScroll)
                return GLib.SOURCE_REMOVE;
            const vadj = this._msgScroll.vadjustment;
            if (vadj)
                vadj.value = Math.max(0, vadj.upper - vadj.page_size);
            this._card?.queue_redraw();
            return GLib.SOURCE_REMOVE;
        });
    }

    _setStreamingUI(streaming) {
        this._isStreaming = streaming;
        if (this._sendIcon)
            this._sendIcon.icon_name = streaming ? 'process-stop-symbolic' : 'go-up-symbolic';
        if (streaming)
            this._sendBtn.add_style_class_name('ai-chatbox-send-stop');
        else
            this._sendBtn.remove_style_class_name('ai-chatbox-send-stop');
    }

    _cancelStream() {
        this._clearTimer('_streamFlushId');
        this._pendingStreamText = null;
        if (this._chatCancellable) {
            this._chatCancellable.cancel();
            this._chatCancellable = null;
        }
        if (this._isStreaming)
            this._setStreamingUI(false);
    }

    _onSendOrStop() {
        if (this._isStreaming) {
            this._cancelStream();
            if (this._activeAssistantLabel) {
                const partial = this._activeAssistantLabel._rawText || this._activeAssistantLabel.get_text();
                if (partial && partial !== '思考中…') {
                    this._setBubbleContent(this._activeAssistantLabel, partial, true);
                    this._messages.push({ role: 'assistant', content: partial });
                } else {
                    this._setBubbleContent(this._activeAssistantLabel, '（已停止生成）', false);
                }
            }
            this._activeAssistantLabel = null;
            this._activeAssistantBubble = null;
            return;
        }

        const prompt = (this._inputEntry.get_text() || '').trim();
        if (!prompt)
            return;

        const cfg = getActiveConfig(this._settings);
        const preset = getProviderPreset(cfg.providerId);
        if (!cfg.baseUrl.trim()) {
            this._appendMessageBubble('assistant', '请先在设置中填写 API 地址。');
            return;
        }
        if (preset.requiresKey && !cfg.apiKey.trim()) {
            this._appendMessageBubble('assistant', `请先在设置中填写 ${preset.name} 的 API Key。`);
            return;
        }
        if (!cfg.modelId.trim()) {
            this._appendMessageBubble('assistant', '请先在设置中选择或填写模型 ID。');
            return;
        }

        this._inputEntry.set_text('');
        this._inputEntry.clutter_text.grab_key_focus();
        this._messages.push({ role: 'user', content: prompt });
        this._appendMessageBubble('user', prompt);

        const aiBubble = this._appendMessageBubble('assistant', '思考中…');
        this._activeAssistantLabel = aiBubble.label;
        this._activeAssistantBubble = aiBubble.bubble;
        this._setStreamingUI(true);

        const cancellable = new Gio.Cancellable();
        this._chatCancellable = cancellable;

        let streamed = '';
        const flushStreamText = () => {
            this._streamFlushId = null;
            if (this._activeAssistantLabel && this._pendingStreamText !== null) {
                this._setBubbleContent(this._activeAssistantLabel, this._pendingStreamText, true);
                this._scheduleScrollBottom();
            }
            return GLib.SOURCE_REMOVE;
        };

        const systemPrompt = this._settings.get_string('system-prompt') || '';
        this._aiClient.streamChat(
            cfg,
            this._messages,
            systemPrompt,
            {
                onDelta: delta => {
                    if (cancellable.is_cancelled())
                        return;
                    streamed += delta;
                    this._pendingStreamText = streamed;
                    if (!this._streamFlushId)
                        this._streamFlushId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, flushStreamText);
                },
                onDone: fullText => {
                    if (cancellable.is_cancelled())
                        return;
                    this._clearTimer('_streamFlushId');
                    this._pendingStreamText = null;
                    this._chatCancellable = null;
                    this._setStreamingUI(false);

                    const finalContent = fullText || streamed || '（空响应）';
                    if (this._activeAssistantLabel)
                        this._setBubbleContent(this._activeAssistantLabel, finalContent, true);
                    this._messages.push({ role: 'assistant', content: finalContent });
                    this._activeAssistantLabel = null;
                    this._activeAssistantBubble = null;
                    this._scheduleScrollBottom();
                },
                onError: errMsg => {
                    if (cancellable.is_cancelled())
                        return;
                    this._clearTimer('_streamFlushId');
                    this._pendingStreamText = null;
                    this._chatCancellable = null;
                    this._setStreamingUI(false);

                    if (this._activeAssistantLabel) {
                        this._setBubbleContent(this._activeAssistantLabel, `请求出错：${errMsg}`, false);
                        this._activeAssistantBubble?.add_style_class_name('ai-chatbox-bubble-error');
                    }
                    this._activeAssistantLabel = null;
                    this._activeAssistantBubble = null;
                    this._scheduleScrollBottom();
                },
            },
            cancellable
        );
    }

    // ---- Inline Settings View ("设置区") ----

    _buildSettingsView() {
        this._settingsViewBuilt = true;
        this._settingsScroll = new St.ScrollView({
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
            y_expand: true,
            visible: false,
            clip_to_allocation: true,
            style_class: 'ai-chatbox-scroll',
        });
        this._settingsScroll.vadjustment.connect('notify::value', () => {
            this._card?.queue_redraw();
        });

        const container = new St.BoxLayout({
            vertical: true,
            x_expand: false,
            style_class: 'ai-chatbox-settings-box',
        });
        this._settingsBox = container;
        if (this._card) {
            const [cw] = this._card.get_size();
            if (cw > 0)
                container.set_width(Math.max(280, cw - 44));
        }

        // 1. Shortcut section
        container.add_child(new St.Label({ text: '快捷键', style_class: 'ai-chatbox-section-title' }));
        const hkRow = new St.BoxLayout({ style_class: 'ai-chatbox-row-gap', x_expand: true });
        this._shortcutBtn = new St.Button({
            style_class: 'ai-chatbox-field-btn',
            can_focus: true,
            track_hover: true,
            x_expand: true,
        });
        this._shortcutLabel = new St.Label({
            text: '',
            x_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        });
        this._shortcutBtn.set_child(this._shortcutLabel);
        this._shortcutBtn.connect('clicked', () => this._startShortcutCapture());
        hkRow.add_child(this._shortcutBtn);

        const resetHkBtn = new St.Button({
            label: '默认',
            style_class: 'ai-chatbox-secondary-btn',
            can_focus: true,
            track_hover: true,
        });
        resetHkBtn.connect('clicked', () => {
            this._stopShortcutCapture();
            this._settings.set_strv('toggle-shortcut', [DEFAULT_SHORTCUT]);
        });
        hkRow.add_child(resetHkBtn);
        container.add_child(hkRow);

        // 2. Provider selector
        container.add_child(new St.Label({ text: 'AI 服务商 / 自定义', style_class: 'ai-chatbox-section-title' }));
        this._providerButtons = new Map();
        const perRow = 4;
        for (let i = 0; i < PROVIDERS.length; i += perRow) {
            const row = new St.BoxLayout({ style_class: 'ai-chatbox-pill-row', x_expand: true });
            for (const provider of PROVIDERS.slice(i, i + perRow)) {
                const btn = new St.Button({
                    label: provider.name.replace(/\s*\(.*?\)/, ''),
                    style_class: 'ai-chatbox-pill-btn',
                    can_focus: true,
                    track_hover: true,
                    x_expand: true,
                });
                btn.connect('clicked', () => this._onSelectProvider(provider.id));
                this._providerButtons.set(provider.id, btn);
                row.add_child(btn);
            }
            container.add_child(row);
        }

        // 3. Protocol selector (for Custom API compatibility)
        this._protocolSection = new St.BoxLayout({ vertical: true, x_expand: true });
        this._protocolSection.add_child(new St.Label({ text: 'API 协议格式', style_class: 'ai-chatbox-section-title' }));
        const protoRow = new St.BoxLayout({ style_class: 'ai-chatbox-pill-row', x_expand: true });
        this._protocolButtons = new Map();
        for (const proto of PROTOCOLS) {
            const btn = new St.Button({
                label: proto.name.split(' ')[0],
                style_class: 'ai-chatbox-pill-btn',
                can_focus: true,
                track_hover: true,
                x_expand: true,
            });
            btn.connect('clicked', () => {
                saveActiveConfig(this._settings, { protocol: proto.id });
                this._updateProtocolButtons(proto.id);
            });
            this._protocolButtons.set(proto.id, btn);
            protoRow.add_child(btn);
        }
        this._protocolSection.add_child(protoRow);
        container.add_child(this._protocolSection);

        // 4. API Base URL
        container.add_child(new St.Label({ text: 'API 地址 (Base URL)', style_class: 'ai-chatbox-section-title' }));
        this._baseUrlEntry = new St.Entry({
            hint_text: 'https://api.openai.com/v1',
            style_class: 'ai-chatbox-field-entry',
            can_focus: true,
            x_expand: true,
        });
        this._baseUrlEntry.clutter_text.connect('text-changed', () => {
            if (!this._syncingFields)
                saveActiveConfig(this._settings, { baseUrl: this._baseUrlEntry.get_text().trim() });
        });
        container.add_child(this._baseUrlEntry);

        // 5. API Key
        container.add_child(new St.Label({ text: 'API Key', style_class: 'ai-chatbox-section-title' }));
        this._apiKeyEntry = new St.PasswordEntry({
            hint_text: 'sk-...',
            style_class: 'ai-chatbox-field-entry',
            can_focus: true,
            x_expand: true,
            show_peek_icon: true,
        });
        this._apiKeyEntry.clutter_text.connect('text-changed', () => {
            if (!this._syncingFields)
                saveActiveConfig(this._settings, { apiKey: this._apiKeyEntry.get_text().trim() });
        });
        container.add_child(this._apiKeyEntry);

        // 6. Model ID + Fetch Models
        container.add_child(new St.Label({ text: '模型 ID（可获取列表选择或自定义输入）', style_class: 'ai-chatbox-section-title' }));
        const modelRow = new St.BoxLayout({ style_class: 'ai-chatbox-row-gap', x_expand: true });
        this._modelEntry = new St.Entry({
            hint_text: '如 gpt-4o-mini / claude-sonnet-4-20250514',
            style_class: 'ai-chatbox-field-entry',
            can_focus: true,
            x_expand: true,
        });
        this._modelEntry.clutter_text.connect('text-changed', () => {
            if (!this._syncingFields) {
                const val = this._modelEntry.get_text().trim();
                saveActiveConfig(this._settings, { modelId: val });
                this._highlightSelectedModel(val);
            }
        });
        modelRow.add_child(this._modelEntry);

        this._fetchModelsBtn = new St.Button({
            label: '获取模型',
            style_class: 'ai-chatbox-primary-btn',
            can_focus: true,
            track_hover: true,
        });
        this._fetchModelsBtn.connect('clicked', () => this._onFetchModels());
        modelRow.add_child(this._fetchModelsBtn);
        container.add_child(modelRow);

        this._modelsStatusLabel = new St.Label({
            text: '',
            style_class: 'ai-chatbox-status-label',
        });
        container.add_child(this._modelsStatusLabel);

        this._modelFilterEntry = new St.Entry({
            hint_text: '筛选模型…',
            style_class: 'ai-chatbox-field-entry',
            can_focus: true,
            x_expand: true,
            visible: false,
        });
        this._modelFilterEntry.clutter_text.connect('text-changed', () => {
            this._renderModelChoices(this._currentModelsCache || []);
        });
        container.add_child(this._modelFilterEntry);

        this._modelsListBox = new St.BoxLayout({
            vertical: true,
            x_expand: true,
            visible: false,
            style_class: 'ai-chatbox-models-box',
        });
        container.add_child(this._modelsListBox);

        // 7. System Prompt & Options
        container.add_child(new St.Label({ text: '系统提示词（可选）', style_class: 'ai-chatbox-section-title' }));
        this._sysPromptEntry = new St.Entry({
            hint_text: '留空则不使用系统提示词',
            style_class: 'ai-chatbox-field-entry',
            can_focus: true,
            x_expand: true,
        });
        this._sysPromptEntry.clutter_text.connect('text-changed', () => {
            if (!this._syncingFields)
                this._settings.set_string('system-prompt', this._sysPromptEntry.get_text());
        });
        container.add_child(this._sysPromptEntry);

        // Footer actions
        const footer = new St.BoxLayout({ style_class: 'ai-chatbox-settings-footer', x_expand: true });
        this._indicatorToggleBtn = new St.Button({
            style_class: 'ai-chatbox-secondary-btn',
            can_focus: true,
            track_hover: true,
        });
        this._indicatorToggleBtn.connect('clicked', () => {
            this._settings.set_boolean('show-indicator', !this._settings.get_boolean('show-indicator'));
        });
        footer.add_child(this._indicatorToggleBtn);

        const extPrefsBtn = new St.Button({
            label: '扩展设置',
            style_class: 'ai-chatbox-secondary-btn',
            can_focus: true,
            track_hover: true,
        });
        extPrefsBtn.connect('clicked', () => {
            this.close();
            if (this._openPrefs)
                this._openPrefs();
        });
        footer.add_child(extPrefsBtn);

        footer.add_child(new St.Widget({ x_expand: true }));

        const backBtn = new St.Button({
            label: '完成',
            style_class: 'ai-chatbox-primary-btn',
            can_focus: true,
            track_hover: true,
        });
        backBtn.connect('clicked', () => this._switchView('chat'));
        footer.add_child(backBtn);
        container.add_child(footer);

        this._settingsScroll.add_child(container);
        this._card.add_child(this._settingsScroll);
    }

    _syncSettingsFields() {
        if (!this._settingsViewBuilt)
            return;
        this._syncingFields = true;
        try {
            const cfg = getActiveConfig(this._settings);
            this._refreshShortcutButton();
            this._refreshIndicatorToggle();
            this._updateProviderButtons(cfg.providerId);
            this._updateProtocolButtons(cfg.protocol);
            this._protocolSection.visible = cfg.providerId === 'custom';

            this._baseUrlEntry.set_text(cfg.baseUrl);
            this._apiKeyEntry.set_text(cfg.apiKey);
            this._modelEntry.set_text(cfg.modelId);
            this._sysPromptEntry.set_text(this._settings.get_string('system-prompt') || '');

            this._currentModelsCache = cfg.models;
            this._modelFilterEntry.set_text('');
            this._renderModelChoices(cfg.models);
            this._modelsStatusLabel.set_text(
                cfg.models.length > 0 ? `已缓存 ${cfg.models.length} 个模型，点击下方选择或直接输入` : ''
            );
        } finally {
            this._syncingFields = false;
        }
    }

    _refreshShortcutButton() {
        if (!this._shortcutLabel || this._capturingShortcut)
            return;
        const shortcut = this._settings.get_strv('toggle-shortcut')[0] || '';
        this._shortcutLabel.set_text(shortcut ? `${formatShortcutLabel(shortcut)} (${shortcut})` : '未设置');
    }

    _refreshIndicatorToggle() {
        if (!this._indicatorToggleBtn)
            return;
        const shown = this._settings.get_boolean('show-indicator');
        this._indicatorToggleBtn.set_label(shown ? '顶栏图标：开' : '顶栏图标：关');
    }

    _updateProviderButtons(activeId) {
        for (const [id, btn] of this._providerButtons) {
            if (id === activeId)
                btn.add_style_pseudo_class('checked');
            else
                btn.remove_style_pseudo_class('checked');
        }
    }

    _updateProtocolButtons(activeProto) {
        for (const [id, btn] of this._protocolButtons) {
            if (id === activeProto)
                btn.add_style_pseudo_class('checked');
            else
                btn.remove_style_pseudo_class('checked');
        }
    }

    _onSelectProvider(providerId) {
        this._cancelModelsFetch();
        switchProvider(this._settings, providerId);
        this._syncSettingsFields();
    }

    _startShortcutCapture() {
        if (this._capturingShortcut) {
            this._stopShortcutCapture();
            return;
        }
        this._capturingShortcut = true;
        this._shortcutLabel.set_text('请按下新组合键（Esc 取消）…');
        this._shortcutBtn.add_style_pseudo_class('checked');

        this._captureHandlerId = this._overlay.connect('captured-event', (_actor, event) => {
            if (event.type() !== Clutter.EventType.KEY_PRESS)
                return Clutter.EVENT_PROPAGATE;

            const keyval = event.get_key_symbol();
            if (IGNORED_MODIFIER_KEYS.has(keyval))
                return Clutter.EVENT_STOP;

            const state = event.get_state();
            if (keyval === Clutter.KEY_Escape && !(state & (
                Clutter.ModifierType.CONTROL_MASK |
                Clutter.ModifierType.MOD1_MASK |
                Clutter.ModifierType.SUPER_MASK |
                Clutter.ModifierType.MOD4_MASK
            ))) {
                this._stopShortcutCapture();
                return Clutter.EVENT_STOP;
            }

            const accel = buildAccelerator(keyval, state);
            if (!accel) {
                this._shortcutLabel.set_text('请配合 Ctrl / Alt / Super 组合键');
                return Clutter.EVENT_STOP;
            }

            this._stopShortcutCapture();
            this._settings.set_strv('toggle-shortcut', [accel]);
            return Clutter.EVENT_STOP;
        });
    }

    _stopShortcutCapture() {
        if (!this._capturingShortcut)
            return;
        this._capturingShortcut = false;
        if (this._captureHandlerId && this._overlay) {
            this._overlay.disconnect(this._captureHandlerId);
            this._captureHandlerId = null;
        }
        if (this._shortcutBtn)
            this._shortcutBtn.remove_style_pseudo_class('checked');
        this._refreshShortcutButton();
    }

    _cancelModelsFetch() {
        if (this._modelsCancellable) {
            this._modelsCancellable.cancel();
            this._modelsCancellable = null;
        }
    }

    async _onFetchModels() {
        this._cancelModelsFetch();
        const cfg = getActiveConfig(this._settings);
        const cancellable = new Gio.Cancellable();
        this._modelsCancellable = cancellable;

        this._fetchModelsBtn.reactive = false;
        this._fetchModelsBtn.set_label('获取中…');
        this._modelsStatusLabel.set_text('正在获取模型列表…');

        try {
            const models = await this._aiClient.fetchModels(cfg, cancellable);
            if (cancellable.is_cancelled() || !this._settingsViewBuilt)
                return;
            saveActiveConfig(this._settings, { models });
            this._currentModelsCache = models;
            this._renderModelChoices(models);
            this._modelsStatusLabel.set_text(`已获取 ${models.length} 个模型，点击选择：`);
        } catch (err) {
            if (cancellable.is_cancelled() || !this._settingsViewBuilt)
                return;
            this._modelsStatusLabel.set_text(`获取失败：${err?.message || err}`);
        } finally {
            if (this._modelsCancellable === cancellable)
                this._modelsCancellable = null;
            if (this._fetchModelsBtn) {
                this._fetchModelsBtn.reactive = true;
                this._fetchModelsBtn.set_label('获取模型');
            }
        }
    }

    _renderModelChoices(models) {
        if (!this._modelsListBox)
            return;
        this._modelsListBox.destroy_all_children();
        this._modelChoiceButtons = new Map();

        if (!models || models.length === 0) {
            this._modelFilterEntry.visible = false;
            this._modelsListBox.visible = false;
            return;
        }

        this._modelFilterEntry.visible = models.length > 6;
        const query = (this._modelFilterEntry.get_text() || '').trim().toLowerCase();
        const filtered = query ? models.filter(m => m.toLowerCase().includes(query)) : models;
        const shown = filtered.slice(0, 24);

        const activeModel = this._modelEntry.get_text().trim();
        for (const modelId of shown) {
            const itemLabel = new St.Label({
                text: modelId,
                x_align: Clutter.ActorAlign.START,
                x_expand: true,
            });
            const btn = new St.Button({
                child: itemLabel,
                style_class: 'ai-chatbox-model-item',
                can_focus: true,
                track_hover: true,
                x_expand: true,
                x_align: Clutter.ActorAlign.FILL,
            });
            if (modelId === activeModel)
                btn.add_style_pseudo_class('checked');
            btn.connect('clicked', () => {
                this._syncingFields = true;
                try {
                    this._modelEntry.set_text(modelId);
                } finally {
                    this._syncingFields = false;
                }
                saveActiveConfig(this._settings, { modelId });
                this._highlightSelectedModel(modelId);
            });
            this._modelChoiceButtons.set(modelId, btn);
            this._modelsListBox.add_child(btn);
        }

        if (filtered.length > shown.length) {
            this._modelsListBox.add_child(new St.Label({
                text: `还有 ${filtered.length - shown.length} 个模型，请输入上方关键字筛选`,
                style_class: 'ai-chatbox-status-label',
            }));
        }

        this._modelsListBox.visible = true;
    }

    _highlightSelectedModel(activeModel) {
        if (!this._modelChoiceButtons)
            return;
        for (const [id, btn] of this._modelChoiceButtons) {
            if (id === activeModel)
                btn.add_style_pseudo_class('checked');
            else
                btn.remove_style_pseudo_class('checked');
        }
    }
}
