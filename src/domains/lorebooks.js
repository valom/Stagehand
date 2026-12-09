// Stagehand: lorebooks (World Info). The "lorebook" resource stores a whole book as its state.

import { defineTool, RISK, ToolError } from '../core/agent.js';
import { deepClone, estimateTokens } from '../core/util.js';
import { ctx, api, HostError, stModule, currentCharacter } from '../host/st.js';

const POSITIONS = { before_char: 0, after_char: 1, before_an: 2, after_an: 3, at_depth: 4, before_em: 5, after_em: 6, outlet: 7 };
const LOGIC = { and_any: 0, not_all: 1, not_any: 2, and_all: 3 };
const ROLES = { system: 0, user: 1, assistant: 2 };
const nameOf = (table, value) => Object.keys(table).find(k => table[k] === value);

const FALLBACK_TEMPLATE = {
    key: [], keysecondary: [], comment: '', content: '', constant: false, vectorized: false, selective: true, selectiveLogic: 0,
    addMemo: true, order: 100, position: 0, disable: false, excludeRecursion: false, preventRecursion: false, delayUntilRecursion: false,
    probability: 100, useProbability: true, depth: 4, group: '', groupOverride: false, groupWeight: 100, scanDepth: null,
    caseSensitive: null, matchWholeWords: null, useGroupScoring: null, automationId: '', role: 0, sticky: null, cooldown: null, delay: null, displayIndex: 0,
};

async function entryTemplate() {
    const mod = await stModule('world-info.js');
    return deepClone(mod?.newWorldInfoEntryTemplate ?? FALLBACK_TEMPLATE);
}

async function bookNames({ refresh = false } = {}) {
    if (refresh) await ctx().updateWorldInfoList();
    return ctx().getWorldInfoNames();
}

const lorebookHandler = {
    describe: (key) => `Lorebook · ${key}`,
    async read(name) {
        const names = await bookNames();
        if (!names.includes(name)) return null;
        const data = await ctx().loadWorldInfo(name);
        return data ? deepClone(data) : null;
    },
    async write(name, state) {
        const c = ctx();
        if (state === null) {
            const mod = await stModule('world-info.js');
            if (mod?.deleteWorldInfo) {
                const ok = await mod.deleteWorldInfo(name);
                if (!ok) throw new HostError(`SillyTavern could not delete the lorebook "${name}".`);
            } else {
                await api('/api/worldinfo/delete', { name }, { as: 'none' });
                await c.updateWorldInfoList();
            }
            return;
        }
        const isNew = !(await bookNames()).includes(name);
        await c.saveWorldInfo(name, deepClone(state), true);
        if (isNew) await c.updateWorldInfoList();
        c.reloadWorldInfoEditor?.(name);
    },
};

// ---------------------------------------------------------------------------

function entryView(e, { full = false } = {}) {
    const content = String(e.content ?? '');
    const v = {
        uid: e.uid,
        title: e.comment ?? '',
        keys: e.key ?? [],
        secondary_keys: e.keysecondary ?? [],
        enabled: !e.disable,
        constant: !!e.constant,
        position: nameOf(POSITIONS, e.position) ?? e.position,
        depth: e.depth,
        order: e.order,
        tokens: estimateTokens(content),
    };
    if ((e.keysecondary ?? []).length) v.secondary_logic = nameOf(LOGIC, e.selectiveLogic) ?? e.selectiveLogic;
    if (e.position === 4) v.role = nameOf(ROLES, e.role) ?? e.role;
    if (e.probability !== undefined && e.probability !== 100) v.probability = e.probability;
    if (e.group) v.group = e.group;
    if (full) {
        v.content = content;
        for (const [k, f] of [['case_sensitive', 'caseSensitive'], ['match_whole_words', 'matchWholeWords'], ['scan_depth', 'scanDepth'], ['sticky', 'sticky'], ['cooldown', 'cooldown'], ['delay', 'delay']]) {
            if (e[f] !== null && e[f] !== undefined) v[k] = e[f];
        }
        if (e.excludeRecursion) v.exclude_recursion = true;
        if (e.preventRecursion) v.prevent_recursion = true;
    } else v.preview = content.length > 160 ? `${content.slice(0, 160)}…` : content;
    return v;
}

