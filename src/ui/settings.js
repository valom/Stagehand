// Stagehand UI: Setup (connection, behaviour, pricing, appearance).

import { h, clear, comboFromEvent } from './dom.js';
import { parseExtraBody, isOpenRouter } from '../core/llm.js';
import { fetchModels } from '../core/models.js';

let modelCache = { base: '', list: null };

export function createSettings(app) {
    const root = h('section', { class: 'sh-view sh-settings' });

    const field = (label, control, hint) => h('label', { class: 'sh-row' }, h('span', { class: 'sh-label', text: label }), control, hint ? h('span', { class: 'sh-muted', text: hint }) : null);
    const text = (get, set, props = {}) => { const i = h('input', { class: 'sh-text-input', type: 'text', spellcheck: false, autocomplete: 'off', ...props, oninput: (e) => app.update(s => set(s, e.target.value)) }); i.value = get(app.settings) ?? ''; return i; };
    const num = (get, set, props = {}) => { const i = h('input', { class: 'sh-text-input', type: 'number', ...props, onchange: (e) => { const v = Number(e.target.value); if (Number.isFinite(v)) app.update(s => set(s, v)); } }); i.value = get(app.settings); return i; };
    const select = (get, set, options) => { const s = h('select', { class: 'sh-select', onchange: (e) => app.update(st => set(st, e.target.value)) }, options.map(([v, l]) => h('option', { value: v, text: l }))); s.value = get(app.settings); return s; };
    const check = (label, get, set) => h('label', { class: 'sh-check sh-row' }, h('input', { type: 'checkbox', checked: get(app.settings), onchange: (e) => app.update(s => set(s, e.target.checked)) }), h('span', { text: label }));

    function render() {
        clear(root);
        const key = text(s => s.connection.apiKey, (s, v) => { s.connection.apiKey = v.trim(); }, { type: 'password', placeholder: 'Paste your OpenRouter key (sk-or-…)' });
        const reveal = h('button', { class: 'sh-btn sh-btn-small sh-btn-quiet', type: 'button', onclick: () => { key.type = key.type === 'password' ? 'text' : 'password'; } }, 'Show');
        const result = h('div', { class: 'sh-testout', role: 'status' });
        const modelInfo = h('p', { class: 'sh-muted', role: 'status' });
        const known = () => modelCache.list?.find(m => m.id === app.settings.connection.model.trim());
        function describeModel() {
            const m = known();
            if (!m) { modelInfo.textContent = modelCache.list ? (app.settings.connection.model ? 'Not in the loaded list (fine if you know the exact id).' : '') : ''; modelInfo.className = 'sh-muted'; return; }
            const money = (v) => (v === null ? '?' : `$${v}`);
            modelInfo.textContent = `${m.name}: ${m.context ? `${(m.context / 1000).toFixed(0)}k context · ` : ''}${money(m.input)} in / ${money(m.output)} out per 1M tokens · ${m.vision ? 'reads images' : 'text only'}${m.tools === false ? ' · NO TOOL SUPPORT listed: Stagehand needs tools to work' : ''}`;
            modelInfo.className = m.tools === false ? 'sh-fail' : 'sh-muted';
        }
        function applyModel() {
            const m = known();
            if (!m) { describeModel(); return; }
            app.update(s => {
                s.connection.vision = m.vision;
                if (m.input !== null) s.pricing.input = m.input;
                if (m.output !== null) s.pricing.output = m.output;
                s.pricing.cached = m.cached ?? m.input ?? 0;
            });
            render();
        }
        function modelPicker() {
            const list = h('datalist', { id: 'sh-model-list' });
            const fill = () => { clear(list); for (const m of (modelCache.list ?? []).slice(0, 1500)) list.append(h('option', { value: m.id, label: m.name })); };
            const input = h('input', { class: 'sh-text-input', type: 'text', list: 'sh-model-list', spellcheck: false, autocomplete: 'off', placeholder: 'e.g. vendor/model-name', oninput: (e) => app.update(s => { s.connection.model = e.target.value.trim(); }), onchange: applyModel });
            input.value = app.settings.connection.model ?? '';
            const status = h('span', { class: 'sh-muted' });
            const load = async () => {
                const base = app.settings.connection.baseUrl;
                status.textContent = 'Loading…';
                try { modelCache = { base, list: await fetchModels(base) }; fill(); status.textContent = `${modelCache.list.length} models. Start typing to search.`; describeModel(); }
                catch (e) { status.textContent = `${e.message} You can still type a model id by hand.`; }
            };
            const btn = h('button', { class: 'sh-btn sh-btn-small', type: 'button', onclick: load }, 'Load models');
            if (modelCache.list && modelCache.base === app.settings.connection.baseUrl) { fill(); status.textContent = `${modelCache.list.length} models. Start typing to search.`; describeModel(); }
            else if (isOpenRouter(app.settings.connection)) load();
            return h('div', { class: 'sh-modelpick' }, h('div', { class: 'sh-inline' }, input, btn), status, list);
        }
        const testBtn = h('button', { class: 'sh-btn', type: 'button', onclick: async () => {
            testBtn.disabled = true; clear(result); result.className = 'sh-testout'; result.textContent = 'Testing…';
            try {
                const r = await app.testConnection();
                result.className = 'sh-testout is-ok';
                result.textContent = `Connected to ${r.model} in ${(r.ms / 1000).toFixed(1)} s. It said: "${r.reply || '(empty, the model may have spent its budget thinking)'}"`;
            } catch (e) {
                result.className = 'sh-testout is-bad';
                result.textContent = `${e.message}${e.hint ? ` ${e.hint}` : ''}`;
            } finally { testBtn.disabled = false; }
        } }, 'Test connection');

        const extra = h('textarea', { class: 'sh-textarea', rows: 3, spellcheck: false, placeholder: '{"thinking": {"type": "enabled"}}', oninput: (e) => {
            app.update(s => { s.connection.extraBody = e.target.value; });
            try { parseExtraBody(e.target.value); extraErr.textContent = ''; } catch (err) { extraErr.textContent = err.message; }
        } });
        extra.value = app.settings.connection.extraBody;
        const extraErr = h('span', { class: 'sh-fail' });

        const hotkeyBtn = h('button', { class: 'sh-btn', type: 'button', onclick: () => {
            hotkeyBtn.textContent = 'Press the keys… (Esc to cancel)';
            const handler = (e) => {
                e.preventDefault(); e.stopPropagation();
                if (e.key === 'Escape') { finish(app.settings.ui.hotkey); return; }
                const combo = comboFromEvent(e);
                if (!combo) return;
                if (!/Ctrl|Alt|Meta/.test(combo)) { hotkeyBtn.textContent = 'Include Ctrl, Alt or Meta…'; return; }
                app.update(s => { s.ui.hotkey = combo; });
                finish(combo);
            };
            const finish = (c) => { window.removeEventListener('keydown', handler, true); hotkeyBtn.textContent = c || 'None'; };
            window.addEventListener('keydown', handler, true);
        } }, app.settings.ui.hotkey || 'None');
        const hotkeyClear = h('button', { class: 'sh-btn sh-btn-small sh-btn-quiet', type: 'button', onclick: () => { app.update(s => { s.ui.hotkey = ''; }); hotkeyBtn.textContent = 'None'; } }, 'Clear');

        root.append(
            h('fieldset', { class: 'sh-field' }, h('legend', { text: 'Model connection' }),
                field('API key', h('div', { class: 'sh-inline' }, key, reveal), 'Stored in SillyTavern\'s settings file on your machine.'),
                field('Model', modelPicker(), 'Any model OpenRouter offers. Picking one fills in its price and whether it takes images.'),
                modelInfo,
                field('Base URL', text(s => s.connection.baseUrl, (s, v) => { s.connection.baseUrl = v.trim(); }), 'Any OpenAI-compatible endpoint.'),
                field('Route', select(s => s.connection.transport, (s, v) => { s.connection.transport = v; }, [['direct', 'Direct from the browser'], ['st-proxy', 'Through SillyTavern (needs enableCorsProxy)']]), 'If the test fails with a network or CORS error, switch the route.'),
                field('Reasoning effort', select(s => s.connection.reasoningEffort, (s, v) => { s.connection.reasoningEffort = v; }, [['', 'Provider default'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High']])),
                check('Stream replies as they are written', s => s.connection.stream, (s, v) => { s.connection.stream = v; }),
                check('Send images to the model', s => s.connection.vision, (s, v) => { s.connection.vision = v; }),
                field('Temperature', num(s => s.connection.temperature, (s, v) => { s.connection.temperature = Math.min(2, Math.max(0, v)); }, { step: 0.1, min: 0, max: 2 })),
                field('Max output tokens', num(s => s.connection.maxTokens, (s, v) => { s.connection.maxTokens = Math.max(256, Math.round(v)); }, { step: 256, min: 256 }), 'Thinking counts against this. Long cards need room.'),
                field('Timeout (seconds)', num(s => s.connection.timeoutMs / 1000, (s, v) => { s.connection.timeoutMs = Math.max(5, v) * 1000; }, { min: 5 })),
                field('Extra request body (JSON)', h('div', {}, extra, extraErr), 'Merged into every request. Leave empty unless you know you need it.'),
                h('div', { class: 'sh-actions' }, testBtn), result),
            h('fieldset', { class: 'sh-field' }, h('legend', { text: 'Behavior' }),
                field('Ask before', select(s => s.behavior.approval, (s, v) => { s.behavior.approval = v; }, [['ask-destructive', 'Deleting things only'], ['ask-all-changes', 'Every change'], ['never', 'Nothing (still asks for slash commands)']]), 'Every change can be undone from the Cues tab either way.'),
                field('Steps per request', num(s => s.behavior.maxSteps, (s, v) => { s.behavior.maxSteps = Math.min(40, Math.max(2, Math.round(v))); }, { min: 2, max: 40 }), 'How many model calls one request may use before it stops.')),
            h('fieldset', { class: 'sh-field' }, h('legend', { text: 'Price (for the cost estimate)' }),
                h('p', { class: 'sh-muted', text: 'Dollars per million tokens. Copy them from your provider\'s pricing page; leave at 0 to hide the estimate.' }),
                h('div', { class: 'sh-grid3' },
                    field('Input', num(s => s.pricing.input, (s, v) => { s.pricing.input = Math.max(0, v); }, { step: 0.01, min: 0 })),
                    field('Cached input', num(s => s.pricing.cached, (s, v) => { s.pricing.cached = Math.max(0, v); }, { step: 0.01, min: 0 })),
                    field('Output', num(s => s.pricing.output, (s, v) => { s.pricing.output = Math.max(0, v); }, { step: 0.01, min: 0 })))),
            h('fieldset', { class: 'sh-field' }, h('legend', { text: 'Appearance' }),
                field('Look', select(s => s.ui.theme, (s, v) => { s.ui.theme = v; }, [['paper', 'Paper (light)'], ['ink', 'Ink (dark)']])),
                field('Open / close shortcut', h('div', { class: 'sh-inline' }, hotkeyBtn, hotkeyClear)),
                check('Show the model\'s reasoning while it works', s => s.ui.showReasoning, (s, v) => { s.ui.showReasoning = v; })),
            h('fieldset', { class: 'sh-field' }, h('legend', { text: 'Housekeeping' }),
                h('div', { class: 'sh-actions' },
                    h('button', { class: 'sh-btn sh-btn-small sh-btn-quiet', type: 'button', onclick: async () => { if (confirm('Delete all saved sessions? Undo history is kept.')) { for (const s of await app.listSessions()) await app.sessionsStore.delete(s.id); await app.init(); } } }, 'Delete all sessions'),
                    h('button', { class: 'sh-btn sh-btn-small sh-btn-quiet', type: 'button', onclick: async () => { if (confirm('Clear the undo history? Changes stay, but can no longer be undone.')) await app.journal.clear(); } }, 'Clear undo history'))));
    }
    render();
    return { el: root, refresh: render };
}
