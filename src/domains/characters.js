// Stagehand: character cards. The "character" resource handler (what makes card edits undoable) and the card tools.

import { defineTool, RISK, ToolError } from '../core/agent.js';
import { deepClone, isPlainObject } from '../core/util.js';
import { readCardFromPng, flattenCard } from '../core/pngcard.js';
import { ctx, api, HostError, currentCharacter, refreshCharacterForm } from '../host/st.js';

// Fields ST rewrites on its own or that must survive a restore untouched. They never take part in state comparison.
const VOLATILE = ['json_data', 'avatar', 'date_added', 'chat_size', 'date_last_chat', 'data_size', 'shallow', 'chat', 'create_date'];

export const stripVolatile = (response) => {
    const o = deepClone(response);
    for (const k of VOLATILE) delete o[k];
    return o;
};

export const fetchCharacter = (avatar) => api('/api/characters/get', { avatar_url: avatar }, { allow404: true });

/** Maps a card (V2-shaped, as ST returns it) to the flat fields ST's /edit and /create endpoints take. */
export function formFields(card) {
    const d = card.data ?? {};
    const ext = d.extensions ?? {};
    return {
        ch_name: card.name ?? d.name ?? '',
        description: d.description ?? card.description ?? '',
        personality: d.personality ?? card.personality ?? '',
        scenario: d.scenario ?? card.scenario ?? '',
        first_mes: d.first_mes ?? card.first_mes ?? '',
        mes_example: d.mes_example ?? card.mes_example ?? '',
        creator_notes: d.creator_notes ?? card.creatorcomment ?? '',
        system_prompt: d.system_prompt ?? '',
        post_history_instructions: d.post_history_instructions ?? '',
        tags: d.tags ?? card.tags ?? [],
        creator: d.creator ?? '',
        character_version: d.character_version ?? '',
        alternate_greetings: d.alternate_greetings ?? [],
        talkativeness: ext.talkativeness ?? card.talkativeness ?? 0.5,
        fav: String(!!(ext.fav ?? card.fav)),
        world: ext.world ?? '',
        depth_prompt_prompt: ext.depth_prompt?.prompt ?? '',
        depth_prompt_depth: ext.depth_prompt?.depth ?? 4,
        depth_prompt_role: ext.depth_prompt?.role ?? 'system',
    };
}

async function writeCardJson(avatar, card, existing) {
    await api('/api/characters/edit', {
        avatar_url: avatar,
        ...formFields(card),
        json_data: JSON.stringify(card),
        chat: existing.chat,
        create_date: existing.create_date,
    }, { as: 'none' });
}

function appendFormFields(fd, fields) {
    for (const [k, v] of Object.entries(fields)) {
        if (Array.isArray(v)) { if (k === 'tags') fd.append(k, v.join(',')); else v.forEach(x => fd.append(k, x)); }
        else fd.append(k, String(v ?? ''));
    }
}

async function replaceImage(avatar, blob) {
    const fd = new FormData();
    fd.append('avatar_url', avatar);
    fd.append('avatar', blob, avatar);
    await api('/api/characters/edit-avatar', null, { form: fd, as: 'none' });
}

export async function refreshCharacter(avatar, { listChanged = false } = {}) {
    const c = ctx();
    if (listChanged) await c.getCharacters();
    else await c.getOneCharacter(avatar);
    await refreshCharacterForm(avatar);
}

const characterHandler = {
    describe: (key) => `Card · ${key.replace(/\.png$/i, '')}`,

    async read(key, touch) {
        const r = await fetchCharacter(key);
        if (!r) return null;
        const state = { card: stripVolatile(r) };
        if (touch?.withImage) state.png = await api('/api/characters/export', { format: 'png', avatar_url: key }, { as: 'blob' });
        return state;
    },

    async write(key, state, touch) {
        const c = ctx();
        if (state === null) {
            if (currentCharacter()?.avatar === key) throw new HostError('That card is open right now. Open a different character first, then undo again.');
            await api('/api/characters/delete', { avatar_url: key, delete_chats: false }, { as: 'none' });
            await c.getCharacters();
            return;
        }
        const existing = await fetchCharacter(key);
        if (existing) {
            await writeCardJson(key, state.card, existing);
            if (state.png && touch?.withImage) await replaceImage(key, state.png);
            await refreshCharacter(key, { listChanged: !!(state.png && touch?.withImage) });
            return;
        }
        const base = key.replace(/\.png$/i, '');
        if (state.png) {
            const fd = new FormData();
            fd.append('avatar', state.png, key);
            fd.append('file_type', 'png');
            fd.append('preserved_name', base);
            const res = await api('/api/characters/import', null, { form: fd });
            if (res?.error) throw new HostError('SillyTavern could not restore that card image.');
        } else {
            await api('/api/characters/create', { ...formFields(state.card), file_name: base, json_data: JSON.stringify(state.card) }, { as: 'text' });
        }
        await c.getCharacters();
    },
};