function applyEntryInput(entry, input) {
    const set = (field, v) => { if (v !== undefined) entry[field] = v; };
    set('comment', input.title);
    set('key', input.keys);
    set('keysecondary', input.secondary_keys);
    if (input.secondary_keys !== undefined) entry.selective = input.secondary_keys.length > 0;
    set('content', input.content);
    if (input.enabled !== undefined) entry.disable = !input.enabled;
    set('constant', input.constant);
    if (input.secondary_logic !== undefined) entry.selectiveLogic = LOGIC[input.secondary_logic];
    if (input.position !== undefined) entry.position = POSITIONS[input.position];
    set('depth', input.depth);
    if (input.role !== undefined) entry.role = ROLES[input.role];
    set('order', input.order);
    if (input.probability !== undefined) { entry.probability = input.probability; entry.useProbability = true; }
    set('group', input.group);
    set('caseSensitive', input.case_sensitive);
    set('matchWholeWords', input.match_whole_words);
    set('scanDepth', input.scan_depth);
    set('sticky', input.sticky);
    set('cooldown', input.cooldown);
    set('delay', input.delay);
    set('excludeRecursion', input.exclude_recursion);
    set('preventRecursion', input.prevent_recursion);
}

/** Which book "my lorebook" means when none is named: the open character's, then the chat's. */
function linkedBooks() {
    const c = ctx();
    const out = [];
    const ch = currentCharacter();
    const charBook = ch?.data?.extensions?.world;
    if (charBook) out.push({ name: charBook, via: 'character' });
    const chatBook = c.chatMetadata?.world_info;
    if (chatBook) out.push({ name: chatBook, via: 'chat' });
    return out;
}

async function resolveBook(name, { mustExist = true } = {}) {
    const names = await bookNames({ refresh: true });
    let wanted = String(name ?? '').trim();
    if (!wanted) {
        const linked = linkedBooks().filter(b => names.includes(b.name));
        if (linked.length === 1 || (linked.length > 1 && new Set(linked.map(b => b.name)).size === 1)) return linked[0].name;
        if (linked.length > 1) throw new ToolError(`More than one lorebook is linked here (${linked.map(b => `${b.name} via ${b.via}`).join(', ')}). Say which one.`);
        throw new ToolError('No lorebook is linked to the open character or chat, and none was named.', { hint: `Name one of: ${names.slice(0, 30).join(', ') || '(none exist)'}, or create one with create_lorebook.` });
    }
    const exact = names.find(n => n === wanted) ?? names.find(n => n.toLowerCase() === wanted.toLowerCase());
    if (exact) return exact;
    if (!mustExist) return wanted;
    const sub = names.filter(n => n.toLowerCase().includes(wanted.toLowerCase()));
    if (sub.length === 1) return sub[0];
    throw new ToolError(`No lorebook called "${wanted}".`, { hint: `Existing: ${names.slice(0, 30).join(', ') || '(none)'}.` });
}

async function loadBook(name) {
    const data = await ctx().loadWorldInfo(name);
    if (!data?.entries) throw new ToolError(`The lorebook "${name}" could not be read.`);
    return data;
}

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const ENTRY_PROPS = {
    title: str('Entry title / memo shown in the editor.'),
    keys: { type: 'array', items: { type: 'string' }, description: 'Primary trigger keywords.' },
    secondary_keys: { type: 'array', items: { type: 'string' }, description: 'Optional secondary keywords; see secondary_logic.' },
    secondary_logic: { type: 'string', enum: Object.keys(LOGIC), description: 'How secondary keys combine with the primary ones.' },
    content: str('The text inserted when the entry triggers.'),
    enabled: { type: 'boolean' },
    constant: { type: 'boolean', description: 'Always inserted, ignoring keys.' },
    position: { type: 'string', enum: Object.keys(POSITIONS) },
    depth: { type: 'integer', minimum: 0, description: 'For position at_depth.' },
    role: { type: 'string', enum: Object.keys(ROLES), description: 'For position at_depth.' },
    order: { type: 'integer', description: 'Insertion order; higher is later/closer to the end.' },
    probability: { type: 'integer', minimum: 0, maximum: 100 },
    group: str('Inclusion group name.'),
    case_sensitive: { type: 'boolean' },
    match_whole_words: { type: 'boolean' },
    scan_depth: { type: 'integer', minimum: 0 },
    sticky: { type: 'integer', minimum: 0 },
    cooldown: { type: 'integer', minimum: 0 },
    delay: { type: 'integer', minimum: 0 },
    exclude_recursion: { type: 'boolean' },
    prevent_recursion: { type: 'boolean' },
};

