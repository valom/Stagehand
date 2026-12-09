import test from 'node:test';
import assert from 'node:assert/strict';
import { Agent, ToolRegistry, defineTool, ToolError, RISK, compactHistory, splitTurns } from '../src/core/agent.js';
import { Journal, MemoryStore } from '../src/core/journal.js';

/** A tiny world with one resource kind and tools that edit it. */
function setup({ script, approve, behavior = {} } = {}) {
    const docs = new Map();
    const resources = new Map([['doc', {
        read: async (k) => (docs.has(k) ? structuredClone(docs.get(k)) : null),
        write: async (k, s) => { if (s === null) docs.delete(k); else docs.set(k, structuredClone(s)); },
    }]]);
    const journal = new Journal({ store: new MemoryStore(), resources });
    const ran = [];
    const tools = [
        defineTool({
            name: 'read_doc', description: 'read', risk: RISK.READ,
            parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'], additionalProperties: false },
            run: async ({ key }) => { ran.push(['read_doc', key]); if (!docs.has(key)) throw new ToolError(`No doc "${key}".`); return { doc: docs.get(key) }; },
        }),
        defineTool({
            name: 'write_doc', description: 'write', risk: RISK.WRITE,
            parameters: { type: 'object', properties: { key: { type: 'string' }, text: { type: 'string' } }, required: ['key', 'text'], additionalProperties: false },
            touches: async ({ key }) => [{ kind: 'doc', key }],
            summarize: ({ key }) => `write ${key}`,
            run: async ({ key, text }) => { ran.push(['write_doc', key]); docs.set(key, { text }); return { saved: key }; },
        }),
        defineTool({
            name: 'half_write', description: 'writes then throws', risk: RISK.WRITE,
            parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
            touches: async ({ key }) => [{ kind: 'doc', key }],
            run: async ({ key }) => { docs.set(key, { text: 'partial' }); throw new Error('network died'); },
        }),
        defineTool({
            name: 'nuke', description: 'delete', risk: RISK.DESTRUCTIVE,
            parameters: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
            touches: async ({ key }) => [{ kind: 'doc', key }],
            run: async ({ key }) => { docs.delete(key); return { deleted: key }; },
        }),
    ];
    const events = [];
    let i = 0;
    const sent = [];
    const llm = async (messages) => {
        sent.push(structuredClone(messages));
        const step = script[Math.min(i++, script.length - 1)];
        return typeof step === 'function' ? step(messages) : step;
    };
    const agent = new Agent({ llm, registry: new ToolRegistry(tools), journal, host: {}, getBehavior: () => behavior, approve, emit: e => events.push(e) });
    return { agent, docs, journal, events, ran, sent };
}

const say = (content) => ({ message: { role: 'assistant', content }, finishReason: 'stop', usage: { prompt: 10, completion: 5, cached: 0 } });
const call = (name, args, id = `c-${Math.random().toString(36).slice(2, 7)}`, raw) => ({
    message: { role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name, arguments: raw ?? JSON.stringify(args) } }] },
    finishReason: 'tool_calls', usage: { prompt: 10, completion: 5, cached: 0 },
});
const turn = (agent, text = 'go', extra = {}) => agent.runTurn({ system: 'sys', history: [], user: { role: 'user', content: text }, ...extra });
const toolMsgs = (sent) => sent.at(-1).filter(m => m.role === 'tool').map(m => JSON.parse(m.content));

test('a write is applied, journaled with its cue number, and undoable', async () => {
    const { agent, docs, journal, events } = setup({ script: [call('write_doc', { key: 'nava', text: 'hello' }), say('Done.')] });
    const r = await turn(agent);
    assert.equal(r.status, 'done');
    assert.deepEqual(docs.get('nava'), { text: 'hello' });
    const res = events.find(e => e.type === 'tool_result');
    assert.ok(res.ok && res.cue === 1 && res.entryId);
    assert.ok((await journal.undo(res.entryId)).ok);
    assert.ok(!docs.has('nava'));
    assert.equal(r.usage.prompt, 20);
});

test('invalid arguments go back to the model as readable errors and nothing is run', async () => {
    const { agent, docs, sent } = setup({ script: [call('write_doc', { key: 'a' }), call('write_doc', { key: 'a', text: 'ok' }), say('fixed')] });
    await turn(agent);
    const firstResult = JSON.parse(sent[1].find(m => m.role === 'tool').content);
    assert.ok(!firstResult.ok);
    assert.match(firstResult.error, /\$\.text: required/);
    assert.deepEqual(docs.get('a'), { text: 'ok' });
});

