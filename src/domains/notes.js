// Stagehand: Author's Notes. Two systems, one tool surface:
//   - Better Author's Note (BAN): scoped, reusable notes. There is no BAN API, so these tools read and write the very
//     locations BAN does (extension settings, chat metadata, the card's data.extensions) using its note shape.
//     BAN picks changes up at the next generation; an open BAN panel may need to be reopened to show them.
//   - SillyTavern's built-in Author's Note for the open chat (drives the real inputs so ST reacts as if you typed).

import { defineTool, RISK, ToolError } from '../core/agent.js';
import { deepClone, clampInt, estimateTokens } from '../core/util.js';
import { ctx, currentCharacter, bannotesInstalled } from '../host/st.js';

const BAN = 'better_authors_note';
const BAN_POSITIONS = ['before', 'after', 'chat'];
const BAN_ROLES = ['system', 'user', 'assistant'];
const SCOPES = ['global', 'library', 'card', 'chat'];

/** Mirrors BAN's normalizeNote so what Stagehand writes is exactly what BAN would have produced. */
export function normalizeNote(raw = {}) {
    const position = BAN_POSITIONS.includes(raw.position) ? raw.position : 'chat';
    const role = BAN_ROLES.includes(raw.role) ? raw.role : 'system';
    return {
        id: typeof raw.id === 'string' && raw.id ? raw.id : ctx().uuidv4(),
        title: String(raw.title ?? '').slice(0, 200),
        text: String(raw.text ?? '').slice(0, 100_000),
        enabled: raw.enabled !== false,
        position,
        depth: clampInt(raw.depth, 0, 10_000, 4),
        role,
        interval: clampInt(raw.interval, 1, 1000, 1),
        limit: clampInt(raw.limit, 0, 100_000, 0),
        scan: !!raw.scan,
        updated: Number(raw.updated) || Date.now(),
    };
}

const banSettings = () => {
    const all = ctx().extensionSettings;
    if (!all[BAN] || typeof all[BAN] !== 'object') all[BAN] = {};
    const s = all[BAN];
    if (typeof s.enabled !== 'boolean') s.enabled = true;
    if (typeof s.replaceBuiltIn !== 'boolean') s.replaceBuiltIn = true;
    if (!Array.isArray(s.global)) s.global = [];
    if (!Array.isArray(s.library)) s.library = [];
    return s;
};

const requireBan = () => {
    if (!bannotesInstalled()) throw new ToolError('Better Author\'s Note is not installed. Use the built-in Author\'s Note tools instead.');
};

/** Resource key for a scope. Card and chat keys carry what they belong to, so undo cannot write into a different chat. */
function scopeKey(scope) {
    const c = ctx();
    if (scope === 'global' || scope === 'library') return scope;
    if (scope === 'chat') {
        if (!c.chatId) throw new ToolError('No chat is open, so there is no chat-scoped note list. Open a chat first.');
        return `chat:${c.chatId}`;
    }
    if (scope === 'card') {
        const ch = currentCharacter();
        if (!ch) throw new ToolError('Card notes need a one-on-one chat with a character open (not a group).');
        return `card:${ch.avatar}`;
    }
    throw new ToolError(`Unknown scope "${scope}". Use one of: ${SCOPES.join(', ')}.`);
}

function listFor(key, { create = false } = {}) {
    const c = ctx();
    if (key === 'global' || key === 'library') return banSettings()[key];
    if (key.startsWith('chat:')) {
        if (c.chatId !== key.slice(5)) return null;
        const meta = c.chatMetadata;
        if (!meta[BAN] || typeof meta[BAN] !== 'object') { if (!create) return []; meta[BAN] = {}; }
        if (!Array.isArray(meta[BAN].notes)) { if (!create) return []; meta[BAN].notes = []; }
        if (!meta[BAN].usage || typeof meta[BAN].usage !== 'object') meta[BAN].usage = {};
        return meta[BAN].notes;
    }
    if (key.startsWith('card:')) {
        const ch = currentCharacter();
        if (!ch || ch.avatar !== key.slice(5)) return null;
        const ext = ch.data?.extensions?.[BAN];
        if (Array.isArray(ext?.notes)) return ext.notes;
        if (!create) return [];
        ch.data ??= {}; ch.data.extensions ??= {}; ch.data.extensions[BAN] = { notes: [] };
        return ch.data.extensions[BAN].notes;
    }
    return null;
}