export function lorebookDomain() {
    const tools = [
        defineTool({
            name: 'list_lorebooks',
            description: 'List lorebook names, and which ones are linked to the open character and chat.',
            parameters: { type: 'object', additionalProperties: false, properties: {} },
            run: async () => ({ books: await bookNames({ refresh: true }), linked: linkedBooks() }),
        }),

        defineTool({
            name: 'get_lorebook',
            description: 'List the entries of a lorebook (compact: title, keys, preview). Use get_lorebook_entry for the full text of one. Omit "book" for the lorebook linked to the open character or chat.',
            parameters: { type: 'object', additionalProperties: false, properties: { book: str('Lorebook name.'), query: str('Only entries whose title, keys or content contain this.'), limit: { type: 'integer', minimum: 1, maximum: 200, default: 60 }, offset: { type: 'integer', minimum: 0, default: 0 } } },
            run: async ({ book, query, limit, offset }) => {
                const name = await resolveBook(book);
                const data = await loadBook(name);
                let entries = Object.values(data.entries);
                if (query) {
                    const q = query.toLowerCase();
                    entries = entries.filter(e => `${e.comment}\n${(e.key ?? []).join(' ')}\n${e.content}`.toLowerCase().includes(q));
                }
                return { book: name, total: entries.length, entries: entries.slice(offset, offset + limit).map(e => entryView(e)) };
            },
        }),

        defineTool({
            name: 'get_lorebook_entry',
            description: 'Read one lorebook entry in full, by uid.',
            parameters: { type: 'object', additionalProperties: false, required: ['uid'], properties: { book: str('Lorebook name. Omit for the linked one.'), uid: { type: 'integer' } } },
            run: async ({ book, uid }) => {
                const name = await resolveBook(book);
                const e = (await loadBook(name)).entries[uid];
                if (!e) throw new ToolError(`No entry with uid ${uid} in "${name}".`);
                return { book: name, entry: entryView(e, { full: true }) };
            },
        }),

        defineTool({
            name: 'create_lorebook',
            description: 'Create a new, empty lorebook.',
            risk: RISK.WRITE,
            parameters: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: str('New lorebook name.', { minLength: 1, maxLength: 120 }) } },
            summarize: (a) => `Create lorebook "${a.name}"`,
            touches: async (a) => {
                const names = await bookNames({ refresh: true });
                if (names.some(n => n.toLowerCase() === a.name.toLowerCase())) throw new ToolError(`A lorebook called "${a.name}" already exists.`);
                return [{ kind: 'lorebook', key: a.name, label: `Lorebook · ${a.name}` }];
            },
            run: async ({ name }) => {
                await ctx().saveWorldInfo(name, { entries: {} }, true);
                await ctx().updateWorldInfoList();
                return { book: name };
            },
        }),

        defineTool({
            name: 'upsert_lorebook_entries',
            description: 'Create and/or edit lorebook entries in one call. An item without "uid" creates a new entry; an item with "uid" changes only the fields you pass. Omit "book" for the lorebook linked to the open character or chat. If the book does not exist and create_if_missing is true it is created.',
            risk: RISK.WRITE,
            parameters: {
                type: 'object', additionalProperties: false, required: ['entries'],
                properties: {
                    book: str('Lorebook name.'),
                    create_if_missing: { type: 'boolean', default: false },
                    entries: { type: 'array', minItems: 1, items: { type: 'object', properties: { uid: { type: 'integer', description: 'Existing entry to change. Omit to create.' }, ...ENTRY_PROPS } } },
                },
            },
            summarize: (a) => `Lorebook ${a.book ?? '(linked)'}: ${a.entries.length} entr${a.entries.length === 1 ? 'y' : 'ies'} (${a.entries.map(e => e.title ?? (e.uid !== undefined ? `#${e.uid}` : 'new')).slice(0, 3).join(', ')}${a.entries.length > 3 ? ', …' : ''})`,
            touches: async (a) => {
                const name = await resolveBook(a.book, { mustExist: !a.create_if_missing });
                a.__book = name;
                return [{ kind: 'lorebook', key: name, label: `Lorebook · ${name}` }];
            },
            run: async (a) => {
                const name = a.__book;
                const exists = (await bookNames()).includes(name);
                if (!exists && !a.create_if_missing) throw new ToolError(`No lorebook called "${name}".`);
                const data = exists ? await loadBook(name) : { entries: {} };
                const template = await entryTemplate();
                const nextDisplay = () => Object.values(data.entries).reduce((m, e) => Math.max(m, Number(e.displayIndex) || 0), -1) + 1;
                const results = [];
                for (const input of a.entries) {
                    const { uid, ...rest } = input;
                    if (uid !== undefined) {
                        const e = data.entries[uid];
                        if (!e) throw new ToolError(`No entry with uid ${uid} in "${name}".`);
                        applyEntryInput(e, rest);
                        results.push({ uid, action: 'updated' });
                    } else {
                        if (rest.content === undefined && rest.title === undefined && rest.keys === undefined) throw new ToolError('A new entry needs at least a title, keys or content.');
                        let newUid = 0;
                        while (newUid in data.entries) newUid++;
                        const e = { uid: newUid, ...deepClone(template), displayIndex: nextDisplay() };
                        applyEntryInput(e, rest);
                        data.entries[newUid] = e;
                        results.push({ uid: newUid, action: 'created', title: e.comment });
                    }
                }
                await ctx().saveWorldInfo(name, data, true);
                if (!exists) await ctx().updateWorldInfoList();
                ctx().reloadWorldInfoEditor?.(name);
                return { book: name, results };
            },
        }),

        defineTool({
            name: 'delete_lorebook_entries',
            description: 'Remove entries from a lorebook by uid. Undoable.',
            risk: RISK.WRITE,
            parameters: { type: 'object', additionalProperties: false, required: ['uids'], properties: { book: str('Lorebook name. Omit for the linked one.'), uids: { type: 'array', minItems: 1, items: { type: 'integer' } } } },
            summarize: (a) => `Delete ${a.uids.length} lorebook entr${a.uids.length === 1 ? 'y' : 'ies'} from ${a.book ?? '(linked)'}`,
            touches: async (a) => { const name = await resolveBook(a.book); a.__book = name; return [{ kind: 'lorebook', key: name, label: `Lorebook · ${name}` }]; },
            run: async (a) => {
                const data = await loadBook(a.__book);
                const missing = a.uids.filter(u => !(u in data.entries));
                if (missing.length) throw new ToolError(`No entries with uid ${missing.join(', ')} in "${a.__book}". Nothing was deleted.`);
                for (const u of a.uids) delete data.entries[u];
                await ctx().saveWorldInfo(a.__book, data, true);
                ctx().reloadWorldInfoEditor?.(a.__book);
                return { book: a.__book, deleted: a.uids };
            },
        }),

        defineTool({
            name: 'delete_lorebook',
            description: 'Delete a whole lorebook. Undoable (the full book is restored).',
            risk: RISK.DESTRUCTIVE,
            parameters: { type: 'object', additionalProperties: false, required: ['book'], properties: { book: str('Lorebook name.') } },
            summarize: (a) => `Delete lorebook "${a.book}"`,
            touches: async (a) => { const name = await resolveBook(a.book); a.__book = name; return [{ kind: 'lorebook', key: name, label: `Lorebook · ${name}` }]; },
            run: async (a) => {
                await lorebookHandler.write(a.__book, null);
                return { deleted: a.__book };
            },
        }),
    ];
    return { resources: { lorebook: lorebookHandler }, tools };
}