test('unknown tools list the real ones', async () => {
    const { agent, sent } = setup({ script: [call('make_coffee', {}), say('sorry')] });
    await turn(agent);
    assert.match(toolMsgs(sent)[0].error, /read_doc, write_doc/);
});

test('cut-off arguments on a write tool are refused, not half-applied', async () => {
    const { agent, docs, sent } = setup({ script: [call('write_doc', null, 'x', '{"key":"a","text":"this was going to be a very long'), say('ok')] });
    await turn(agent);
    assert.ok(!docs.has('a'));
    assert.match(toolMsgs(sent)[0].error, /cut off/);
});

test('repaired arguments (code fence, raw newline) still run', async () => {
    const { agent, docs } = setup({ script: [call('write_doc', null, 'x', '```json\n{"key":"a","text":"line1\nline2"}\n```'), say('ok')] });
    await turn(agent);
    assert.deepEqual(docs.get('a'), { text: 'line1\nline2' });
});

test('destructive tools wait for approval; deny leaves state alone and tells the model not to retry', async () => {
    const approvals = [];
    const { agent, docs, sent } = setup({
        script: [call('nuke', { key: 'a' }), say('ok, leaving it')],
        approve: async (req) => { approvals.push(req.summary); return 'deny'; },
    });
    docs.set('a', { text: 'keep me' });
    await turn(agent);
    assert.equal(approvals.length, 1);
    assert.deepEqual(docs.get('a'), { text: 'keep me' });
    const r = toolMsgs(sent)[0];
    assert.ok(r.declined && /Do not retry/.test(r.error));
});

test('approval "allow" runs the destructive tool and journals it', async () => {
    const { agent, docs, journal } = setup({ script: [call('nuke', { key: 'a' }), say('gone')], approve: async () => 'allow' });
    docs.set('a', { text: 'bye' });
    await turn(agent);
    assert.ok(!docs.has('a'));
    const [entry] = await journal.list();
    assert.ok((await journal.undo(entry.id)).ok);
    assert.deepEqual(docs.get('a'), { text: 'bye' });
});

test('approval policy: ask-all-changes gates writes, never gates nothing, reads are never gated', async () => {
    let asked = 0;
    const a = setup({ script: [call('write_doc', { key: 'a', text: 'x' }), say('k')], behavior: { approval: 'ask-all-changes' }, approve: async () => { asked++; return 'allow'; } });
    await turn(a.agent);
    assert.equal(asked, 1);
    const b = setup({ script: [call('nuke', { key: 'a' }), say('k')], behavior: { approval: 'never' }, approve: async () => { asked++; return 'deny'; } });
    b.docs.set('a', {});
    await turn(b.agent);
    assert.equal(asked, 1);
    assert.ok(!b.docs.has('a'));
    const c = setup({ script: [call('read_doc', { key: 'a' }), say('k')], behavior: { approval: 'ask-all-changes' }, approve: async () => { asked++; return 'deny'; } });
    c.docs.set('a', { t: 1 });
    await turn(c.agent);
    assert.equal(asked, 1);
});

test('a tool that fails halfway still journals what it changed, so it can be undone', async () => {
    const { agent, docs, journal, sent } = setup({ script: [call('half_write', { key: 'a' }), say('hm')] });
    docs.set('a', { text: 'original' });
    await turn(agent);
    assert.deepEqual(docs.get('a'), { text: 'partial' });
    const r = toolMsgs(sent)[0];
    assert.ok(!r.ok && /network died/.test(r.error) && /undone/.test(r.note));
    const [entry] = await journal.list();
    assert.match(entry.summary, /failed partway/);
    assert.ok((await journal.undo(entry.id)).ok);
    assert.deepEqual(docs.get('a'), { text: 'original' });
});

test('expected ToolErrors are returned verbatim; the loop continues', async () => {
    const { agent, sent } = setup({ script: [call('read_doc', { key: 'nope' }), say('not found')] });
    const r = await turn(agent);
    assert.equal(r.status, 'done');
    assert.equal(toolMsgs(sent)[0].error, 'No doc "nope".');
});

test('repeating an identical read call is blocked, then aborts the turn', async () => {
    const same = () => call('read_doc', { key: 'a' });
    const { agent, docs, ran } = setup({ script: [same(), same(), same(), same(), same(), say('never')] });
    docs.set('a', { t: 1 });
    const r = await turn(agent);
    assert.equal(r.status, 'error');
    assert.match(r.error, /repeating/);
    assert.equal(ran.length, 2);
});