async function persist(key) {
    const c = ctx();
    if (key === 'global' || key === 'library') return c.saveSettingsDebounced();
    if (key.startsWith('chat:')) return c.saveMetadataDebounced();
    if (key.startsWith('card:')) {
        const idx = c.characters.findIndex(x => x.avatar === key.slice(5));
        if (idx < 0) throw new ToolError('The character for this note list is no longer loaded.');
        await c.writeExtensionField(idx, BAN, { notes: c.characters[idx].data.extensions[BAN].notes });
    }
}

const banHandler = {
    describe: (key) => ({ global: 'Global notes', library: 'Note library' }[key] ?? (key.startsWith('chat:') ? 'Chat notes' : 'Card notes')),
    async read(key) {
        const list = listFor(key);
        if (list === null) return null; // belongs to a chat or card that is not open: cannot be read safely
        return { notes: deepClone(list) };
    },
    async write(key, state) {
        const list = listFor(key, { create: true });
        if (list === null) throw new ToolError('That note list belongs to a chat or card that is not open now. Open it and undo again.');
        list.splice(0, list.length, ...deepClone(state?.notes ?? []));
        await persist(key);
    },
};

// ---------------------------------------------------------------------------
// Built-in Author's Note

const NATIVE_POS = { after_scenario: 0, in_chat: 1, before_scenario: 2 };
const NATIVE_POS_NAMES = Object.fromEntries(Object.entries(NATIVE_POS).map(([k, v]) => [v, k]));
const NATIVE_ROLES = { system: 0, user: 1, assistant: 2 };
const NATIVE_ROLE_NAMES = Object.fromEntries(Object.entries(NATIVE_ROLES).map(([k, v]) => [v, k]));

const nativeKeys = ['note_prompt', 'note_interval', 'note_depth', 'note_position', 'note_role'];

const nativeHandler = {
    describe: () => 'Author\'s Note (built-in)',
    async read(key) {
        const c = ctx();
        if (!c.chatId || key !== `chat:${c.chatId}`) return null;
        return Object.fromEntries(nativeKeys.map(k => [k, c.chatMetadata[k]]));
    },
    async write(key, state) {
        const c = ctx();
        if (!c.chatId || key !== `chat:${c.chatId}`) throw new ToolError('That Author\'s Note belongs to a chat that is not open now.');
        applyNative(state);
    },
};

function applyNative(s) {
    const c = ctx();
    const $ = globalThis.jQuery;
    const meta = c.chatMetadata;
    for (const k of nativeKeys) if (s[k] !== undefined) meta[k] = s[k];
    // Drive the real inputs when they exist so ST's own handlers run (token counts, floating prompt refresh).
    if ($ && $('#extension_floating_prompt').length) {
        if (s.note_interval !== undefined) $('#extension_floating_interval').val(s.note_interval).trigger('input');
        if (s.note_depth !== undefined) $('#extension_floating_depth').val(s.note_depth).trigger('input');
        if (s.note_role !== undefined) $('#extension_floating_role').val(s.note_role).trigger('input');
        if (s.note_position !== undefined) $(`input[name="extension_floating_position"][value="${s.note_position}"]`).prop('checked', true).trigger('input');
        if (s.note_prompt !== undefined) $('#extension_floating_prompt').val(s.note_prompt).trigger('input');
    }
    c.saveMetadataDebounced();
}

// ---------------------------------------------------------------------------

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });

const view = (scope, n, { full = false } = {}) => {
    const v = {
        scope, id: n.id, title: n.title || undefined, enabled: n.enabled, position: n.position,
        ...(n.position === 'chat' ? { depth: n.depth, role: n.role } : {}),
        every_n_user_messages: n.interval, max_uses: n.limit || undefined, tokens: estimateTokens(n.text),
    };
    if (full) v.text = n.text; else v.preview = n.text.length > 140 ? `${n.text.slice(0, 140)}…` : n.text;
    return v;
};

const NOTE_FIELDS = {
    title: str('Short label.'),
    text: str('The note text that is sent to the model.'),
    enabled: { type: 'boolean' },
    position: { type: 'string', enum: BAN_POSITIONS, description: 'before = before the main prompt, after = after it, chat = inside the chat at a depth. Default chat.' },
    depth: { type: 'integer', minimum: 0, description: 'For position chat: how many messages from the end. Default 4.' },
    role: { type: 'string', enum: BAN_ROLES, description: 'For position chat. Default system.' },
    interval: { type: 'integer', minimum: 1, description: 'Fire on every Nth user message. Default 1 (always).' },
    limit: { type: 'integer', minimum: 0, description: 'Stop after this many replies in a chat. 0 = no limit.' },
    scan: { type: 'boolean', description: 'Let the note text trigger lorebook entries.' },
};

