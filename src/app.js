// Stagehand: the application controller. Owns settings, the journal, files, the agent and the current session.
// No DOM in here: the UI subscribes to events and calls methods, so the whole thing can be driven from tests.

import { uid, deepClone, debounce, isAbort } from './core/util.js';
import { Journal } from './core/journal.js';
import { Agent, ToolRegistry, DEFAULT_BEHAVIOR, RISK } from './core/agent.js';
import { chat as llmChat, DEFAULT_CONNECTION, testConnection, estimateCost } from './core/llm.js';
import { DEFAULT_STYLES, normalizeStyles, normalizeBlocks } from './core/styles.js';
import { buildSystemPrompt } from './core/prompt.js';
import { ctx } from './host/st.js';
import { idbStore } from './host/idb.js';
import { FileStore } from './host/filestore.js';
import { buildDomains } from './domains/index.js';
import { environmentSnapshot } from './domains/chat.js';

export const SETTINGS_KEY = 'stagehand';
const MAX_ITEMS = 600;

export const DEFAULT_SETTINGS = Object.freeze({
    connection: { ...DEFAULT_CONNECTION },
    behavior: { approval: DEFAULT_BEHAVIOR.approval, maxSteps: DEFAULT_BEHAVIOR.maxSteps },
    styles: normalizeStyles({}),
    blocks: [],
    standing: '',
    pricing: { input: 0, cached: 0, output: 0 },
    ui: { theme: 'paper', width: 480, open: false, tab: 'book', hotkey: 'Alt+A', showReasoning: false },
});

/** Merges saved settings over defaults without losing new keys added in later versions. */
export function loadSettings(raw) {
    const s = deepClone(DEFAULT_SETTINGS);
    if (raw && typeof raw === 'object') {
        Object.assign(s.connection, raw.connection ?? {});
        Object.assign(s.behavior, raw.behavior ?? {});
        Object.assign(s.pricing, raw.pricing ?? {});
        Object.assign(s.ui, raw.ui ?? {});
        s.styles = normalizeStyles(raw.styles);
        s.blocks = normalizeBlocks(raw.blocks);
        if (typeof raw.standing === 'string') s.standing = raw.standing.slice(0, 8000);
    }
    return s;
}

// Image payloads are large and the model only needs them once, so they are not kept in saved sessions.
const stripImagesForSave = (messages) => messages.map(m => {
    if (!Array.isArray(m.content)) return m;
    return { ...m, content: m.content.map(p => p.type === 'image_url' ? { type: 'text', text: '[image omitted from saved session]' } : p) };
});

