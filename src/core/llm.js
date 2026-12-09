// Stagehand: OpenAI-compatible chat client (defaults to OpenRouter so any model can be chosen; works with any compatible endpoint).
// Pure logic around an injected fetch, so the request building, SSE parsing, tool-call accumulation, retries and
// error classification are all testable without a network.

import { AbortedError, isAbort, sleep, clampInt } from './util.js';

export const DEFAULT_CONNECTION = Object.freeze({
    baseUrl: 'https://openrouter.ai/api/v1',
    apiKey: '',
    model: '',                 // chosen in Setup from OpenRouter's model list
    transport: 'direct',       // 'direct' = browser fetch; 'st-proxy' = through SillyTavern's /proxy/ route (needs enableCorsProxy)
    stream: false,
    temperature: 0.6,
    maxTokens: 8192,
    reasoningEffort: '',       // '' = provider default; otherwise low | medium | high
    vision: true,
    extraBody: '',             // JSON object text merged into the request body
    timeoutMs: 120_000,
    maxRetries: 3,
});

export class LLMError extends Error {
    constructor(kind, message, { status, retryable = false, retryAfterMs, body } = {}) {
        super(message);
        this.name = 'LLMError';
        this.kind = kind;
        this.status = status;
        this.retryable = retryable;
        this.retryAfterMs = retryAfterMs;
        this.body = body;
    }
}

