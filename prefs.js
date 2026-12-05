import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk';

import { ExtensionPreferences } from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import { AIClient } from './aiClient.js';
import {
    PROTOCOLS,
    PROVIDERS,
    formatShortcutLabel,
    getActiveConfig,
    saveActiveConfig,
    switchProvider,
} from './providers.js';

const DEFAULT_SHORTCUT = '<Super><Alt>z';

export default class AIChatboxPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        const aiClient = new AIClient();
        let modelsCancellable = null;
        let syncing = false;

        window.set_default_size(580, 700);
        window.connect('close-request', () => {
            if (modelsCancellable) {
                modelsCancellable.cancel();
                modelsCancellable = null;
            }
            aiClient.destroy();
            return false;
        });

        const page = new Adw.PreferencesPage({
            title: 'AI Chatbox 设置',
            icon_name: 'preferences-system-symbolic',
        });
        window.add(page);

        // 1. Shortcut Group
        const hkGroup = new Adw.PreferencesGroup({
            title: '快捷键',
            description: '默认快捷键为 Super+Alt+Z，点击按钮后直接按下组合键即可修改',
        });
        page.add(hkGroup);

        const hkRow = new Adw.ActionRow({
            title: '唤出 / 收起 AI Chatbox',
            subtitle: '按下 Esc 取消修改',
        });
        const getShortcutText = () => {
            const accel = settings.get_strv('toggle-shortcut')[0] || '';
            return accel ? `${formatShortcutLabel(accel)} (${accel})` : '未设置';
        };
        const hkBtn = new Gtk.Button({
            label: getShortcutText(),
            valign: Gtk.Align.CENTER,
        });
        const resetHkBtn = new Gtk.Button({
            label: '恢复默认',
            valign: Gtk.Align.CENTER,
            margin_start: 6,
        });
        hkRow.add_suffix(hkBtn);
        hkRow.add_suffix(resetHkBtn);
        hkGroup.add(hkRow);

        let capturing = false;
        let candidate = null;
        hkBtn.connect('clicked', () => {
            capturing = true;
            candidate = null;
            hkBtn.label = '请按下组合键…';
        });
        resetHkBtn.connect('clicked', () => {
            capturing = false;
            candidate = null;
            settings.set_strv('toggle-shortcut', [DEFAULT_SHORTCUT]);
            hkBtn.label = getShortcutText();
        });

        const keyController = new Gtk.EventControllerKey();
        keyController.set_propagation_phase(Gtk.PropagationPhase.CAPTURE);
        window.add_controller(keyController);
        keyController.connect('key-pressed', (_ctrl, keyval, _keycode, state) => {
            if (!capturing)
                return false;
            if (keyval === Gdk.KEY_Escape) {
                capturing = false;
                candidate = null;
                hkBtn.label = getShortcutText();
                return true;
            }
            const cleanState = state & Gtk.accelerator_get_default_mod_mask();
            const accel = Gtk.accelerator_name(keyval, cleanState);
            if (/^<(Control|Alt|Super|Meta|Primary)/.test(accel) &&
                !Gtk.accelerator_valid(keyval, cleanState)) {
                return true;
            }
            if (/^<(Control|Alt|Super|Meta|Primary)/.test(accel)) {
                candidate = accel;
                hkBtn.label = `${formatShortcutLabel(accel)}（松开确认）`;
                return true;
            }
            return true;
        });
        keyController.connect('key-released', (_ctrl, keyval, _keycode, state) => {
            if (!capturing || !candidate)
                return false;
            const cleanState = state & Gtk.accelerator_get_default_mod_mask();
            const accel = Gtk.accelerator_name(keyval, cleanState);
            if (accel === candidate) {
                settings.set_strv('toggle-shortcut', [candidate]);
                hkBtn.label = getShortcutText();
                capturing = false;
                candidate = null;
                return true;
            }
            return false;
        });

        // 2. AI Model & API Group
        const apiGroup = new Adw.PreferencesGroup({
            title: 'AI 模型与接口',
            description: '支持主流大模型服务商及任意自定义 OpenAI / Anthropic / Gemini 兼容端点',
        });
        page.add(apiGroup);

        const providerRow = new Adw.ComboRow({
            title: 'AI 服务商',
            model: Gtk.StringList.new(PROVIDERS.map(p => p.name)),
        });
        apiGroup.add(providerRow);

        const protocolRow = new Adw.ComboRow({
            title: '自定义 API 协议',
            model: Gtk.StringList.new(PROTOCOLS.map(p => p.name)),
        });
        apiGroup.add(protocolRow);

        const baseUrlRow = new Adw.EntryRow({
            title: 'API 地址 (Base URL)',
        });
        apiGroup.add(baseUrlRow);

        const apiKeyRow = new Adw.PasswordEntryRow({
            title: 'API Key',
        });
        apiGroup.add(apiKeyRow);

        const modelIdRow = new Adw.EntryRow({
            title: '模型 ID（可直接输入自定义模型）',
        });
        apiGroup.add(modelIdRow);

        const fetchRow = new Adw.ActionRow({
            title: '在线模型列表',
            subtitle: '点击右侧按钮从 API 拉取可用模型',
        });
        const fetchBtn = new Gtk.Button({
            label: '获取模型列表',
            valign: Gtk.Align.CENTER,
            css_classes: ['suggested-action'],
        });
        fetchRow.add_suffix(fetchBtn);
        apiGroup.add(fetchRow);

        const modelPickerRow = new Adw.ActionRow({
            title: '从已获取列表选择模型',
        });
        const modelDropdown = new Gtk.DropDown({
            valign: Gtk.Align.CENTER,
            enable_search: true,
        });
        modelPickerRow.add_suffix(modelDropdown);
        apiGroup.add(modelPickerRow);

        const sysPromptRow = new Adw.EntryRow({
            title: '系统提示词（可选）',
        });
        apiGroup.add(sysPromptRow);

        const refreshModelDropdown = (models, activeModel) => {
            if (!models || models.length === 0) {
                modelPickerRow.visible = false;
                return;
            }
            modelPickerRow.visible = true;
            modelDropdown.model = Gtk.StringList.new(models);
            const idx = models.indexOf(activeModel);
            modelDropdown.selected = idx >= 0 ? idx : Gtk.INVALID_LIST_POSITION;
        };

        const syncFromSettings = () => {
            syncing = true;
            try {
                const cfg = getActiveConfig(settings);
                const pIdx = PROVIDERS.findIndex(p => p.id === cfg.providerId);
                providerRow.selected = pIdx >= 0 ? pIdx : 0;

                const protoIdx = PROTOCOLS.findIndex(p => p.id === cfg.protocol);
                protocolRow.selected = protoIdx >= 0 ? protoIdx : 0;
                protocolRow.visible = cfg.providerId === 'custom';

                baseUrlRow.text = cfg.baseUrl;
                apiKeyRow.text = cfg.apiKey;
                modelIdRow.text = cfg.modelId;
                sysPromptRow.text = settings.get_string('system-prompt') || '';

                refreshModelDropdown(cfg.models, cfg.modelId);
                fetchRow.subtitle = cfg.models.length > 0
                    ? `当前已缓存 ${cfg.models.length} 个模型`
                    : '点击右侧按钮从 API 拉取可用模型';
            } finally {
                syncing = false;
            }
        };

        syncFromSettings();

        providerRow.connect('notify::selected', () => {
            if (syncing)
                return;
            const provider = PROVIDERS[providerRow.selected];
            if (!provider)
                return;
            switchProvider(settings, provider.id);
            syncFromSettings();
        });

        protocolRow.connect('notify::selected', () => {
            if (syncing)
                return;
            const proto = PROTOCOLS[protocolRow.selected];
            if (proto)
                saveActiveConfig(settings, { protocol: proto.id });
        });

        baseUrlRow.connect('changed', () => {
            if (!syncing)
                saveActiveConfig(settings, { baseUrl: baseUrlRow.text.trim() });
        });

        apiKeyRow.connect('changed', () => {
            if (!syncing)
                saveActiveConfig(settings, { apiKey: apiKeyRow.text.trim() });
        });

        modelIdRow.connect('changed', () => {
            if (syncing)
                return;
            const val = modelIdRow.text.trim();
            saveActiveConfig(settings, { modelId: val });
            const models = settings.get_strv('cached-models');
            const idx = models.indexOf(val);
            syncing = true;
            modelDropdown.selected = idx >= 0 ? idx : Gtk.INVALID_LIST_POSITION;
            syncing = false;
        });

        modelDropdown.connect('notify::selected', () => {
            if (syncing)
                return;
            const item = modelDropdown.selected_item;
            const selectedModel = item ? item.get_string() : '';
            if (!selectedModel)
                return;
            syncing = true;
            modelIdRow.text = selectedModel;
            syncing = false;
            saveActiveConfig(settings, { modelId: selectedModel });
        });

        sysPromptRow.connect('changed', () => {
            if (!syncing)
                settings.set_string('system-prompt', sysPromptRow.text);
        });

        fetchBtn.connect('clicked', async () => {
            if (modelsCancellable)
                modelsCancellable.cancel();
            const cancellable = new Gio.Cancellable();
            modelsCancellable = cancellable;
            fetchBtn.sensitive = false;
            fetchBtn.label = '获取中…';
            fetchRow.subtitle = '正在请求模型列表…';

            try {
                const cfg = getActiveConfig(settings);
                const models = await aiClient.fetchModels(cfg, cancellable);
                if (cancellable.is_cancelled())
                    return;
                saveActiveConfig(settings, { models });
                syncing = true;
                refreshModelDropdown(models, cfg.modelId);
                syncing = false;
                fetchRow.subtitle = `成功获取 ${models.length} 个模型`;
            } catch (err) {
                if (!cancellable.is_cancelled())
                    fetchRow.subtitle = `获取失败：${err?.message || err}`;
            } finally {
                if (modelsCancellable === cancellable)
                    modelsCancellable = null;
                fetchBtn.sensitive = true;
                fetchBtn.label = '获取模型列表';
            }
        });

        // 3. Appearance & Window Size Group
        const uiGroup = new Adw.PreferencesGroup({ title: '界面与窗口' });
        page.add(uiGroup);

        const indicatorRow = new Adw.SwitchRow({
            title: '显示顶栏图标',
            subtitle: '左键切换 Chatbox，右键打开设置',
            active: settings.get_boolean('show-indicator'),
        });
        indicatorRow.connect('notify::active', () => {
            settings.set_boolean('show-indicator', indicatorRow.active);
        });
        uiGroup.add(indicatorRow);

        const addSpin = (title, key, lower, upper, step) => {
            const row = new Adw.SpinRow({
                title,
                adjustment: new Gtk.Adjustment({
                    lower,
                    upper,
                    step_increment: step,
                    value: settings.get_int(key),
                }),
            });
            row.connect('notify::value', () => {
                const val = Math.round(row.value);
                if (val !== settings.get_int(key))
                    settings.set_int(key, val);
            });
            uiGroup.add(row);
        };
        addSpin('窗口宽度 (px)', 'popup-width', 360, 1200, 20);
        addSpin('窗口高度 (px)', 'popup-height', 320, 1000, 20);

        const extConnIds = [
            settings.connect('changed::toggle-shortcut', () => {
                if (!capturing)
                    hkBtn.label = getShortcutText();
            }),
            settings.connect('changed::show-indicator', () => {
                const active = settings.get_boolean('show-indicator');
                if (indicatorRow.active !== active)
                    indicatorRow.active = active;
            }),
        ];
        window.connect('destroy', () => {
            for (const id of extConnIds)
                settings.disconnect(id);
        });
    }
}
