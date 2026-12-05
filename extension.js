import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';

import { AIClient } from './aiClient.js';
import { ChatPopup } from './chatPopup.js';

const KEYBINDING_NAME = 'toggle-shortcut';

export default class AIChatboxExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._aiClient = new AIClient();
        this._popup = new ChatPopup(this._settings, this._aiClient, () => this.openPreferences());
        this._indicator = null;

        this._signalIds = [
            this._settings.connect(`changed::${KEYBINDING_NAME}`, () => this._rebindShortcut()),
            this._settings.connect('changed::show-indicator', () => this._syncIndicator()),
        ];

        this._bindShortcut();
        this._syncIndicator();
    }

    disable() {
        Main.wm.removeKeybinding(KEYBINDING_NAME);

        if (this._signalIds && this._settings) {
            for (const id of this._signalIds)
                this._settings.disconnect(id);
        }
        this._signalIds = null;

        this._destroyIndicator();

        if (this._popup) {
            this._popup.destroy();
            this._popup = null;
        }
        if (this._aiClient) {
            this._aiClient.destroy();
            this._aiClient = null;
        }
        this._settings = null;
    }

    _bindShortcut() {
        Main.wm.addKeybinding(
            KEYBINDING_NAME,
            this._settings,
            Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
            Shell.ActionMode.ALL,
            () => {
                if (this._popup)
                    this._popup.toggle();
            }
        );
    }

    _rebindShortcut() {
        Main.wm.removeKeybinding(KEYBINDING_NAME);
        this._bindShortcut();
    }

    _syncIndicator() {
        const shouldShow = this._settings.get_boolean('show-indicator');
        if (shouldShow && !this._indicator) {
            this._indicator = new PanelMenu.Button(0.0, this.metadata.name, true);
            const icon = new St.Icon({
                icon_name: 'chat-message-new-symbolic',
                style_class: 'system-status-icon',
            });
            this._indicator.add_child(icon);
            this._indicatorClickId = this._indicator.connect('button-press-event', (_actor, event) => {
                const button = event.get_button();
                if (button === Clutter.BUTTON_SECONDARY) {
                    this._popup?.close();
                    this.openPreferences();
                } else {
                    this._popup?.toggle();
                }
                return Clutter.EVENT_STOP;
            });
            Main.panel.addToStatusArea(this.uuid, this._indicator);
        } else if (!shouldShow && this._indicator) {
            this._destroyIndicator();
        }
    }

    _destroyIndicator() {
        if (this._indicator) {
            if (this._indicatorClickId) {
                this._indicator.disconnect(this._indicatorClickId);
                this._indicatorClickId = null;
            }
            this._indicator.destroy();
            this._indicator = null;
        }
    }
}