function findNoteAnywhere(ref, scope) {
    const scopes = scope ? [scope] : SCOPES;
    const hits = [];
    const q = String(ref ?? '').trim();
    const lower = q.toLowerCase();
    for (const s of scopes) {
        let key;
        try { key = scopeKey(s); } catch { continue; }
        for (const n of listFor(key) ?? []) {
            if (n.id === q) return { scope: s, key, note: n };
            if ((n.title || '').toLowerCase() === lower) hits.push({ scope: s, key, note: n, exact: true });
            else if ((n.title || n.text.slice(0, 60)).toLowerCase().includes(lower)) hits.push({ scope: s, key, note: n, exact: false });
        }
    }
    const exact = hits.filter(h => h.exact);
    const pool = exact.length ? exact : hits;
    if (pool.length === 1) return pool[0];
    if (pool.length > 1) throw new ToolError(`"${q}" matches several notes: ${pool.map(h => `${h.note.title || '(untitled)'} [${h.scope}:${h.note.id}]`).join('; ')}. Use the id or pass "scope".`);
    throw new ToolError(`No note matches "${q}".`, { hint: 'Use list_notes.' });
}

export function noteDomain() {
    const resolveTouch = (a) => {
        const f = findNoteAnywhere(a.note, a.scope);
        a.__key = f.key;
        a.__id = f.note.id;
        return [{ kind: 'bannotes', key: f.key, label: banHandler.describe(f.key) }];
    };

    const tools = [
        defineTool({
            name: 'list_notes',
            description: 'List Better Author\'s Note notes. Scopes: global (every chat), library (saved templates, not active), card (the open character), chat (the open chat). Omit "scope" for all available.',
            parameters: { type: 'object', additionalProperties: false, properties: { scope: { type: 'string', enum: SCOPES } } },
            run: async ({ scope }) => {
                requireBan();
                const out = [];
                const skipped = [];
                for (const s of scope ? [scope] : SCOPES) {
                    let key;
                    try { key = scopeKey(s); } catch (e) { if (scope) throw e; skipped.push(s); continue; }
                    for (const n of listFor(key) ?? []) out.push(view(s, n));
                }
                return { notes: out, enabled: banSettings().enabled, unavailable_scopes: skipped.length ? skipped : undefined };
            },
        }),

        defineTool({
            name: 'get_note',
            description: 'Read one note in full by id or title.',
            parameters: { type: 'object', additionalProperties: false, required: ['note'], properties: { note: str('Note id or title.'), scope: { type: 'string', enum: SCOPES } } },
            run: async ({ note, scope }) => { requireBan(); const f = findNoteAnywhere(note, scope); return view(f.scope, f.note, { full: true }); },
        }),

        defineTool({
            name: 'create_note',
            description: 'Create a Better Author\'s Note note in a scope. Use scope "library" for a reusable template that is not active anywhere.',
            risk: RISK.WRITE,
            parameters: { type: 'object', additionalProperties: false, required: ['scope', 'text'], properties: { scope: { type: 'string', enum: SCOPES }, ...NOTE_FIELDS } },
            summarize: (a) => `Add ${a.scope} note${a.title ? ` "${a.title}"` : ''}`,
            touches: (a) => { requireBan(); const key = scopeKey(a.scope); a.__key = key; return [{ kind: 'bannotes', key, label: banHandler.describe(key) }]; },
            run: async (a) => {
                const list = listFor(a.__key, { create: true });
                const { scope, __key, ...raw } = a;
                const note = normalizeNote({ ...raw, id: undefined, updated: Date.now() });
                list.push(note);
                await persist(__key);
                return view(scope, note);
            },
        }),

        defineTool({
            name: 'update_note',
            description: 'Change a note. Only the fields you pass change.',
            risk: RISK.WRITE,
            parameters: { type: 'object', additionalProperties: false, required: ['note'], properties: { note: str('Note id or title.'), scope: { type: 'string', enum: SCOPES, description: 'Narrow the search to one scope.' }, ...NOTE_FIELDS } },
            summarize: (a) => `Edit note "${a.note}"`,
            touches: (a) => { requireBan(); return resolveTouch(a); },
            run: async (a) => {
                const list = listFor(a.__key);
                const i = list.findIndex(n => n.id === a.__id);
                if (i < 0) throw new ToolError('The note disappeared before it could be changed.');
                const patch = {};
                for (const k of Object.keys(NOTE_FIELDS)) if (a[k] !== undefined) patch[k] = a[k];
                list[i] = normalizeNote({ ...list[i], ...patch, updated: Date.now() });
                await persist(a.__key);
                return view(a.scope ?? a.__key.split(':')[0], list[i]);
            },
        }),

        defineTool({
            name: 'delete_note',
            description: 'Delete a note.',
            risk: RISK.WRITE,
            parameters: { type: 'object', additionalProperties: false, required: ['note'], properties: { note: str('Note id or title.'), scope: { type: 'string', enum: SCOPES } } },
            summarize: (a) => `Delete note "${a.note}"`,
            touches: (a) => { requireBan(); return resolveTouch(a); },
            run: async (a) => {
                const list = listFor(a.__key);
                const i = list.findIndex(n => n.id === a.__id);
                if (i < 0) throw new ToolError('The note disappeared before it could be deleted.');
                const [gone] = list.splice(i, 1);
                await persist(a.__key);
                return { deleted: gone.title || gone.id };
            },
        }),

        defineTool({
            name: 'apply_library_note',
            description: 'Copy a note from the library into global, card or chat scope so it becomes active.',
            risk: RISK.WRITE,
            parameters: { type: 'object', additionalProperties: false, required: ['note', 'to'], properties: { note: str('Library note id or title.'), to: { type: 'string', enum: ['global', 'card', 'chat'] } } },
            summarize: (a) => `Activate library note "${a.note}" in ${a.to}`,
            touches: (a) => {
                requireBan();
                const f = findNoteAnywhere(a.note, 'library');
                a.__source = f.note;
                const key = scopeKey(a.to); a.__key = key;
                return [{ kind: 'bannotes', key, label: banHandler.describe(key) }];
            },
            run: async (a) => {
                const list = listFor(a.__key, { create: true });
                const copy = normalizeNote({ ...a.__source, id: undefined, updated: Date.now() });
                list.push(copy);
                await persist(a.__key);
                return view(a.to, copy);
            },
        }),

        defineTool({
            name: 'get_authors_note',
            description: 'Read SillyTavern\'s built-in Author\'s Note for the open chat.',
            parameters: { type: 'object', additionalProperties: false, properties: {} },
            run: async () => {
                const c = ctx();
                if (!c.chatId) throw new ToolError('No chat is open.');
                const m = c.chatMetadata;
                return {
                    text: m.note_prompt ?? '', every_n_messages: m.note_interval, position: NATIVE_POS_NAMES[m.note_position],
                    depth: m.note_depth, role: NATIVE_ROLE_NAMES[m.note_role],
                };
            },
        }),

        defineTool({
            name: 'set_authors_note',
            description: 'Change SillyTavern\'s built-in Author\'s Note for the open chat. Only the fields you pass change. (For scoped or reusable notes use the BAN note tools.)',
            risk: RISK.WRITE,
            parameters: {
                type: 'object', additionalProperties: false,
                properties: {
                    text: str('The note text.'), every_n_messages: { type: 'integer', minimum: 0 },
                    position: { type: 'string', enum: Object.keys(NATIVE_POS) }, depth: { type: 'integer', minimum: 0 }, role: { type: 'string', enum: Object.keys(NATIVE_ROLES) },
                },
            },
            summarize: () => 'Change the built-in Author\'s Note',
            touches: () => { const c = ctx(); if (!c.chatId) throw new ToolError('No chat is open.'); return [{ kind: 'nativenote', key: `chat:${c.chatId}`, label: 'Author\'s Note (built-in)' }]; },
            run: async (a) => {
                const patch = {};
                if (a.text !== undefined) patch.note_prompt = a.text;
                if (a.every_n_messages !== undefined) patch.note_interval = a.every_n_messages;
                if (a.position !== undefined) patch.note_position = NATIVE_POS[a.position];
                if (a.depth !== undefined) patch.note_depth = a.depth;
                if (a.role !== undefined) patch.note_role = NATIVE_ROLES[a.role];
                applyNative(patch);
                return { ok: true, changed: Object.keys(patch).length };
            },
        }),
    ];
    return { resources: { bannotes: banHandler, nativenote: nativeHandler }, tools };
}
