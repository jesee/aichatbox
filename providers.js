// Pure ESM provider definitions & GSettings config helpers.
// Safe to import from both GNOME Shell (extension.js / chatPopup.js) and GTK4 (prefs.js).

export const PROTOCOLS = [
    { id: 'openai', name: 'OpenAI 兼容 (/chat/completions)' },
    { id: 'anthropic', name: 'Anthropic (/messages)' },
    { id: 'gemini', name: 'Google Gemini' },
];

export const PROVIDERS = [
    {
        id: 'openai',
        name: 'OpenAI',
        protocol: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        defaultModel: 'gpt-4o-mini',
        requiresKey: true,
    },
    {
        id: 'anthropic',
        name: 'Claude (Anthropic)',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        defaultModel: 'claude-sonnet-4-20250514',
        requiresKey: true,
    },
    {
        id: 'gemini',
        name: 'Google Gemini',
        protocol: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        defaultModel: 'gemini-2.5-flash',
        requiresKey: true,
    },
    {
        id: 'deepseek',
        name: 'DeepSeek',
        protocol: 'openai',
        baseUrl: 'https://api.deepseek.com/v1',
        defaultModel: 'deepseek-chat',
        requiresKey: true,
    },
    {
        id: 'openrouter',
        name: 'OpenRouter',
        protocol: 'openai',
        baseUrl: 'https://openrouter.ai/api/v1',
        defaultModel: 'openai/gpt-4o-mini',
        requiresKey: true,
    },
    {
        id: 'moonshot',
        name: 'Moonshot (Kimi)',
        protocol: 'openai',
        baseUrl: 'https://api.moonshot.cn/v1',
        defaultModel: 'moonshot-v1-8k',
        requiresKey: true,
    },
    {
        id: 'qwen',
        name: '通义千问 (Qwen)',
        protocol: 'openai',
        baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        defaultModel: 'qwen-plus',
        requiresKey: true,
    },
    {
        id: 'zhipu',
        name: '智谱 (GLM)',
        protocol: 'openai',
        baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
        defaultModel: 'glm-4-flash',
        requiresKey: true,
    },
    {
        id: 'xai',
        name: 'xAI (Grok)',
        protocol: 'openai',
        baseUrl: 'https://api.x.ai/v1',
        defaultModel: 'grok-2-latest',
        requiresKey: true,
    },
    {
        id: 'ollama',
        name: 'Ollama (本地)',
        protocol: 'openai',
        baseUrl: 'http://localhost:11434/v1',
        defaultModel: 'llama3.2',
        requiresKey: false,
    },
    {
        id: 'custom',
        name: '自定义 (Custom)',
        protocol: 'openai',
        baseUrl: '',
        defaultModel: '',
        requiresKey: false,
    },
];

const PROVIDER_MAP = new Map(PROVIDERS.map(p => [p.id, p]));

export function getProviderPreset(providerId) {
    return PROVIDER_MAP.get(providerId) || PROVIDER_MAP.get('custom');
}

function parseConfigs(settings) {
    try {
        const raw = settings.get_string('provider-configs');
        const parsed = raw ? JSON.parse(raw) : {};
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

export function getActiveConfig(settings) {
    const providerId = settings.get_string('provider-id') || 'openai';
    const preset = getProviderPreset(providerId);
    return {
        providerId,
        protocol: settings.get_string('api-protocol') || preset.protocol,
        baseUrl: settings.get_string('api-base-url') || preset.baseUrl,
        apiKey: settings.get_string('api-key') || '',
        modelId: settings.get_string('model-id') || preset.defaultModel,
        models: settings.get_strv('cached-models') || [],
    };
}

/**
 * Save active settings fields into both active GSettings keys and per-provider map.
 */
export function saveActiveConfig(settings, patch) {
    const current = getActiveConfig(settings);
    const next = { ...current, ...patch };
    const configs = parseConfigs(settings);
    configs[next.providerId] = {
        protocol: next.protocol,
        baseUrl: next.baseUrl,
        apiKey: next.apiKey,
        modelId: next.modelId,
        models: Array.isArray(next.models) ? next.models : [],
    };

    if (patch.providerId !== undefined && patch.providerId !== current.providerId) {
        settings.set_string('provider-id', next.providerId);
    }
    if (next.protocol !== settings.get_string('api-protocol')) {
        settings.set_string('api-protocol', next.protocol);
    }
    if (next.baseUrl !== settings.get_string('api-base-url')) {
        settings.set_string('api-base-url', next.baseUrl);
    }
    if (next.apiKey !== settings.get_string('api-key')) {
        settings.set_string('api-key', next.apiKey);
    }
    if (next.modelId !== settings.get_string('model-id')) {
        settings.set_string('model-id', next.modelId);
    }
    if (patch.models !== undefined) {
        settings.set_strv('cached-models', next.models);
    }
    settings.set_string('provider-configs', JSON.stringify(configs));
    return next;
}

/**
 * Switch active provider while preserving each provider's saved baseUrl/apiKey/modelId/models.
 */
export function switchProvider(settings, newProviderId) {
    const prev = getActiveConfig(settings);
    const configs = parseConfigs(settings);
    configs[prev.providerId] = {
        protocol: prev.protocol,
        baseUrl: prev.baseUrl,
        apiKey: prev.apiKey,
        modelId: prev.modelId,
        models: prev.models,
    };

    const preset = getProviderPreset(newProviderId);
    const saved = configs[newProviderId] || {};
    const next = {
        providerId: newProviderId,
        protocol: newProviderId === 'custom' ? (saved.protocol || preset.protocol) : preset.protocol,
        baseUrl: saved.baseUrl !== undefined ? saved.baseUrl : preset.baseUrl,
        apiKey: saved.apiKey !== undefined ? saved.apiKey : '',
        modelId: saved.modelId !== undefined ? saved.modelId : preset.defaultModel,
        models: Array.isArray(saved.models) ? saved.models : [],
    };

    settings.set_string('provider-configs', JSON.stringify(configs));
    settings.set_string('provider-id', next.providerId);
    settings.set_string('api-protocol', next.protocol);
    settings.set_string('api-base-url', next.baseUrl);
    settings.set_string('api-key', next.apiKey);
    settings.set_string('model-id', next.modelId);
    settings.set_strv('cached-models', next.models);
    return next;
}

export function formatShortcutLabel(accel) {
    if (!accel) return '未设置';
    return accel
        .replace(/<Super>/gi, 'Super+')
        .replace(/<Primary>|<Control>/gi, 'Ctrl+')
        .replace(/<Alt>/gi, 'Alt+')
        .replace(/<Shift>/gi, 'Shift+')
        .replace(/\+$/, '');
}