export function endpointUrl(cfg) {
    const base = String(cfg.baseUrl ?? '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\//i.test(base)) throw new LLMError('config', 'The base URL must start with http:// or https://.');
    const full = `${base}/chat/completions`;
    return cfg.transport === 'st-proxy' ? `/proxy/${full}` : full;
}

export function parseExtraBody(text) {
    const t = String(text ?? '').trim();
    if (!t) return {};
    let v;
    try { v = JSON.parse(t); } catch (e) { throw new LLMError('config', `Extra request body is not valid JSON: ${e.message}`); }
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new LLMError('config', 'Extra request body must be a JSON object.');
    return v;
}

/** Images are only sent when the model takes them; otherwise they become a visible placeholder. */
export function prepareMessages(messages, { vision = true } = {}) {
    return messages.map((m) => {
        if (!Array.isArray(m.content)) return m;
        if (vision) return m;
        const parts = m.content.map(p => (p.type === 'image_url' ? { type: 'text', text: '[image omitted: this model is configured without vision]' } : p));
        return { ...m, content: parts };
    });
}

export const isOpenRouter = (cfg) => /(^|\/\/)([^/]*\.)?openrouter\.ai/i.test(String(cfg.baseUrl ?? ''));

export function buildBody(cfg, messages, tools, { stream = false } = {}) {
    if (!String(cfg.model ?? '').trim()) throw new LLMError('config', 'No model chosen yet. Open Setup, press "Load models" and pick one.');
    const body = {
        model: cfg.model,
        messages: prepareMessages(messages, cfg),
        temperature: Number(cfg.temperature),
        max_tokens: clampInt(cfg.maxTokens, 1, 1_000_000, 8192),
        stream,
    };
    if (tools?.length) {
        body.tools = tools;
        body.tool_choice = 'auto';
    }
    if (cfg.reasoningEffort) {
        if (isOpenRouter(cfg)) body.reasoning = { effort: cfg.reasoningEffort }; // OpenRouter's unified field
        else body.reasoning_effort = cfg.reasoningEffort;
    }
    return { ...body, ...parseExtraBody(cfg.extraBody) };
}

// ---------------------------------------------------------------------------
// Streaming
// ---------------------------------------------------------------------------

/** Incremental server-sent-events parser. push() returns the data payloads that completed. */
export class SSEParser {
    constructor() { this.buffer = ''; this.dataLines = []; }
    push(chunk) {
        this.buffer += chunk;
        const out = [];
        let idx;
        while ((idx = this.buffer.search(/\r\n|\n|\r/)) >= 0) {
            const line = this.buffer.slice(0, idx);
            const sepLen = this.buffer.startsWith('\r\n', idx) ? 2 : 1;
            // A lone \r at the very end might be half of \r\n; wait for more.
            if (this.buffer[idx] === '\r' && idx + 1 === this.buffer.length) break;
            this.buffer = this.buffer.slice(idx + sepLen);
            if (line === '') {
                if (this.dataLines.length) { out.push(this.dataLines.join('\n')); this.dataLines = []; }
            } else if (line.startsWith('data:')) {
                this.dataLines.push(line.slice(5).replace(/^ /, ''));
            }
            // comments (":") and other fields (event:, id:, retry:) are ignored
        }
        return out;
    }
    flush() {
        const out = [];
        if (this.buffer.startsWith('data:')) this.dataLines.push(this.buffer.slice(5).replace(/^ /, ''));
        this.buffer = '';
        if (this.dataLines.length) { out.push(this.dataLines.join('\n')); this.dataLines = []; }
        return out;
    }
}

/** Merges streamed tool-call fragments by index. Also accepts a provider that sends whole calls in one chunk. */
export class ToolCallAccumulator {
    constructor() { this.calls = new Map(); }
    add(deltas) {
        for (const d of deltas ?? []) {
            const idx = Number.isInteger(d.index) ? d.index : (d.id ? [...this.calls.values()].findIndex(c => c.id === d.id) : 0);
            const slot = this.calls.get(idx) ?? { id: '', name: '', args: '' };
            if (d.id) slot.id = d.id;
            if (d.function?.name) slot.name += d.function.name;
            const a = d.function?.arguments;
            if (typeof a === 'string') slot.args += a;
            else if (a && typeof a === 'object') slot.args = JSON.stringify(a);
            this.calls.set(idx, slot);
        }
    }
    result() {
        return [...this.calls.entries()].sort((a, b) => a[0] - b[0]).map(([i, c], n) => ({
            id: c.id || `call_${n}_${i}`,
            type: 'function',
            function: { name: c.name, arguments: c.args },
        }));
    }
}

export function normalizeUsage(u) {
    if (!u) return { prompt: 0, completion: 0, cached: 0, total: 0 };
    const prompt = Number(u.prompt_tokens ?? u.input_tokens ?? 0);
    const completion = Number(u.completion_tokens ?? u.output_tokens ?? 0);
    const cached = Number(u.prompt_tokens_details?.cached_tokens ?? u.cached_tokens ?? 0);
    return { prompt, completion, cached, total: Number(u.total_tokens ?? prompt + completion) };
}

export function estimateCost(usage, pricing) {
    if (!pricing) return 0;
    const fresh = Math.max(0, usage.prompt - usage.cached);
    return (fresh * (pricing.input ?? 0) + usage.cached * (pricing.cached ?? pricing.input ?? 0) + usage.completion * (pricing.output ?? 0)) / 1e6;
}

function normalizeMessage(msg) {
    const out = { role: 'assistant', content: typeof msg?.content === 'string' ? msg.content : (msg?.content ?? '') || '' };
    if (Array.isArray(msg?.content)) out.content = msg.content.map(p => p.text ?? '').join('');
    const calls = (msg?.tool_calls ?? []).map((c, i) => ({
        id: c.id || `call_${i}`,
        type: 'function',
        function: {
            name: c.function?.name ?? '',
            arguments: typeof c.function?.arguments === 'string' ? c.function.arguments : JSON.stringify(c.function?.arguments ?? {}),
        },
    }));
    if (calls.length) out.tool_calls = calls;
    const reasoning = msg?.reasoning_content ?? msg?.reasoning;
    if (reasoning) out.reasoning = String(reasoning);
    return out;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export async function errorFromResponse(resp) {
    let text = '';
    try { text = await resp.text(); } catch { /* ignore */ }
    let detail = text;
    try { const j = JSON.parse(text); detail = j.error?.message ?? j.message ?? j.msg ?? text; } catch { /* keep raw */ }
    detail = String(detail).slice(0, 600);
    const status = resp.status;
    const ra = Number(resp.headers?.get?.('retry-after'));
    const retryAfterMs = Number.isFinite(ra) && ra > 0 ? ra * 1000 : undefined;
    if (status === 401 || status === 403) return new LLMError('auth', `The API refused the key (${status}). ${detail}`, { status, body: text });
    if (status === 404 && /proxy/i.test(text)) return new LLMError('proxy', 'SillyTavern\'s CORS proxy is switched off. Set enableCorsProxy: true in config.yaml and restart, or use the direct transport.', { status, body: text });
    if (status === 429) return new LLMError('rate_limit', `Rate limited (429). ${detail}`, { status, retryable: true, retryAfterMs, body: text });
    if (status >= 500) return new LLMError('server', `The API had a server error (${status}). ${detail}`, { status, retryable: true, retryAfterMs, body: text });
    return new LLMError('bad_request', `The API rejected the request (${status}). ${detail}`, { status, body: text });
}

export function errorFromThrown(e, { transport, timedOut }) {
    if (isAbort(e) && !timedOut) return new AbortedError();
    if (timedOut) return new LLMError('timeout', 'The request timed out.', { retryable: true });
    if (e instanceof LLMError) return e;
    const hint = transport === 'st-proxy'
        ? 'Check that SillyTavern is running and enableCorsProxy is true.'
        : 'This is usually the browser blocking the call (CORS) or no network. Try the "SillyTavern proxy" transport, or a provider that allows browser calls, such as OpenRouter.';
    return new LLMError('network', `Could not reach the API. ${hint}`, { retryable: false });
}

// ---------------------------------------------------------------------------
// The call
// ---------------------------------------------------------------------------

/**
 * One chat completion. Resolves {message, finishReason, usage, attempts}; message is OpenAI-shaped with
 * string tool-call arguments (still unparsed: the agent validates them).
 */
export async function chat(cfg, messages, tools, {
    signal, fetchImpl = globalThis.fetch, onText, onReasoning, extraHeaders = {}, sleepImpl = sleep,
} = {}) {
    const stream = !!cfg.stream;
    const url = endpointUrl(cfg);
    const maxRetries = clampInt(cfg.maxRetries, 0, 8, 3);
    let attempt = 0;
    for (;;) {
        attempt++;
        try {
            const result = await once();
            return { ...result, attempts: attempt };
        } catch (e) {
            const err = e instanceof LLMError || isAbort(e) ? e : errorFromThrown(e, { transport: cfg.transport });
            if (isAbort(err)) throw err;
            if (!(err instanceof LLMError) || !err.retryable || attempt > maxRetries || err.partial) throw err;
            const backoff = err.retryAfterMs ?? Math.min(15_000, 500 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
            await sleepImpl(backoff, signal);
        }
    }

    async function once() {
        const body = buildBody(cfg, messages, tools, { stream });
        const ctrl = new AbortController();
        let timedOut = false;
        const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, clampInt(cfg.timeoutMs, 1000, 3_600_000, 120_000));
        const onAbort = () => ctrl.abort();
        if (signal?.aborted) { clearTimeout(timer); throw new AbortedError(); }
        signal?.addEventListener('abort', onAbort, { once: true });
        try {
            let resp;
            try {
                resp = await fetchImpl(url, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}),
                        ...(isOpenRouter(cfg) ? { 'X-Title': 'Stagehand' } : {}),
                        ...extraHeaders,
                    },
                    body: JSON.stringify(body),
                    signal: ctrl.signal,
                });
            } catch (e) {
                throw errorFromThrown(e, { transport: cfg.transport, timedOut });
            }
            if (!resp.ok) throw await errorFromResponse(resp);
            return stream ? await readStream(resp) : await readJson(resp);
        } catch (e) {
            if (e instanceof LLMError || isAbort(e)) {
                if (timedOut && isAbort(e)) throw errorFromThrown(e, { transport: cfg.transport, timedOut });
                throw e;
            }
            throw errorFromThrown(e, { transport: cfg.transport, timedOut });
        } finally {
            clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
        }
    }

    async function readJson(resp) {
        let data;
        try { data = await resp.json(); } catch { throw new LLMError('format', 'The API reply was not valid JSON.'); }
        const choice = data?.choices?.[0];
        if (!choice) throw new LLMError('format', `The API reply had no choices. ${JSON.stringify(data).slice(0, 300)}`);
        const message = normalizeMessage(choice.message);
        if (message.reasoning) onReasoning?.(message.reasoning);
        if (message.content) onText?.(message.content);
        return { message, finishReason: choice.finish_reason ?? null, usage: normalizeUsage(data.usage) };
    }

    async function readStream(resp) {
        if (!resp.body?.getReader) throw new LLMError('format', 'Streaming is not supported by this connection.');
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        const parser = new SSEParser();
        const acc = new ToolCallAccumulator();
        let content = '', reasoning = '', finishReason = null, usage = null;
        const handle = (payload) => {
            if (payload.trim() === '[DONE]') return;
            let evt;
            try { evt = JSON.parse(payload); } catch { return; }
            if (evt.usage) usage = evt.usage;
            const choice = evt.choices?.[0];
            if (!choice) return;
            const d = choice.delta ?? choice.message ?? {};
            if (typeof d.content === 'string' && d.content) { content += d.content; onText?.(d.content); }
            const r = d.reasoning_content ?? d.reasoning;
            if (typeof r === 'string' && r) { reasoning += r; onReasoning?.(r); }
            if (d.tool_calls) acc.add(d.tool_calls);
            if (choice.finish_reason) finishReason = choice.finish_reason;
        };
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                for (const p of parser.push(decoder.decode(value, { stream: true }))) handle(p);
            }
            for (const p of parser.flush()) handle(p);
        } catch (e) {
            const err = isAbort(e) ? e : new LLMError('network', `The stream was interrupted: ${e.message}`);
            err.partial = !!(content || acc.calls.size);
            throw err;
        }
        const message = { role: 'assistant', content };
        const calls = acc.result();
        if (calls.length) message.tool_calls = calls;
        if (reasoning) message.reasoning = reasoning;
        return { message, finishReason, usage: normalizeUsage(usage) };
    }
}

/** Smallest possible round trip, used by the Test connection button. */
export async function testConnection(cfg, opts = {}) {
    const started = Date.now();
    const probe = { ...cfg, stream: false, maxTokens: 512, reasoningEffort: cfg.reasoningEffort || '' };
    const r = await chat(probe, [{ role: 'user', content: 'Reply with the single word: ready' }], null, opts);
    return { ok: true, ms: Date.now() - started, model: probe.model, reply: String(r.message.content ?? '').slice(0, 80), usage: r.usage };
}