test('step cap ends the turn with max_steps', async () => {
    let n = 0;
    const { agent, docs } = setup({ script: [() => call('read_doc', { key: `k${n++}` })], behavior: { maxSteps: 3 } });
    for (let i = 0; i < 5; i++) docs.set(`k${i}`, {});
    const r = await turn(agent);
    assert.equal(r.status, 'max_steps');
    assert.equal(r.steps, 3);
});

test('too many invalid calls ends the turn', async () => {
    const { agent } = setup({ script: [() => call('write_doc', { nope: Math.random() })], behavior: { maxInvalidCalls: 2, maxSteps: 20 } });
    const r = await turn(agent);
    assert.equal(r.status, 'error');
    assert.match(r.error, /invalid tool calls/);
});

test('abort mid-turn leaves a valid transcript: every tool call has a reply', async () => {
    const ctrl = new AbortController();
    const msgs = [];
    const { agent } = setup({
        script: [{
            message: { role: 'assistant', content: '', tool_calls: [
                { id: 'a', type: 'function', function: { name: 'write_doc', arguments: '{"key":"1","text":"x"}' } },
                { id: 'b', type: 'function', function: { name: 'write_doc', arguments: '{"key":"2","text":"y"}' } },
            ] }, finishReason: 'tool_calls', usage: {},
        }],
        approve: async () => 'allow',
    });
    const origEmit = agent.emit;
    agent.emit = (e) => { origEmit(e); if (e.type === 'tool_result' && e.callId === 'a') ctrl.abort(); };
    const r = await turn(agent, 'go', { signal: ctrl.signal, onMessage: m => msgs.push(m) });
    assert.equal(r.status, 'stopped');
    const calls = msgs.flatMap(m => m.tool_calls ?? []).map(c => c.id);
    const answered = msgs.filter(m => m.role === 'tool').map(m => m.tool_call_id);
    assert.deepEqual(answered.sort(), calls.sort());
});

test('LLM failure becomes an error status with the message and a valid transcript', async () => {
    const { agent, events } = setup({ script: [() => { throw Object.assign(new Error('Could not reach the API.'), { kind: 'network' }); }] });
    const r = await turn(agent);
    assert.equal(r.status, 'error');
    assert.match(r.error, /Could not reach/);
    assert.ok(events.some(e => e.type === 'error' && e.kind === 'network'));
});

test('images returned by a tool reach the model as a follow-up user message', async () => {
    const reg = [defineTool({ name: 'view', description: 'v', risk: RISK.READ, parameters: { type: 'object', properties: {} }, run: async () => ({ name: 'pic', images: ['data:image/jpeg;base64,AAA'] }) })];
    const sent = [];
    const agent = new Agent({
        llm: async (m) => { sent.push(structuredClone(m)); return sent.length === 1 ? call('view', {}) : say('I see it'); },
        registry: new ToolRegistry(reg), journal: new Journal({ store: new MemoryStore(), resources: new Map() }), host: {}, emit: () => {},
    });
    await turn(agent);
    const last = sent.at(-1).at(-1);
    assert.equal(last.role, 'user');
    assert.equal(last.content[1].type, 'image_url');
    assert.ok(!sent.at(-1).find(m => m.role === 'tool').content.includes('base64'));
});

test('defineTool refuses a write tool that cannot be undone', () => {
    assert.throws(() => defineTool({ name: 'x', description: 'd', parameters: {}, risk: RISK.WRITE, run: async () => ({}) }), /declares no touches/);
});

test('compactHistory shrinks old tool output, then drops whole turns without orphaning tool messages', () => {
    const big = 'x'.repeat(4000);
    const mk = (n) => [
        { role: 'user', content: `q${n}` },
        { role: 'assistant', content: '', tool_calls: [{ id: `t${n}`, type: 'function', function: { name: 'read_doc', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: `t${n}`, content: big },
        { role: 'assistant', content: `a${n}` },
    ];
    const history = [1, 2, 3, 4, 5].flatMap(mk);
    const small = compactHistory(history, 1500);
    assert.ok(small.dropped > 0);
    // no tool message without its assistant tool_call
    const ids = new Set(small.messages.flatMap(m => (m.tool_calls ?? []).map(c => c.id)));
    for (const m of small.messages.filter(m => m.role === 'tool')) assert.ok(ids.has(m.tool_call_id));
    assert.equal(small.messages.at(-1).content, 'a5');
    assert.equal(compactHistory(history, 1e9).dropped, 0);
    assert.equal(splitTurns(history).length, 5);
    const shrunkOnly = compactHistory(history, 5000);
    assert.ok(shrunkOnly.shrunk > 0 && shrunkOnly.dropped === 0);
});
