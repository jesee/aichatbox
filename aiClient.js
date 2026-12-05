import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

const DECODER = new TextDecoder('utf-8', { fatal: false });
const ENCODER = new TextEncoder();

function cleanBaseUrl(rawUrl) {
    return (rawUrl || '').trim().replace(/\/+$/, '');
}

function resolveOpenAIChatUrl(baseUrl) {
    const clean = cleanBaseUrl(baseUrl);
    if (clean.endsWith('/chat/completions'))
        return clean;
    return `${clean}/chat/completions`;
}

function resolveOpenAIModelsUrl(baseUrl) {
    const clean = cleanBaseUrl(baseUrl);
    if (clean.endsWith('/chat/completions'))
        return `${clean.slice(0, -'/chat/completions'.length)}/models`;
    return `${clean}/models`;
}

function resolveAnthropicMessagesUrl(baseUrl) {
    const clean = cleanBaseUrl(baseUrl);
    if (clean.endsWith('/messages'))
        return clean;
    return `${clean}/messages`;
}

function resolveAnthropicModelsUrl(baseUrl) {
    const clean = cleanBaseUrl(baseUrl);
    if (clean.endsWith('/messages'))
        return `${clean.slice(0, -'/messages'.length)}/models`;
    return `${clean}/models`;
}

function resolveGeminiBase(baseUrl) {
    return cleanBaseUrl(baseUrl).replace(/\/models\/.*$/, '');
}

function parseErrorMessage(rawText, statusCode) {
    const fallback = statusCode ? `HTTP ${statusCode}` : '请求失败';
    if (!rawText)
        return fallback;
    try {
        const json = JSON.parse(rawText);
        if (json?.error?.message)
            return String(json.error.message);
        if (typeof json?.error === 'string')
            return json.error;
        if (json?.message)
            return String(json.message);
    } catch {
        // Not JSON
    }
    const snippet = rawText.trim().slice(0, 240);
    return snippet || fallback;
}

function readAllStream(stream, cancellable) {
    return new Promise((resolve, reject) => {
        const dis = Gio.DataInputStream.new(stream);
        const chunks = [];
        const step = () => {
            dis.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
                try {
                    const [bytes] = s.read_line_finish(res);
                    if (bytes === null) {
                        resolve(chunks.join('\n'));
                        return;
                    }
                    chunks.push(DECODER.decode(bytes));
                    step();
                } catch (err) {
                    reject(err);
                }
            });
        };
        step();
    });
}

function extractNonStreamText(protocol, json) {
    if (!json)
        return '';
    if (protocol === 'anthropic') {
        if (Array.isArray(json.content)) {
            return json.content
                .filter(b => b?.type === 'text' && typeof b.text === 'string')
                .map(b => b.text)
                .join('');
        }
        return '';
    }
    if (protocol === 'gemini') {
        const parts = json?.candidates?.[0]?.content?.parts;
        if (Array.isArray(parts))
            return parts.map(p => p?.text || '').join('');
        return '';
    }
    // OpenAI compatible
    const msg = json?.choices?.[0]?.message;
    if (typeof msg?.content === 'string')
        return msg.content;
    if (typeof json?.choices?.[0]?.text === 'string')
        return json.choices[0].text;
    return '';
}

function parseSSEPayload(protocol, dataStr) {
    let json;
    try {
        json = JSON.parse(dataStr);
    } catch {
        return { delta: '', done: false };
    }

    if (json?.error) {
        const msg = json.error?.message || (typeof json.error === 'string' ? json.error : JSON.stringify(json.error));
        return { error: msg };
    }

    if (protocol === 'anthropic') {
        if (json.type === 'content_block_delta' && json.delta?.type === 'text_delta')
            return { delta: json.delta.text || '' };
        if (json.type === 'message_stop')
            return { done: true };
        return { delta: '' };
    }

    if (protocol === 'gemini') {
        const parts = json?.candidates?.[0]?.content?.parts;
        const delta = Array.isArray(parts) ? parts.map(p => p?.text || '').join('') : '';
        return { delta };
    }

    // OpenAI compatible
    const choice = json?.choices?.[0];
    const delta = choice?.delta?.content ?? choice?.message?.content ?? '';
    return { delta: typeof delta === 'string' ? delta : '' };
}

export class AIClient {
    constructor() {
        this._session = null;
    }

    _ensureSession() {
        if (!this._session) {
            this._session = new Soup.Session({
                timeout: 60,
                user_agent: 'gnome-ai-chatbox/1.0',
            });
        }
        return this._session;
    }

    destroy() {
        if (this._session) {
            this._session.abort();
            this._session = null;
        }
    }

