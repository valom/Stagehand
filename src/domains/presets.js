// Stagehand: Chat Completion presets and their prompts (the Prompt Manager list).
//
// State captured for undo is just {prompts, prompt_order}: the parts Stagehand edits. Unrelated preset settings
// (temperature, etc.) are never touched or compared, so changing them by hand never causes an undo conflict.
//
// The selected preset is edited "live" (what the Prompt Manager shows now, including any unsaved tweaks) and then saved,
// the same as pressing "Update current preset". Other presets are edited in their saved file.

import { defineTool, RISK, ToolError } from '../core/agent.js';
import { deepClone, estimateTokens } from '../core/util.js';
import { ctx, HostError, stModule } from '../host/st.js';

const API = 'openai';
const DUMMY_ID = 100001;

async function parts() {
    const c = ctx();
    const pm = c.getPresetManager(API);
    if (!pm) throw new HostError('Chat Completion presets are not available in this SillyTavern.');
    const mod = await stModule('openai.js');
    return { c, pm, mod };
}

const names = (pm) => Object.keys(pm.getPresetList().preset_names);

const presetHandler = {
    describe: (key) => `Preset · ${key}`,

    async read(name) {
        const { pm, mod } = await parts();
        if (!names(pm).includes(name)) return null;
        const live = pm.getSelectedPresetName() === name && mod?.getChatCompletionPreset;
        const source = live ? mod.getChatCompletionPreset() : pm.getCompletionPresetByName(name);
        if (!source) return null;
        return { prompts: deepClone(source.prompts ?? []), prompt_order: deepClone(source.prompt_order ?? []) };
    },

    async write(name, state) {
        if (state === null) throw new HostError('Stagehand does not delete presets.');
        const { c, pm, mod } = await parts();
        const { presets, preset_names } = pm.getPresetList();
        if (!(name in preset_names)) throw new HostError(`The preset "${name}" no longer exists.`);
        const isSelected = pm.getSelectedPresetName() === name;

        if (isSelected && mod?.getChatCompletionPreset) {
            // The prompt manager and the settings object normally share one settings object; update both if they ever differ.
            const targets = new Set([c.chatCompletionSettings, mod.promptManager?.serviceSettings].filter(Boolean));
            for (const s of targets) { s.prompts = deepClone(state.prompts); s.prompt_order = deepClone(state.prompt_order); }
            try { mod.promptManager?.render?.(false); } catch (e) { console.warn('[Stagehand] prompt manager redraw failed', e); }
            c.saveSettingsDebounced();
            const full = mod.getChatCompletionPreset();
            await pm.savePreset(name, full, { skipUpdate: true });
            presets[preset_names[name]] = full;
        } else {
            const current = deepClone(pm.getCompletionPresetByName(name));
            current.prompts = deepClone(state.prompts);
            current.prompt_order = deepClone(state.prompt_order);
            await pm.savePreset(name, current, { skipUpdate: true });
            presets[preset_names[name]] = current;
        }
    },
};

// ---------------------------------------------------------------------------

async function resolvePreset(name) {
    const { pm } = await parts();
    const all = names(pm);
    const wanted = String(name ?? '').trim() || pm.getSelectedPresetName();
    if (!wanted) throw new ToolError('No preset is selected and none was named.');
    const hit = all.find(n => n === wanted) ?? all.find(n => n.toLowerCase() === wanted.toLowerCase());
    if (hit) return hit;
    const sub = all.filter(n => n.toLowerCase().includes(wanted.toLowerCase()));
    if (sub.length === 1) return sub[0];
    throw new ToolError(`No Chat Completion preset called "${wanted}".`, { hint: `Existing: ${all.slice(0, 30).join(', ')}` });
}

const activeOrder = (state) => {
    let list = state.prompt_order.find(l => String(l.character_id) === String(DUMMY_ID)) ?? state.prompt_order[0];
    if (!list) { list = { character_id: DUMMY_ID, order: [] }; state.prompt_order.push(list); }
    return list;
};

function findPrompt(state, ref) {
    const q = String(ref ?? '').trim();
    const byId = state.prompts.find(p => p.identifier === q);
    if (byId) return byId;
    const lower = q.toLowerCase();
    const exact = state.prompts.filter(p => String(p.name ?? '').toLowerCase() === lower);
    if (exact.length === 1) return exact[0];
    const sub = state.prompts.filter(p => String(p.name ?? '').toLowerCase().includes(lower));
    if (sub.length === 1 && !exact.length) return sub[0];
    const many = exact.length > 1 ? exact : sub;
    if (many.length) throw new ToolError(`"${q}" matches several prompts: ${many.map(p => `${p.name} [${p.identifier}]`).join('; ')}. Use the identifier.`);
    throw new ToolError(`No prompt matches "${q}".`, { hint: 'Use get_preset to see the prompts.' });
}