export class App {
    constructor() {
        const c = ctx();
        c.extensionSettings[SETTINGS_KEY] = loadSettings(c.extensionSettings[SETTINGS_KEY]);
        this.settings = c.extensionSettings[SETTINGS_KEY];
        this.saveSettings = debounce(() => ctx().saveSettingsDebounced(), 300);

        this.files = new FileStore(idbStore('files'));
        const domains = buildDomains({ files: this.files });
        this.registry = new ToolRegistry(domains.tools);
        this.journal = new Journal({ store: idbStore('journal'), resources: new Map(Object.entries(domains.resources)) });
        this.sessionsStore = idbStore('sessions');

        this.listeners = new Set();
        this.session = null;         // {id,title,createdAt,updatedAt,messages,items,usage}
        this.running = null;         // {abort: AbortController, turnId}
        this.pendingApproval = null; // {resolve, info}
        this.alwaysAllow = new Set();
        this.agent = new Agent({
            llm: (m, t, o) => llmChat(this.settings.connection, m, t, { ...o, extraHeaders: this.#proxyHeaders() }),
            registry: this.registry,
            journal: this.journal,
            host: this,
            getBehavior: () => this.settings.behavior,
            approve: (req) => this.#approve(req),
            emit: (evt) => this.#onAgentEvent(evt),
        });
        this.persist = debounce(() => this.#persistSession(), 400);
    }

    async init() {
        await this.journal.init();
        const all = (await this.sessionsStore.all()).sort((a, b) => b.updatedAt - a.updatedAt);
        this.session = all[0] ?? this.#blankSession();
        this.#emit({ type: 'session' });
    }

    // ----- events -----
    on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
    #emit(evt) { for (const fn of this.listeners) { try { fn(evt); } catch (e) { console.error('[Stagehand] UI listener failed', e); } } }

    // ----- settings -----
    update(mutator) { mutator(this.settings); this.saveSettings(); this.#emit({ type: 'settings' }); }
    #proxyHeaders() { return this.settings.connection.transport === 'st-proxy' ? ctx().getRequestHeaders({ omitContentType: true }) : {}; }

    testConnection() { return testConnection(this.settings.connection, { extraHeaders: this.#proxyHeaders() }); }

    get pricing() { return this.settings.pricing; }
    cost(usage) { return estimateCost(usage, this.settings.pricing); }

    // ----- sessions -----
    #blankSession() { return { id: uid(), title: 'New session', createdAt: Date.now(), updatedAt: Date.now(), messages: [], items: [], usage: { prompt: 0, completion: 0, cached: 0 } }; }

    async newSession() {
        if (this.running) return;
        this.session = this.#blankSession();
        this.alwaysAllow.clear();
        this.#emit({ type: 'session' });
    }

    async listSessions() { return (await this.sessionsStore.all()).sort((a, b) => b.updatedAt - a.updatedAt).map(({ id, title, updatedAt }) => ({ id, title, updatedAt })); }

    async openSession(id) {
        if (this.running) return;
        const s = await this.sessionsStore.get(id);
        if (!s) return;
        this.session = s;
        this.alwaysAllow.clear();
        this.#emit({ type: 'session' });
    }

    async deleteSession(id) {
        if (this.running && this.session.id === id) return;
        await this.sessionsStore.delete(id);
        if (this.session.id === id) await this.init();
        else this.#emit({ type: 'session' });
    }

    async #persistSession() {
        const s = this.session;
        if (!s.messages.length && !s.items.length) return;
        try {
            await this.sessionsStore.put({ ...s, messages: stripImagesForSave(s.messages), items: s.items.slice(-MAX_ITEMS), updatedAt: Date.now() });
        } catch (e) { console.warn('[Stagehand] could not save the session', e); }
    }

    // ----- running a turn -----
    get busy() { return !!this.running; }

    stop() {
        this.running?.abort.abort();
        if (this.pendingApproval) this.resolveApproval('deny');
    }

    async send(text, { attachments = [] } = {}) {
        if (this.running) return;
        text = String(text ?? '').trim();
        if (!text && !attachments.length) return;
        const conn = this.settings.connection;
        if (!conn.apiKey && /openrouter|openai|anthropic/i.test(conn.baseUrl)) {
            this.#addItem({ type: 'error', text: 'No API key yet. Open Settings and paste your OpenRouter key.' });
            return;
        }

        // Attachments go into the file store (so tools can use them by name) and images are also shown to the model directly.
        const parts = [];
        const names = [];
        for (const a of attachments) {
            const rec = a.id ? await this.files.get(a.id) : null;
            if (!rec) continue;
            names.push(`${rec.name} (${rec.kind})`);
            if (rec.kind === 'image' || rec.kind === 'card') {
                if (conn.vision) { try { parts.push({ type: 'image_url', image_url: { url: (await this.files.imageDataUrl(rec)).url } }); } catch (e) { console.warn('[Stagehand] image skipped', e); } }
            }
        }
        const header = names.length ? `[Attached files: ${names.join(', ')}]\n` : '';
        const content = parts.length ? [{ type: 'text', text: header + text }, ...parts] : header + text;
        const user = { role: 'user', content };

        const s = this.session;
        if (s.title === 'New session') s.title = (text || names[0] || 'Session').slice(0, 60);
        this.#addItem({ type: 'user', text, files: names });

        const abort = new AbortController();
        const turnId = uid();
        this.running = { abort, turnId };
        this.#emit({ type: 'busy', busy: true });
        const system = buildSystemPrompt({ env: environmentSnapshot(), styles: this.settings.styles, blocks: this.settings.blocks, extra: this.settings.standing });
        try {
            const res = await this.agent.runTurn({
                sessionId: s.id, turnId, system, history: s.messages, user, signal: abort.signal,
                onMessage: (m) => { s.messages.push(m); },
            });
            if (res.status === 'stopped') this.#addItem({ type: 'note', text: 'Stopped.' });
            s.usage.prompt += res.usage.prompt; s.usage.completion += res.usage.completion; s.usage.cached += res.usage.cached;
            this.lastTurn = { turnId, status: res.status, usage: res.usage };
        } catch (e) {
            if (!isAbort(e)) this.#addItem({ type: 'error', text: e?.message ?? String(e) });
        } finally {
            this.running = null;
            this.persist();
            this.#emit({ type: 'busy', busy: false });
        }
    }

    #addItem(item) {
        const full = { id: uid(), ts: Date.now(), ...item };
        this.session.items.push(full);
        this.persist();
        this.#emit({ type: 'item', item: full });
        return full;
    }

    #patchItem(id, patch) {
        const it = this.session.items.find(i => i.id === id);
        if (!it) return;
        Object.assign(it, patch);
        this.#emit({ type: 'item_update', item: it });
    }

    // Providers may reuse tool-call ids from one reply to the next (some number them call_0, call_1 every time), so an item is
    // identified by its turn as well as its call id.
    #findCall(turnId, callId) { return this.session.items.find(i => i.type === 'tool' && i.callId === callId && i.turnId === turnId); }

    #onAgentEvent(evt) {
        switch (evt.type) {
            case 'text_delta': this.#emit({ type: 'stream', kind: 'text', text: evt.text }); break;
            case 'reasoning_delta': this.#emit({ type: 'stream', kind: 'reasoning', text: evt.text }); break;
            case 'usage': this.#emit({ type: 'usage', usage: evt.usage }); break;
            case 'assistant': {
                const text = String(evt.message.content ?? '').trim();
                if (text) this.#addItem({ type: 'assistant', text, turnId: evt.turnId });
                else this.#emit({ type: 'stream', kind: 'reset' });
                break;
            }
            case 'tool_call':
                this.#addItem({ type: 'tool', callId: evt.callId, name: evt.name, summary: evt.summary, risk: evt.risk, args: evt.args, touches: (evt.touches ?? []).map(t => t.label ?? t.key), status: 'running', turnId: evt.turnId });
                break;
            case 'tool_result': {
                const it = this.#findCall(evt.turnId, evt.callId);
                if (it) this.#patchItem(it.id, { status: evt.declined ? 'declined' : evt.ok ? 'done' : 'failed', result: evt.summary, cue: evt.cue, entryId: evt.entryId });
                else this.#addItem({ type: 'tool', callId: evt.callId, name: evt.name, summary: evt.summary, status: 'failed', result: evt.summary, turnId: evt.turnId });
                break;
            }
            case 'warning': this.#addItem({ type: 'note', text: evt.text, warn: true }); break;
            case 'error': this.#addItem({ type: 'error', text: evt.error, errorKind: evt.kind }); break;
            default: break;
        }
    }

    // ----- approvals -----
    #approve({ tool, args, summary, touches, callId, turnId }) {
        if (this.alwaysAllow.has(tool.name) && !tool.irreversible) return Promise.resolve('allow');
        return new Promise((resolve) => {
            const it = this.#findCall(turnId, callId);
            if (it) this.#patchItem(it.id, { status: 'waiting' });
            this.pendingApproval = { resolve, callId, turnId, tool };
            this.#emit({ type: 'approval', pending: { callId, name: tool.name, summary, args, touches: touches.map(t => t.label ?? t.key), irreversible: !!tool.irreversible, destructive: tool.risk === RISK.DESTRUCTIVE } });
        });
    }

    resolveApproval(decision) {
        const p = this.pendingApproval;
        if (!p) return;
        this.pendingApproval = null;
        if (decision === 'always') this.alwaysAllow.add(p.tool.name);
        const it = this.#findCall(p.turnId, p.callId);
        if (it) this.#patchItem(it.id, { status: decision === 'deny' ? 'declined' : 'running' });
        this.#emit({ type: 'approval', pending: null });
        p.resolve(decision === 'deny' ? 'deny' : 'allow');
    }

    // ----- journal actions (the UI calls these; results are returned for display) -----
    async undo(id, opts) { const r = await this.journal.undo(id, opts); return r; }
    async redo(id, opts) { const r = await this.journal.redo(id, opts); return r; }
    async undoTurn(turnId, opts) { return this.journal.undoTurn(turnId, opts); }
}