    _sendAndRead(msg, cancellable) {
        const session = this._ensureSession();
        return new Promise((resolve, reject) => {
            session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, cancellable, (s, res) => {
                try {
                    const bytes = s.send_and_read_finish(res);
                    const text = bytes ? DECODER.decode(bytes.get_data()) : '';
                    resolve({ status: msg.get_status(), text });
                } catch (err) {
                    reject(err);
                }
            });
        });
    }

    async fetchModels(config, cancellable = null) {
        const protocol = config.protocol || 'openai';
        const baseUrl = cleanBaseUrl(config.baseUrl);
        const apiKey = (config.apiKey || '').trim();

        if (!baseUrl)
            throw new Error('请先填写 API 地址');

        let url;
        const headers = {};
        if (protocol === 'anthropic') {
            url = resolveAnthropicModelsUrl(baseUrl);
            if (apiKey)
                headers['x-api-key'] = apiKey;
            headers['anthropic-version'] = '2023-06-01';
        } else if (protocol === 'gemini') {
            const geminiBase = resolveGeminiBase(baseUrl);
            const sep = geminiBase.includes('?') ? '&' : '?';
            url = `${geminiBase}/models${apiKey ? `${sep}key=${encodeURIComponent(apiKey)}&pageSize=100` : '?pageSize=100'}`;
        } else {
            url = resolveOpenAIModelsUrl(baseUrl);
            if (apiKey)
                headers['Authorization'] = `Bearer ${apiKey}`;
        }

        const msg = Soup.Message.new('GET', url);
        if (!msg)
            throw new Error(`无效的 API 地址: ${url}`);
        for (const [k, v] of Object.entries(headers))
            msg.request_headers.append(k, v);

        const { status, text } = await this._sendAndRead(msg, cancellable);
        if (status < 200 || status >= 300)
            throw new Error(parseErrorMessage(text, status));

        let json;
        try {
            json = JSON.parse(text);
        } catch {
            throw new Error('模型列表返回非 JSON 数据');
        }

        let ids = [];
        if (protocol === 'gemini') {
            const list = Array.isArray(json.models) ? json.models : [];
            ids = list
                .filter(m => !Array.isArray(m.supportedGenerationMethods) ||
                    m.supportedGenerationMethods.includes('generateContent'))
                .map(m => String(m.name || '').replace(/^models\//, ''))
                .filter(Boolean);
        } else {
            const list = Array.isArray(json.data) ? json.data : (Array.isArray(json.models) ? json.models : []);
            ids = list
                .map(m => (typeof m === 'string' ? m : (m?.id || m?.name || '')))
                .filter(Boolean);
        }

        const uniqueSorted = [...new Set(ids)].sort((a, b) => a.localeCompare(b));
        if (uniqueSorted.length === 0)
            throw new Error('未获取到可用模型');
        return uniqueSorted;
    }

    streamChat(config, messages, systemPrompt, callbacks, cancellable = null) {
        const protocol = config.protocol || 'openai';
        const baseUrl = cleanBaseUrl(config.baseUrl);
        const apiKey = (config.apiKey || '').trim();
        const modelId = (config.modelId || '').trim();

        if (!baseUrl) {
            callbacks.onError('请先在设置中填写 API 地址');
            return;
        }
        if (!modelId) {
            callbacks.onError('请先在设置中选择或填写模型 ID');
            return;
        }

        let url;
        let payload;
        const headers = {};

        if (protocol === 'anthropic') {
            url = resolveAnthropicMessagesUrl(baseUrl);
            if (apiKey)
                headers['x-api-key'] = apiKey;
            headers['anthropic-version'] = '2023-06-01';
            payload = {
                model: modelId,
                max_tokens: 4096,
                stream: true,
                messages: messages.map(m => ({ role: m.role, content: m.content })),
            };
            if (systemPrompt && systemPrompt.trim())
                payload.system = systemPrompt.trim();
        } else if (protocol === 'gemini') {
            const geminiBase = resolveGeminiBase(baseUrl);
            const encodedModel = encodeURIComponent(modelId);
            const keyParam = apiKey ? `&key=${encodeURIComponent(apiKey)}` : '';
            url = `${geminiBase}/models/${encodedModel}:streamGenerateContent?alt=sse${keyParam}`;
            payload = {
                contents: messages.map(m => ({
                    role: m.role === 'assistant' ? 'model' : 'user',
                    parts: [{ text: m.content }],
                })),
            };
            if (systemPrompt && systemPrompt.trim()) {
                payload.systemInstruction = {
                    parts: [{ text: systemPrompt.trim() }],
                };
            }
        } else {
            url = resolveOpenAIChatUrl(baseUrl);
            if (apiKey)
                headers['Authorization'] = `Bearer ${apiKey}`;
            const reqMessages = [];
            if (systemPrompt && systemPrompt.trim())
                reqMessages.push({ role: 'system', content: systemPrompt.trim() });
            for (const m of messages)
                reqMessages.push({ role: m.role, content: m.content });
            payload = {
                model: modelId,
                stream: true,
                messages: reqMessages,
            };
        }

        const msg = Soup.Message.new('POST', url);
        if (!msg) {
            callbacks.onError(`无效的 API 地址: ${url}`);
            return;
        }
        for (const [k, v] of Object.entries(headers))
            msg.request_headers.append(k, v);

        const bodyBytes = new GLib.Bytes(ENCODER.encode(JSON.stringify(payload)));
        msg.set_request_body_from_bytes('application/json', bodyBytes);

        const session = this._ensureSession();
        session.send_async(msg, GLib.PRIORITY_DEFAULT, cancellable, async (s, res) => {
            let stream;
            try {
                stream = s.send_finish(res);
            } catch (err) {
                if (cancellable?.is_cancelled())
                    return;
                callbacks.onError(err?.message || '网络请求失败');
                return;
            }

            const status = msg.get_status();
            const [contentType] = msg.response_headers.get_content_type();

            if (status < 200 || status >= 300) {
                try {
                    const errBody = await readAllStream(stream, cancellable);
                    stream.close(null);
                    if (!cancellable?.is_cancelled())
                        callbacks.onError(parseErrorMessage(errBody, status));
                } catch (err) {
                    if (!cancellable?.is_cancelled())
                        callbacks.onError(err?.message || `HTTP ${status}`);
                }
                return;
            }

            // Fallback if server ignores stream=true and sends plain JSON
            if (contentType && contentType.includes('application/json')) {
                try {
                    const body = await readAllStream(stream, cancellable);
                    stream.close(null);
                    if (cancellable?.is_cancelled())
                        return;
                    const json = JSON.parse(body);
                    if (json?.error) {
                        callbacks.onError(parseErrorMessage(body, status));
                        return;
                    }
                    const full = extractNonStreamText(protocol, json);
                    if (full)
                        callbacks.onDelta(full);
                    callbacks.onDone(full);
                } catch (err) {
                    if (!cancellable?.is_cancelled())
                        callbacks.onError(err?.message || '解析响应失败');
                }
                return;
            }

            // SSE line-by-line streaming
            const dis = Gio.DataInputStream.new(stream);
            let fullText = '';
            let rawLines = [];
            let sawSSE = false;

            const finishStream = () => {
                try {
                    stream.close(null);
                } catch {
                    // ignore
                }
                if (cancellable?.is_cancelled())
                    return;

                // If server didn't send SSE lines at all, try parsing buffered body as JSON
                if (!sawSSE && rawLines.length > 0) {
                    const rawBody = rawLines.join('\n').trim();
                    try {
                        const json = JSON.parse(rawBody);
                        if (json?.error) {
                            callbacks.onError(parseErrorMessage(rawBody, status));
                            return;
                        }
                        const extracted = extractNonStreamText(protocol, json);
                        if (extracted) {
                            fullText = extracted;
                            callbacks.onDelta(extracted);
                        }
                    } catch {
                        // Ignore
                    }
                }
                callbacks.onDone(fullText);
            };

            const readNextLine = () => {
                if (cancellable?.is_cancelled()) {
                    try {
                        stream.close(null);
                    } catch {
                        // ignore
                    }
                    return;
                }
                dis.read_line_async(GLib.PRIORITY_DEFAULT, cancellable, (ds, lineRes) => {
                    if (cancellable?.is_cancelled()) {
                        try {
                            stream.close(null);
                        } catch {
                            // ignore
                        }
                        return;
                    }
                    let bytes;
                    try {
                        [bytes] = ds.read_line_finish(lineRes);
                    } catch (err) {
                        if (!cancellable?.is_cancelled())
                            callbacks.onError(err?.message || '读取流失败');
                        return;
                    }

                    if (bytes === null) {
                        finishStream();
                        return;
                    }

                    const line = DECODER.decode(bytes).replace(/\r$/, '');
                    if (!sawSSE && rawLines.length < 100)
                        rawLines.push(line);

                    if (line.startsWith('data:')) {
                        sawSSE = true;
                        const dataStr = line.slice(5).trim();
                        if (dataStr === '[DONE]') {
                            finishStream();
                            return;
                        }
                        if (dataStr) {
                            const parsed = parseSSEPayload(protocol, dataStr);
                            if (parsed.error) {
                                try {
                                    stream.close(null);
                                } catch {
                                    // ignore
                                }
                                callbacks.onError(parsed.error);
                                return;
                            }
                            if (parsed.delta) {
                                fullText += parsed.delta;
                                callbacks.onDelta(parsed.delta);
                            }
                            if (parsed.done) {
                                finishStream();
                                return;
                            }
                        }
                    }
                    readNextLine();
                });
            };

            readNextLine();
        });
    }
}