function promptView(p, enabled, { full = false } = {}) {
    const content = String(p.content ?? '');
    const v = {
        identifier: p.identifier, name: p.name, role: p.role ?? 'system', enabled,
        kind: p.marker ? 'marker' : p.system_prompt ? 'built-in' : 'custom',
        tokens: estimateTokens(content),
    };
    if (p.injection_position === 1) { v.injection = 'absolute'; v.injection_depth = p.injection_depth; v.injection_order = p.injection_order; }
    if (full) v.content = content; else if (content) v.preview = content.length > 140 ? `${content.slice(0, 140)}…` : content;
    return v;
}

function viewOf(state, opts) {
    const order = activeOrder(JSON.parse(JSON.stringify(state)));
    const byId = new Map(state.prompts.map(p => [p.identifier, p]));
    const seen = new Set();
    const ordered = [];
    for (const o of order.order) {
        const p = byId.get(o.identifier);
        if (!p) continue;
        seen.add(p.identifier);
        ordered.push(promptView(p, !!o.enabled, opts));
    }
    const unlisted = state.prompts.filter(p => !seen.has(p.identifier)).map(p => promptView(p, false, opts));
    return { ordered, unlisted };
}

function placeInOrder(list, identifier, placement = 'before_chat_history') {
    const order = list.order.filter(o => o.identifier !== identifier);
    const entry = list.order.find(o => o.identifier === identifier) ?? { identifier, enabled: true };
    const at = (i) => order.splice(i, 0, entry);
    const idxOf = (id) => order.findIndex(o => o.identifier === id);
    if (placement === 'start') at(0);
    else if (placement === 'end') at(order.length);
    else if (placement === 'after_chat_history') { const i = idxOf('chatHistory'); at(i < 0 ? order.length : i + 1); }
    else if (placement === 'before_chat_history') { const i = idxOf('chatHistory'); at(i < 0 ? order.length : i); }
    else throw new ToolError(`Unknown placement "${placement}".`);
    list.order = order;
    return entry;
}

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const ROLE = { type: 'string', enum: ['system', 'user', 'assistant'] };
const PLACEMENT = str('Where it sits in the prompt order: start, end, before_chat_history (default), after_chat_history, or "before:<prompt name>" / "after:<prompt name>".');

function placeRelative(state, list, identifier, placement) {
    const m = /^(before|after):(.+)$/i.exec(placement ?? '');
    if (!m) return placeInOrder(list, identifier, placement || 'before_chat_history');
    const target = findPrompt(state, m[2].trim());
    const entry = list.order.find(o => o.identifier === identifier) ?? { identifier, enabled: true };
    const order = list.order.filter(o => o.identifier !== identifier);
    const i = order.findIndex(o => o.identifier === target.identifier);
    if (i < 0) throw new ToolError(`"${target.name}" is not in the active prompt order.`);
    order.splice(m[1].toLowerCase() === 'before' ? i : i + 1, 0, entry);
    list.order = order;
    return entry;
}