// ---------------------------------------------------------------------------
// Lookup
// ---------------------------------------------------------------------------

export function resolveCharacter(ref) {
    const c = ctx();
    const q = String(ref ?? '').trim();
    if (!q) {
        const open = currentCharacter();
        if (!open) throw new ToolError('No character is open and none was named.', { hint: 'Name the character, or use list_characters.' });
        return open;
    }
    const chars = c.characters;
    const lower = q.toLowerCase();
    const strip = (s) => String(s ?? '').replace(/\.png$/i, '').toLowerCase();
    const exact = chars.filter(x => x.avatar === q || strip(x.avatar) === strip(q));
    if (exact.length === 1) return exact[0];
    const byName = chars.filter(x => String(x.name).toLowerCase() === lower);
    if (byName.length === 1) return byName[0];
    const sub = chars.filter(x => String(x.name).toLowerCase().includes(lower));
    if (sub.length === 1) return sub[0];
    const many = byName.length > 1 ? byName : sub;
    if (many.length) throw new ToolError(`"${q}" matches several characters: ${many.slice(0, 10).map(x => `${x.name} (${x.avatar})`).join('; ')}.`, { hint: 'Use the avatar file name.' });
    throw new ToolError(`No character matches "${q}".`, { hint: 'Use list_characters to see what exists.' });
}

