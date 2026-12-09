// Stagehand: house style. Per-type writing instructions the user can edit; they are folded into the system prompt so
// "make a card" and "make a lorebook entry" come out the way the user likes without repeating it every time.

export const STYLE_TYPES = Object.freeze({
    general: { label: 'Everyday voice', applies: 'How Stagehand talks to you and reports changes.' },
    card: { label: 'Character cards', applies: 'Descriptions, first messages, example dialogue, greetings.' },
    lorebook: { label: 'Lorebook entries', applies: 'Keys, content, insertion settings.' },
    preset: { label: 'Preset prompts', applies: 'Prompts added to a Chat Completion preset.' },
    persona: { label: 'Personas', applies: 'Your own persona descriptions.' },
    note: { label: 'Author\'s notes', applies: 'Better Author\'s Note entries and the built-in note.' },
    summary: { label: 'Summaries', applies: 'Chat summaries and recaps.' },
});

export const DEFAULT_STYLES = Object.freeze({
    general: 'Be direct and brief. After you change something, say what changed and where in one or two lines. Ask a question only when a missing detail would change the result.',
    card: 'Write in plain prose with no markdown headings. The description covers appearance, background and manner. The first message shows the character\'s voice and sets a scene. Never write {{user}}\'s words, thoughts or actions. Use {{char}} and {{user}} instead of names where the user is meant.',
    lorebook: 'One idea per entry. Keys are 2 to 6 short words or phrases the story will actually say, including nicknames and spellings. Content is compact third-person fact, not instructions to the model. Leave "constant" off unless asked.',
    preset: 'Prompts are short, imperative and self-contained. Give each a clear name. Do not repeat what other prompts in the preset already say.',
    persona: 'Describe {{user}} as plain third-person facts. No instructions to the model.',
    note: 'Author\'s notes are short steering reminders in plain imperative language, under 80 words.',
    summary: 'Past tense, third person, neutral. Keep names, promises, injuries, locations and unresolved threads. No commentary or judgement.',
});

/** Fills in anything missing; unknown keys are dropped. */
export function normalizeStyles(raw) {
    const out = {};
    for (const key of Object.keys(STYLE_TYPES)) {
        const r = raw?.[key];
        out[key] = {
            enabled: r?.enabled !== false,
            text: typeof r?.text === 'string' ? r.text.slice(0, 4000) : DEFAULT_STYLES[key],
        };
    }
    return out;
}

/** The text block for the system prompt. Disabled and empty styles are left out. */
export function styleBlock(styles) {
    const lines = [];
    for (const [key, meta] of Object.entries(STYLE_TYPES)) {
        const s = styles?.[key];
        if (!s?.enabled || !s.text.trim()) continue;
        lines.push(`- ${meta.label}: ${s.text.trim()}`);
    }
    if (!lines.length) return '';
    return `HOUSE STYLE (the user's standing preferences; follow them for the matching kind of work unless this message says otherwise):\n${lines.join('\n')}`;
}

// ---------------------------------------------------------------- custom blocks
// Blocks are the user's own standing instructions, as many as they like. Each has a scope:
//   always: sent with every request.
//   card:   sent only while that character card is the open chat (a fixed, mechanical check).
//   when:   sent always, labelled with a situation the user described; the model judges whether it applies.

export const BLOCK_SCOPES = Object.freeze({
    always: 'Always',
    card: 'Only with one card open',
    when: 'When a situation applies',
});
export const MAX_BLOCK_CHARS = 8000;
export const MAX_BLOCK_TITLE = 80;

export function newBlock(over = {}) {
    const id = globalThis.crypto?.randomUUID?.() ?? `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    return normalizeBlock({ id, title: 'New block', enabled: true, scope: 'always', text: '', ...over });
}

function normalizeBlock(r) {
    const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
    return {
        id: str(r.id, 64) || newBlock().id,
        title: str(r.title, MAX_BLOCK_TITLE),
        enabled: r.enabled !== false,
        scope: Object.hasOwn(BLOCK_SCOPES, r.scope) ? r.scope : 'always',
        avatar: str(r.avatar, 300),
        avatarName: str(r.avatarName, 200),
        when: str(r.when, 400),
        text: str(r.text, MAX_BLOCK_CHARS),
    };
}

/** Keeps the list order, drops junk entries and duplicate ids. No limit on how many blocks there are. */
export function normalizeBlocks(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const r of raw) {
        if (!r || typeof r !== 'object') continue;
        const b = normalizeBlock(r);
        if (seen.has(b.id)) b.id = newBlock().id;
        seen.add(b.id);
        out.push(b);
    }
    return out;
}

/** Whether a block applies in the given environment right now (the mechanical part). */
export function blockActive(b, env = {}) {
    if (!b.enabled || !b.text.trim()) return false;
    if (b.scope === 'card') return !!b.avatar && !env.group && env.character?.avatar === b.avatar;
    if (b.scope === 'when') return true;
    return true;
}

/** The prompt text for all active custom blocks, or '' when none apply. */
export function customBlocksText(blocks, env = {}) {
    const parts = [];
    for (const b of blocks ?? []) {
        if (!blockActive(b, env)) continue;
        const name = b.title.trim() || 'Untitled';
        let head = `[${name}]`;
        if (b.scope === 'card') head += ` (active: ${b.avatarName || b.avatar} is open)`;
        else if (b.scope === 'when') head += ` (use only when: ${b.when.trim() || 'the title fits the task'})`;
        parts.push(`${head}\n${b.text.trim()}`);
    }
    if (!parts.length) return '';
    return `CUSTOM BLOCKS (the user's own instructions. Follow each one where it applies; a block marked "use only when" does not apply outside that situation.)\n\n${parts.join('\n\n')}`;
}
