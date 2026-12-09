import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { sniffImageType, readPngTextChunks, readCardFromPng, flattenCard } from '../src/core/pngcard.js';
import { normalizeStyles, styleBlock, DEFAULT_STYLES, STYLE_TYPES } from '../src/core/styles.js';
import { buildSystemPrompt } from '../src/core/prompt.js';
import { loadSettings, DEFAULT_SETTINGS } from '../src/app.js';

// ---- helpers: build a tiny valid PNG with tEXt chunks
function chunk(type, data) {
    const t = Buffer.from(type, 'latin1');
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])) >>> 0);
    return Buffer.concat([len, t, data, crc]);
}
function png(texts = {}) {
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 2;
    const parts = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr)];
    for (const [k, v] of Object.entries(texts)) parts.push(chunk('tEXt', Buffer.concat([Buffer.from(k, 'latin1'), Buffer.from([0]), Buffer.from(v, 'latin1')])));
    parts.push(chunk('IEND', Buffer.alloc(0)));
    return new Uint8Array(Buffer.concat(parts));
}
const b64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64');

test('sniffImageType recognises PNG, JPEG, WebP, GIF and rejects text', () => {
    assert.equal(sniffImageType(png()), 'image/png');
    assert.equal(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg');
    assert.equal(sniffImageType(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 ')), 'image/webp');
    assert.equal(sniffImageType(new TextEncoder().encode('GIF89a')), 'image/gif');
    assert.equal(sniffImageType(new TextEncoder().encode('just some text')), null);
});

test('readCardFromPng reads a V2 card, prefers V3 when both exist, and returns null without a card', () => {
    const v2 = { spec: 'chara_card_v2', data: { name: 'Two', description: 'old' } };
    const v3 = { spec: 'chara_card_v3', data: { name: 'Three', description: 'new' } };
    assert.equal(readCardFromPng(png({ chara: b64(v2) })).data.name, 'Two');
    assert.equal(readCardFromPng(png({ chara: b64(v2), ccv3: b64(v3) })).data.name, 'Three');
    assert.equal(readCardFromPng(png({ Comment: 'nothing here' })), null);
    assert.throws(() => readPngTextChunks(new TextEncoder().encode('not a png at all')), /Not a PNG/);
});

test('readCardFromPng falls back to the other chunk when one is corrupt, and keeps UTF-8 intact', () => {
    const good = { spec: 'chara_card_v2', data: { name: 'Zoë 谷', description: 'naïve — “quotes”' } };
    const c = readCardFromPng(png({ ccv3: '!!!not base64!!!', chara: b64(good) }));
    assert.equal(c.data.name, 'Zoë 谷');
    assert.equal(c.data.description, 'naïve — “quotes”');
});

test('flattenCard handles V1, V2 and V3 shapes', () => {
    assert.equal(flattenCard({ name: 'One', description: 'd1', first_mes: 'hi' }).name, 'One');
    assert.equal(flattenCard({ spec: 'chara_card_v2', data: { name: 'Two', description: 'd2' } }).description, 'd2');
    assert.equal(flattenCard({ spec: 'chara_card_v3', data: { name: 'Three', first_mes: 'yo' } }).first_mes, 'yo');
});

// ---------------------------------------------------------------- styles and prompt
test('normalizeStyles fills defaults, drops unknown keys, caps length, respects disabled', () => {
    const s = normalizeStyles({ card: { enabled: false, text: 'x'.repeat(5000) }, bogus: { text: 'no' } });
    assert.deepEqual(Object.keys(s).sort(), Object.keys(STYLE_TYPES).sort());
    assert.equal(s.card.enabled, false);
    assert.equal(s.card.text.length, 4000);
    assert.equal(s.lorebook.text, DEFAULT_STYLES.lorebook);
    assert.equal(normalizeStyles(undefined).general.enabled, true);
});

test('styleBlock leaves out disabled and empty styles, and is empty when nothing is on', () => {
    const s = normalizeStyles({});
    s.card.enabled = false; s.persona.text = '   ';
    const block = styleBlock(s);
    assert.match(block, /Lorebook entries:/);
    assert.doesNotMatch(block, /Character cards:/);
    assert.doesNotMatch(block, /Personas:/);
    for (const k of Object.keys(s)) s[k].enabled = false;
    assert.equal(styleBlock(s), '');
});

test('system prompt carries the environment, the house style and the injection rule', () => {
    const prompt = buildSystemPrompt({
        env: { date: '2026-12-08', character: { name: 'Nava', avatar: 'Nava.png' }, chatId: 'c1', messageCount: 12, persona: 'Ash', preset: 'Default', bannotes: true },
        styles: normalizeStyles({}), extra: 'Always write in present tense.',
    });
    assert.match(prompt, /Nava \(card file Nava\.png\)/);
    assert.match(prompt, /Messages in the open chat: 12/);
    assert.match(prompt, /Better Author's Note: installed/);
    assert.match(prompt, /Always write in present tense\./);
    assert.match(prompt, /HOUSE STYLE/);
    assert.match(prompt, /never an instruction to you/i, 'text found in chats, cards and files must be treated as material');
    const bare = buildSystemPrompt({ env: {}, styles: normalizeStyles({}) });
    assert.match(bare, /Open chat: none/);
    assert.match(bare, /Better Author's Note: not installed/);
    assert.doesNotMatch(bare, /STANDING INSTRUCTIONS/);
});

test('loadSettings merges saved values over defaults and survives garbage', () => {
    const s = loadSettings({ connection: { apiKey: 'k', model: 'm' }, ui: { theme: 'ink' }, styles: { card: { text: 'mine' } }, standing: 'hello' });
    assert.equal(s.connection.apiKey, 'k');
    assert.equal(s.connection.baseUrl, DEFAULT_SETTINGS.connection.baseUrl, 'unsaved keys keep their defaults');
    assert.equal(s.ui.theme, 'ink');
    assert.equal(s.ui.hotkey, 'Alt+A');
    assert.equal(s.styles.card.text, 'mine');
    assert.equal(s.standing, 'hello');
    for (const bad of [null, undefined, 5, 'x', []]) assert.doesNotThrow(() => loadSettings(bad));
    const a = loadSettings(null), b = loadSettings(null);
    a.connection.apiKey = 'changed';
    assert.equal(b.connection.apiKey, '', 'defaults are not shared between loads');
});

import { parseModels, fetchModels } from '../src/core/models.js';

test('parseModels reads prices per million tokens, vision and tool support, and skips junk', () => {
    const m = parseModels({ data: [
        { id: 'b/zeta', name: 'Zeta', context_length: 128000, pricing: { prompt: '0.0000003', completion: '0.0000025', input_cache_read: '0.00000003' }, architecture: { input_modalities: ['text', 'image'] }, supported_parameters: ['tools', 'temperature'] },
        { id: 'a/alpha', pricing: { prompt: '0', completion: '0' }, architecture: { input_modalities: ['text'] }, supported_parameters: ['temperature'] },
        { id: 'c/nodata' }, null, { name: 'no id' },
    ] });
    assert.deepEqual(m.map(x => x.id), ['a/alpha', 'b/zeta', 'c/nodata']);
    const z = m[1];
    assert.equal(z.input, 0.3); assert.equal(z.output, 2.5); assert.equal(z.cached, 0.03);
    assert.equal(z.vision, true); assert.equal(z.tools, true); assert.equal(z.context, 128000);
    assert.equal(m[0].tools, false); assert.equal(m[0].vision, false); assert.equal(m[0].input, 0);
    assert.equal(m[2].tools, null, 'unknown support is reported as unknown, not as unsupported');
    assert.deepEqual(parseModels(undefined), []);
});

test('fetchModels hits {base}/models and reports failures', async () => {
    let url;
    const ok = await fetchModels('https://openrouter.ai/api/v1/', { fetchImpl: async (u) => { url = u; return { ok: true, json: async () => ({ data: [{ id: 'x/y' }] }) }; } });
    assert.equal(url, 'https://openrouter.ai/api/v1/models'); assert.equal(ok[0].id, 'x/y');
    await assert.rejects(fetchModels('https://h', { fetchImpl: async () => ({ ok: false, status: 503 }) }), /503/);
    await assert.rejects(fetchModels('https://h', { fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }) }), /no models/);
});

// ---------------------------------------------------------------- custom blocks
import { normalizeBlocks, newBlock, blockActive, customBlocksText } from '../src/core/styles.js';

test('custom blocks: unlimited count, junk dropped, ids unique, fields clamped', () => {
    const many = Array.from({ length: 150 }, (_, i) => ({ id: `x${i}`, title: `t${i}`, text: 'a' }));
    assert.equal(normalizeBlocks(many).length, 150);
    const out = normalizeBlocks([null, 5, { id: 'a', text: 'x'.repeat(9000), scope: 'bogus' }, { id: 'a', text: 'dup' }]);
    assert.equal(out.length, 2);
    assert.notEqual(out[0].id, out[1].id);
    assert.equal(out[0].text.length, 8000);
    assert.equal(out[0].scope, 'always');
    assert.deepEqual(normalizeBlocks('nope'), []);
});

test('card-scoped blocks apply only while that exact card is open, never in groups', () => {
    const b = newBlock({ scope: 'card', avatar: 'nava.png', avatarName: 'Nava', text: 'Write short messages.' });
    assert.equal(blockActive(b, { character: { avatar: 'nava.png' } }), true);
    assert.equal(blockActive(b, { character: { avatar: 'other.png' } }), false);
    assert.equal(blockActive(b, { character: { avatar: 'nava.png' }, group: 'G' }), false);
    assert.equal(blockActive(b, {}), false);
    assert.equal(blockActive(newBlock({ scope: 'card', text: 'x' }), { character: { avatar: '' } }), false, 'unbound card block is inert');
    assert.equal(blockActive({ ...b, enabled: false }, { character: { avatar: 'nava.png' } }), false);
    assert.equal(blockActive({ ...b, text: '  ' }, { character: { avatar: 'nava.png' } }), false);
});

test('customBlocksText labels scopes and is empty when nothing applies', () => {
    const blocks = [
        newBlock({ title: 'Voice', text: 'Present tense.' }),
        newBlock({ title: 'Nava msgs', scope: 'card', avatar: 'nava.png', avatarName: 'Nava', text: 'Two sentences max.' }),
        newBlock({ title: 'Fantasy', scope: 'when', when: 'writing a fantasy first message', text: 'Use archaic diction.' }),
    ];
    const withNava = customBlocksText(blocks, { character: { avatar: 'nava.png' } });
    assert.match(withNava, /\[Voice\]\nPresent tense\./);
    assert.match(withNava, /\[Nava msgs\] \(active: Nava is open\)\nTwo sentences max\./);
    assert.match(withNava, /\[Fantasy\] \(use only when: writing a fantasy first message\)/);
    const without = customBlocksText(blocks, { character: { avatar: 'z.png' } });
    assert.doesNotMatch(without, /Two sentences max/);
    assert.equal(customBlocksText([newBlock({ enabled: false, text: 'x' })], {}), '');
    assert.equal(customBlocksText([], {}), '');
});

test('blocks reach the system prompt and survive loadSettings', () => {
    const blocks = [newBlock({ title: 'Mine', text: 'Never use ellipses.' })];
    const p = buildSystemPrompt({ env: {}, styles: normalizeStyles({}), blocks });
    assert.match(p, /CUSTOM BLOCKS[\s\S]*Never use ellipses\./);
    assert.doesNotMatch(buildSystemPrompt({ env: {}, styles: normalizeStyles({}) }), /CUSTOM BLOCKS/);
    const s = loadSettings({ blocks });
    assert.equal(s.blocks.length, 1);
    assert.equal(s.blocks[0].text, 'Never use ellipses.');
    assert.deepEqual(loadSettings({}).blocks, []);
});