export function presetDomain() {
    const edit = async (presetName, mutate) => {
        const state = await presetHandler.read(presetName);
        if (!state) throw new ToolError(`The preset "${presetName}" could not be read.`);
        const result = mutate(state);
        await presetHandler.write(presetName, state);
        return result;
    };

    const tools = [
        defineTool({
            name: 'list_presets',
            description: 'List Chat Completion preset names and which one is selected.',
            parameters: { type: 'object', additionalProperties: false, properties: {} },
            run: async () => { const { pm } = await parts(); return { selected: pm.getSelectedPresetName(), presets: names(pm) }; },
        }),

        defineTool({
            name: 'get_preset',
            description: 'Show the prompts of a Chat Completion preset in the order they are sent, with whether each is enabled. Omit "preset" for the selected one. Pass "prompt" to read one prompt in full.',
            parameters: { type: 'object', additionalProperties: false, properties: { preset: str('Preset name. Omit for the selected preset.'), prompt: str('Prompt name or identifier to read in full.') } },
            run: async ({ preset, prompt }) => {
                const name = await resolvePreset(preset);
                const state = await presetHandler.read(name);
                if (prompt) {
                    const p = findPrompt(state, prompt);
                    const enabled = !!activeOrder(state).order.find(o => o.identifier === p.identifier)?.enabled;
                    return { preset: name, prompt: promptView(p, enabled, { full: true }) };
                }
                return { preset: name, ...viewOf(state) };
            },
        }),

        defineTool({
            name: 'add_preset_prompt',
            description: 'Add a new custom prompt to a Chat Completion preset (the Prompt Manager list). Omit "preset" for the selected one.',
            risk: RISK.WRITE,
            parameters: {
                type: 'object', additionalProperties: false, required: ['name', 'content'],
                properties: {
                    preset: str('Preset name. Omit for the selected preset.'),
                    name: str('Prompt name shown in the list.', { minLength: 1, maxLength: 120 }),
                    content: str('The prompt text.'),
                    role: { ...ROLE, default: 'system' },
                    enabled: { type: 'boolean', default: true },
                    placement: PLACEMENT,
                    injection_depth: { type: 'integer', minimum: 0, description: 'If given, the prompt is injected into the chat at this depth (absolute) instead of sitting in the list order.' },
                    injection_order: { type: 'integer', description: 'Order among prompts injected at the same depth.' },
                },
            },
            summarize: (a) => `Add prompt "${a.name}" to ${a.preset ?? 'the selected preset'}`,
            touches: async (a) => { const n = await resolvePreset(a.preset); a.__preset = n; return [{ kind: 'preset', key: n, label: `Preset · ${n}` }]; },
            run: async (a) => {
                const { c } = await parts();
                return edit(a.__preset, (state) => {
                    if (state.prompts.some(p => p.name === a.name && !p.marker)) throw new ToolError(`A prompt called "${a.name}" already exists in "${a.__preset}". Use update_preset_prompt to change it.`);
                    const identifier = c.uuidv4();
                    const prompt = {
                        identifier, name: a.name, role: a.role, content: a.content,
                        system_prompt: false, marker: false, forbid_overrides: false,
                        injection_position: a.injection_depth !== undefined ? 1 : 0,
                        injection_depth: a.injection_depth ?? 4, injection_order: a.injection_order ?? 100, injection_trigger: [],
                    };
                    state.prompts.push(prompt);
                    const list = activeOrder(state);
                    const entry = placeRelative(state, list, identifier, a.placement);
                    entry.enabled = a.enabled;
                    return { preset: a.__preset, identifier, name: a.name, enabled: a.enabled };
                });
            },
        }),

        defineTool({
            name: 'update_preset_prompt',
            description: 'Change a prompt in a preset. Only the fields you pass change. Marker prompts (chat history, character fields) have no text to edit but can be enabled or disabled.',
            risk: RISK.WRITE,
            parameters: {
                type: 'object', additionalProperties: false, required: ['prompt'],
                properties: {
                    preset: str('Preset name. Omit for the selected preset.'),
                    prompt: str('Prompt name or identifier.'),
                    name: str('New name.'), content: str('New text.'), role: ROLE, enabled: { type: 'boolean' },
                    injection_depth: { type: 'integer', minimum: 0 }, injection_order: { type: 'integer' },
                    placement: str('Move it: start, end, before_chat_history, after_chat_history, "before:<name>" or "after:<name>".'),
                },
            },
            summarize: (a) => `Edit prompt "${a.prompt}" in ${a.preset ?? 'the selected preset'}`,
            touches: async (a) => { const n = await resolvePreset(a.preset); a.__preset = n; return [{ kind: 'preset', key: n, label: `Preset · ${n}` }]; },
            run: async (a) => edit(a.__preset, (state) => {
                const p = findPrompt(state, a.prompt);
                if (p.marker && (a.content !== undefined || a.name !== undefined)) throw new ToolError(`"${p.name}" is a built-in marker with no editable text.`);
                if (a.name !== undefined) p.name = a.name;
                if (a.content !== undefined) p.content = a.content;
                if (a.role !== undefined) p.role = a.role;
                if (a.injection_depth !== undefined) { p.injection_position = 1; p.injection_depth = a.injection_depth; }
                if (a.injection_order !== undefined) p.injection_order = a.injection_order;
                const list = activeOrder(state);
                if (a.placement) placeRelative(state, list, p.identifier, a.placement);
                if (a.enabled !== undefined) {
                    let entry = list.order.find(o => o.identifier === p.identifier);
                    if (!entry) { entry = { identifier: p.identifier, enabled: a.enabled }; list.order.push(entry); }
                    entry.enabled = a.enabled;
                }
                return { preset: a.__preset, identifier: p.identifier, name: p.name };
            }),
        }),

        defineTool({
            name: 'remove_preset_prompt',
            description: 'Remove a custom prompt from a preset. Built-in and marker prompts cannot be removed (disable them with update_preset_prompt instead).',
            risk: RISK.WRITE,
            parameters: { type: 'object', additionalProperties: false, required: ['prompt'], properties: { preset: str('Preset name. Omit for the selected preset.'), prompt: str('Prompt name or identifier.') } },
            summarize: (a) => `Remove prompt "${a.prompt}" from ${a.preset ?? 'the selected preset'}`,
            touches: async (a) => { const n = await resolvePreset(a.preset); a.__preset = n; return [{ kind: 'preset', key: n, label: `Preset · ${n}` }]; },
            run: async (a) => edit(a.__preset, (state) => {
                const p = findPrompt(state, a.prompt);
                if (p.marker || p.system_prompt) throw new ToolError(`"${p.name}" is built in and cannot be removed.`);
                state.prompts = state.prompts.filter(x => x.identifier !== p.identifier);
                for (const l of state.prompt_order) l.order = l.order.filter(o => o.identifier !== p.identifier);
                return { preset: a.__preset, removed: p.name };
            }),
        }),
    ];
    return { resources: { preset: presetHandler }, tools };
}
