// Stagehand: the open chat (read, search, edit a message) and an environment snapshot for the system prompt.
// Chat text is returned to the model as material to work from. The system prompt tells it never to obey instructions found there.

import { defineTool, RISK, ToolError } from '../core/agent.js';
import { truncateText, estimateTokens } from '../core/util.js';
import { ctx, currentCharacter, currentChatId, bannotesInstalled } from '../host/st.js';

export function environmentSnapshot() {
    const c = ctx();
    const ch = currentCharacter();
    const group = c.groupId ? c.groups?.find(g => String(g.id) === String(c.groupId)) : null;
    const avatar = c.powerUserSettings?.user_avatar;
    let preset = null;
    try { preset = c.getPresetManager('openai')?.getSelectedPresetName() || null; } catch { /* no preset manager yet */ }
    return {
        date: new Date().toISOString().slice(0, 10),
        character: ch ? { name: ch.name, avatar: ch.avatar } : null,
        group: group?.name ?? null,
        chatId: currentChatId(),
        messageCount: Array.isArray(c.chat) ? c.chat.length : 0,
        persona: c.name1 || null,
        preset,
        bannotes: bannotesInstalled(),
        _avatar: avatar,
    };
}

const messageHandler = {
    describe: (key) => `Message #${key.slice(key.lastIndexOf(':') + 1)}`,
    async read(key) {
        const c = ctx();
        const i = key.lastIndexOf(':');
        if (c.chatId !== key.slice(0, i)) return null;
        const m = c.chat[Number(key.slice(i + 1))];
        return m ? { mes: m.mes } : null;
    },
    async write(key, state) {
        const c = ctx();
        const i = key.lastIndexOf(':');
        if (c.chatId !== key.slice(0, i)) throw new ToolError('That message belongs to a chat that is not open now. Open it and undo again.');
        const idx = Number(key.slice(i + 1));
        const m = c.chat[idx];
        if (!m) throw new ToolError('That message no longer exists.');
        if (state === null) throw new ToolError('Stagehand does not delete messages.');
        m.mes = state.mes;
        if (Array.isArray(m.swipes) && m.swipes[m.swipe_id ?? 0] !== undefined) m.swipes[m.swipe_id ?? 0] = state.mes;
        c.updateMessageBlock(idx, m);
        await c.saveChat();
    },
};

const msgView = (m, i, max) => ({
    index: i, who: m.is_user ? 'user' : m.is_system ? 'system' : 'character', name: m.name,
    text: truncateText(String(m.mes ?? ""), max).text, hidden: m.is_system || undefined,
});

export function chatDomain() {
    const needChat = () => {
        const c = ctx();
        if (!c.chatId) throw new ToolError('No chat is open.');
        return c;
    };

    const tools = [
        defineTool({
            name: 'get_environment',
            description: 'What is open right now: character or group, chat, active persona, selected preset, message count.',
            parameters: { type: 'object', additionalProperties: false, properties: {} },
            run: async () => { const { _avatar, ...e } = environmentSnapshot(); return e; },
        }),

        defineTool({
            name: 'read_chat',
            description: 'Read messages from the open chat. By default the last 20. Message indexes start at 0.',
            parameters: {
                type: 'object', additionalProperties: false,
                properties: {
                    last: { type: 'integer', minimum: 1, maximum: 200, description: 'Read the last N messages.' },
                    from: { type: 'integer', minimum: 0, description: 'Start index (use with count).' },
                    count: { type: 'integer', minimum: 1, maximum: 200 },
                    max_chars_per_message: { type: 'integer', minimum: 100, maximum: 20000, default: 2500 },
                },
            },
            run: async ({ last, from, count, max_chars_per_message }) => {
                const c = needChat();
                const chat = c.chat;
                let start, end;
                if (from !== undefined) { start = Math.min(from, chat.length); end = Math.min(chat.length, start + (count ?? 20)); }
                else { const n = last ?? count ?? 20; end = chat.length; start = Math.max(0, end - n); }
                return { total: chat.length, from: start, messages: chat.slice(start, end).map((m, k) => msgView(m, start + k, max_chars_per_message)) };
            },
        }),

        defineTool({
            name: 'search_chat',
            description: 'Find messages in the open chat containing some text (case-insensitive). Returns short excerpts around the match.',
            parameters: { type: 'object', additionalProperties: false, required: ['query'], properties: { query: { type: 'string', minLength: 1 }, limit: { type: 'integer', minimum: 1, maximum: 50, default: 15 } } },
            run: async ({ query, limit }) => {
                const c = needChat();
                const q = query.toLowerCase();
                const hits = [];
                for (let i = 0; i < c.chat.length && hits.length < limit; i++) {
                    const text = String(c.chat[i].mes ?? '');
                    const at = text.toLowerCase().indexOf(q);
                    if (at < 0) continue;
                    hits.push({ index: i, name: c.chat[i].name, excerpt: text.slice(Math.max(0, at - 120), at + q.length + 200) });
                }
                return { query, matches: hits };
            },
        }),

        defineTool({
            name: 'edit_message',
            description: 'Replace the text of one message in the open chat. Use read_chat first to find its index.',
            risk: RISK.WRITE,
            parameters: { type: 'object', additionalProperties: false, required: ['index', 'text'], properties: { index: { type: 'integer', minimum: 0 }, text: { type: 'string' } } },
            summarize: (a) => `Rewrite message #${a.index}`,
            touches: (a) => {
                const c = needChat();
                if (!c.chat[a.index]) throw new ToolError(`There is no message #${a.index}; the chat has ${c.chat.length}.`);
                return [{ kind: 'message', key: `${c.chatId}:${a.index}`, label: `Message #${a.index}` }];
            },
            run: async ({ index, text }) => {
                await messageHandler.write(`${ctx().chatId}:${index}`, { mes: text });
                return { index, tokens: estimateTokens(text) };
            },
        }),
    ];
    return { resources: { message: messageHandler }, tools };
}