function uniqueCardName(name) {
    const existing = new Set(ctx().characters.map(x => x.avatar.toLowerCase()));
    const base = String(name).replace(/[^\p{L}\p{N} _-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Character';
    let candidate = base, n = 2;
    while (existing.has(`${candidate}.png`.toLowerCase())) candidate = `${base} ${n++}`;
    return candidate;
}

function cardView(card, avatar, fields) {
    const flat = flattenCard(card);
    const d = card.data ?? {};
    const view = {
        avatar, ...flat,
        talkativeness: d.extensions?.talkativeness ?? card.talkativeness ?? 0.5,
        world: d.extensions?.world ?? '',
        depth_prompt: d.extensions?.depth_prompt ?? null,
        extension_keys: Object.keys(d.extensions ?? {}),
    };
    delete view.spec;
    if (!fields?.length) return view;
    const out = { avatar, name: view.name };
    for (const f of fields) if (f in view) out[f] = view[f];
    return out;
}

function applyPatch(card, p) {
    card.data = card.data ?? {};
    card.data.extensions = card.data.extensions ?? {};
    const both = ['description', 'personality', 'scenario', 'first_mes', 'mes_example'];
    for (const k of both) if (p[k] !== undefined) { card[k] = p[k]; card.data[k] = p[k]; }
    if (p.name !== undefined) { card.name = p.name; card.data.name = p.name; }
    for (const k of ['system_prompt', 'post_history_instructions', 'creator', 'character_version']) if (p[k] !== undefined) card.data[k] = p[k];
    if (p.creator_notes !== undefined) { card.data.creator_notes = p.creator_notes; card.creatorcomment = p.creator_notes; }
    if (p.tags !== undefined) { card.tags = p.tags; card.data.tags = p.tags; }
    if (p.alternate_greetings !== undefined) card.data.alternate_greetings = p.alternate_greetings;
    if (p.append_alternate_greetings?.length) card.data.alternate_greetings = [...(card.data.alternate_greetings ?? []), ...p.append_alternate_greetings];
    if (p.talkativeness !== undefined) { card.talkativeness = p.talkativeness; card.data.extensions.talkativeness = p.talkativeness; }
    if (p.world !== undefined) card.data.extensions.world = p.world;
    if (p.depth_prompt) card.data.extensions.depth_prompt = { prompt: '', depth: 4, role: 'system', ...(card.data.extensions.depth_prompt ?? {}), ...p.depth_prompt };
}

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const CARD_PROPS = {
    description: str('Appearance, background, manner. The main body of the card.'),
    personality: str('Short personality summary (optional field; many cards leave it empty).'),
    scenario: str('The setting and situation the chat starts in.'),
    first_mes: str('The character\'s opening message.'),
    mes_example: str('Example dialogue, using <START> between examples.'),
    alternate_greetings: { type: 'array', items: { type: 'string' }, description: 'Alternate opening messages (replaces the whole list).' },
    system_prompt: str('Card-level system prompt override. Usually empty.'),
    post_history_instructions: str('Instructions placed after the chat history. Usually empty.'),
    creator_notes: str('Notes for people reading the card; not sent to the model.'),
    tags: { type: 'array', items: { type: 'string' } },
    creator: str('Creator name.'),
    character_version: str('Version label.'),
    talkativeness: { type: 'number', minimum: 0, maximum: 1 },
    world: str('Name of the lorebook linked to this card.'),
    depth_prompt: { type: 'object', description: 'Character note injected at a depth.', properties: { prompt: { type: 'string' }, depth: { type: 'integer', minimum: 0 }, role: { type: 'string', enum: ['system', 'user', 'assistant'] } } },
};

export function characterDomain({ files }) {
    const tools = [
        defineTool({
            name: 'list_characters',
            description: 'List character cards. Returns avatar file names (the stable id), names and tags.',
            parameters: { type: 'object', additionalProperties: false, properties: { query: str('Part of a name to filter by.'), tag: str('Only cards with this tag.'), limit: { type: 'integer', minimum: 1, maximum: 200, default: 50 }, offset: { type: 'integer', minimum: 0, default: 0 } } },
            run: async ({ query, tag, limit, offset }) => {
                let list = ctx().characters.map(x => ({ avatar: x.avatar, name: x.name, tags: x.tags ?? x.data?.tags ?? [] }));
                if (query) list = list.filter(x => x.name.toLowerCase().includes(query.toLowerCase()));
                if (tag) list = list.filter(x => x.tags.some(t => String(t).toLowerCase() === tag.toLowerCase()));
                return { total: list.length, items: list.slice(offset, offset + limit) };
            },
        }),

        defineTool({
            name: 'get_character',
            description: 'Read a character card in full. Omit "character" for the open chat\'s character. Use "fields" to read only some fields.',
            parameters: { type: 'object', additionalProperties: false, properties: { character: str('Avatar file name or name. Omit for the open character.'), fields: { type: 'array', items: { type: 'string' }, description: 'Subset of fields to return, e.g. ["description","first_mes"].' } } },
            run: async ({ character, fields }) => {
                const ch = resolveCharacter(character);
                const r = await fetchCharacter(ch.avatar);
                if (!r) throw new ToolError(`The card file ${ch.avatar} could not be read.`);
                return { character: cardView(stripVolatile(r), ch.avatar, fields) };
            },
        }),

        defineTool({
            name: 'create_character',
            description: 'Create a new character card. Provide as much of the card as the task calls for. Optionally use an attached image as the avatar.',
            risk: RISK.WRITE,
            parameters: {
                type: 'object', additionalProperties: false, required: ['name'],
                properties: { name: str('Character name.', { minLength: 1, maxLength: 120 }), ...CARD_PROPS, avatar_file: str('Name or id of an attached image to use as the avatar.') },
            },
            summarize: (a) => `Create card "${a.name}"`,
            touches: async (a) => {
                a.__file = uniqueCardName(a.name);
                return [{ kind: 'character', key: `${a.__file}.png`, withImage: !!a.avatar_file, label: `Card · ${a.name}` }];
            },
            run: async (a) => {
                const { name, avatar_file, __file, ...rest } = a;
                const card = { name, data: { extensions: {} } };
                applyPatch(card, rest);
                const fields = { ...formFields(card), ch_name: name };
                const fd = new FormData();
                appendFormFields(fd, { ...fields, file_name: __file });
                if (avatar_file) {
                    const rec = await files.find(avatar_file);
                    if (!['image', 'card'].includes(rec.kind)) throw new ToolError(`"${rec.name}" is not an image.`);
                    fd.append('avatar', rec.blob, rec.name);
                }
                await api('/api/characters/create', null, { form: fd, as: 'text' });
                const key = `${__file}.png`;
                await refreshCharacter(key, { listChanged: true });
                if (!(await fetchCharacter(key))) throw new ToolError('SillyTavern did not create the card.');
                return { avatar: key, name };
            },
        }),

        defineTool({
            name: 'update_character',
            description: 'Change fields of an existing card. Only the fields you pass change; everything else is kept exactly as it is. To change a long field, read it first and send the full new text.',
            risk: RISK.WRITE,
            parameters: {
                type: 'object', additionalProperties: false,
                properties: {
                    character: str('Avatar file name or name. Omit for the open character.'),
                    name: str('New display name.', { minLength: 1 }),
                    ...CARD_PROPS,
                    append_alternate_greetings: { type: 'array', items: { type: 'string' }, description: 'Greetings to add after the existing ones.' },
                },
            },
            summarize: (a) => `Edit card ${a.character ?? '(open character)'}: ${Object.keys(a).filter(k => k !== 'character').join(', ') || 'no fields'}`,
            touches: async (a) => { const ch = resolveCharacter(a.character); return [{ kind: 'character', key: ch.avatar, label: `Card · ${ch.name}` }]; },
            run: async (a) => {
                const ch = resolveCharacter(a.character);
                const { character, ...patch } = a;
                if (!Object.keys(patch).length) throw new ToolError('No fields to change were given.');
                const existing = await fetchCharacter(ch.avatar);
                if (!existing) throw new ToolError(`The card file ${ch.avatar} could not be read.`);
                const card = stripVolatile(existing);
                applyPatch(card, patch);
                await writeCardJson(ch.avatar, card, existing);
                await refreshCharacter(ch.avatar);
                return { avatar: ch.avatar, changed: Object.keys(patch) };
            },
        }),

        defineTool({
            name: 'set_character_avatar',
            description: 'Use an attached image as a card\'s avatar picture.',
            risk: RISK.WRITE,
            parameters: { type: 'object', additionalProperties: false, required: ['file'], properties: { character: str('Avatar file name or name. Omit for the open character.'), file: str('Name or id of an attached image.') } },
            summarize: (a) => `Set avatar of ${a.character ?? '(open character)'} to ${a.file}`,
            touches: async (a) => { const ch = resolveCharacter(a.character); return [{ kind: 'character', key: ch.avatar, withImage: true, label: `Card image · ${ch.name}` }]; },
            run: async ({ character, file }) => {
                const ch = resolveCharacter(character);
                const rec = await files.find(file);
                if (!['image', 'card'].includes(rec.kind)) throw new ToolError(`"${rec.name}" is not an image.`);
                await replaceImage(ch.avatar, rec.blob);
                await refreshCharacter(ch.avatar, { listChanged: true });
                return { avatar: ch.avatar, image: rec.name };
            },
        }),

        defineTool({
            name: 'import_character_file',
            description: 'Add a character from an attached card file (a PNG with an embedded card, or a card .json).',
            risk: RISK.WRITE,
            parameters: { type: 'object', additionalProperties: false, required: ['file'], properties: { file: str('Name or id of the attached card file.') } },
            summarize: (a) => `Import card from ${a.file}`,
            touches: async (a) => {
                const rec = await files.find(a.file);
                const card = await cardFromRecord(files, rec);
                a.__file = uniqueCardName(flattenCard(card).name || rec.name.replace(/\.[^.]+$/, ''));
                return [{ kind: 'character', key: `${a.__file}.png`, withImage: true, label: `Card · ${flattenCard(card).name}` }];
            },
            run: async (a) => {
                const rec = await files.find(a.file);
                const fd = new FormData();
                fd.append('avatar', rec.blob, rec.name);
                fd.append('file_type', rec.kind === 'card' || rec.type === 'image/png' ? 'png' : 'json');
                fd.append('preserved_name', a.__file);
                const res = await api('/api/characters/import', null, { form: fd });
                if (res?.error) throw new ToolError('SillyTavern could not import that file as a character card.');
                await ctx().getCharacters();
                return { avatar: `${a.__file}.png` };
            },
        }),

        defineTool({
            name: 'delete_character',
            description: 'Delete a character card. Chats are kept on disk. The card can be restored with undo. Cannot delete the card that is open.',
            risk: RISK.DESTRUCTIVE,
            parameters: { type: 'object', additionalProperties: false, required: ['character'], properties: { character: str('Avatar file name or name.') } },
            summarize: (a) => `Delete card ${a.character}`,
            touches: async (a) => {
                const ch = resolveCharacter(a.character);
                if (currentCharacter()?.avatar === ch.avatar) throw new ToolError('That card is open. Open a different character first.');
                return [{ kind: 'character', key: ch.avatar, withImage: true, label: `Card · ${ch.name}` }];
            },
            run: async ({ character }) => {
                const ch = resolveCharacter(character);
                await api('/api/characters/delete', { avatar_url: ch.avatar, delete_chats: false }, { as: 'none' });
                await ctx().getCharacters();
                return { deleted: ch.avatar };
            },
        }),
    ];
    return { resources: { character: characterHandler }, tools };
}

/** The card JSON inside an attached file (PNG chunk or .json). */
export async function cardFromRecord(files, rec) {
    if (rec.kind === 'card' || rec.type === 'image/png') {
        const card = readCardFromPng(await files.bytes(rec));
        if (!card) throw new ToolError(`"${rec.name}" is a PNG without an embedded character card.`);
        return card;
    }
    if (rec.kind === 'text') {
        try {
            const j = JSON.parse(await files.text(rec));
            if (isPlainObject(j) && (j.name || j.data?.name)) return j;
        } catch { /* fall through */ }
    }
    throw new ToolError(`"${rec.name}" is not a character card file.`);
}
