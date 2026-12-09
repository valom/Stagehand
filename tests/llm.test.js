import test from 'node:test';
import assert from 'node:assert/strict';
import { SSEParser, ToolCallAccumulator, buildBody, endpointUrl, chat, LLMError, DEFAULT_CONNECTION, normalizeUsage, estimateCost, prepareMessages } from '../src/core/llm.js';

const cfg = (over = {}) => ({ ...DEFAULT_CONNECTION, apiKey: 'k', model: 'vendor/some-model', ...over });
const json = (obj, init = {}) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' }, ...init });
const stream = (chunks) => new Response(new ReadableStream({
    start(c) { const enc = new TextEncoder(); chunks.forEach(x => c.enqueue(enc.encode(x))); c.close(); },
}), { status: 200, headers: { 'content-type': 'text/event-stream' } });

test('SSEParser reassembles events split across chunks and handles CRLF', () => {
    const p = new SSEParser();
    const out = [];
    for (const piece of ['data: {"a"', ':1}\r\n\r\nda', 'ta: [DONE]\n', '\n', ': comment\n\n']) out.push(...p.push(piece));
    assert.deepEqual(out, ['{"a":1}', '[DONE]']);
});

test('ToolCallAccumulator merges fragments by index and tolerates whole calls', () => {
    const a = new ToolCallAccumulator();
    a.add([{ index: 0, id: 'c1', function: { name: 'lore', arguments: '{"na' } }]);
    a.add([{ index: 1, id: 'c2', function: { name: 'card', arguments: { x: 1 } } }]);
    a.add([{ index: 0, function: { arguments: 'me":"Nava"}' } }]);
    const r = a.result();
    assert.equal(r.length, 2);
    assert.deepEqual([r[0].id, r[0].function.name, r[0].function.arguments], ['c1', 'lore', '{"name":"Nava"}']);
    assert.equal(r[1].function.arguments, '{"x":1}');
});

test('buildBody: tools, reasoning effort, extra body and vision stripping', () => {
    const msgs = [{ role: 'user', content: [{ type: 'text', text: 'hi' }, { type: 'image_url', image_url: { url: 'data:x' } }] }];
    const b = buildBody(cfg({ reasoningEffort: 'low', extraBody: '{"top_p":0.5}' }), msgs, [{ type: 'function', function: { name: 'x' } }]);
    assert.equal(b.model, 'vendor/some-model');
    assert.equal(b.tool_choice, 'auto');
    assert.deepEqual(b.reasoning, { effort: 'low' }, 'OpenRouter takes a unified reasoning object');
    assert.equal(b.reasoning_effort, undefined);
    const other = buildBody(cfg({ baseUrl: 'https://api.example.com/v1', reasoningEffort: 'low' }), msgs, null);
    assert.equal(other.reasoning_effort, 'low', 'other OpenAI-compatible servers get the plain field');
    assert.throws(() => buildBody(cfg({ model: '  ' }), msgs, null), /No model chosen/);
    assert.equal(b.top_p, 0.5);
    assert.equal(b.stream, false);
    assert.ok(!('tools' in buildBody(cfg(), msgs, [])));
    const stripped = prepareMessages(msgs, { vision: false });
    assert.match(stripped[0].content[1].text, /image omitted/);
    assert.throws(() => buildBody(cfg({ extraBody: '[1]' }), msgs, []), LLMError);
    assert.throws(() => buildBody(cfg({ extraBody: '{bad' }), msgs, []), /not valid JSON/);
});

test('endpointUrl: direct, proxy, and bad urls', () => {
    assert.equal(endpointUrl(cfg({ baseUrl: 'https://openrouter.ai/api/v1/' })), 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(endpointUrl(cfg({ transport: 'st-proxy' })), '/proxy/https://openrouter.ai/api/v1/chat/completions');
    assert.throws(() => endpointUrl(cfg({ baseUrl: 'openrouter.ai' })), /http/);
});

test('chat: non-streaming reply with tool calls (arguments as object get stringified) and usage', async () => {
    const fetchImpl = async (url, init) => {
        const body = JSON.parse(init.body);
        assert.equal(init.headers.Authorization, 'Bearer k');
        assert.equal(body.stream, false);
        return json({
            choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, reasoning_content: 'thinking', tool_calls: [{ id: 't1', type: 'function', function: { name: 'x', arguments: { a: 1 } } }] } }],
            usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 40 } },
        });
    };
    const r = await chat(cfg(), [{ role: 'user', content: 'hi' }], [], { fetchImpl });
    assert.equal(r.finishReason, 'tool_calls');
    assert.equal(r.message.tool_calls[0].function.arguments, '{"a":1}');
    assert.equal(r.message.reasoning, 'thinking');
    assert.deepEqual(r.usage, { prompt: 100, completion: 20, cached: 40, total: 120 });
});

test('chat: streaming assembles text and tool calls, and reports deltas', async () => {
    const ev = (o) => `data: ${JSON.stringify(o)}\n\n`;
    const fetchImpl = async () => stream([
        ev({ choices: [{ delta: { content: 'Hel' } }] }),
        ev({ choices: [{ delta: { content: 'lo' } }] }),
        ev({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'a', function: { name: 'f', arguments: '{"k"' } }] } }] }).slice(0, 30),
        ev({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'a', function: { name: 'f', arguments: '{"k"' } }] } }] }).slice(30),
        ev({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':1}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 5, completion_tokens: 6 } }),
        'data: [DONE]\n\n',
    ]);
    let text = '';
    const r = await chat(cfg({ stream: true }), [{ role: 'user', content: 'x' }], [], { fetchImpl, onText: t => { text += t; } });
    assert.equal(r.message.content, 'Hello');
    assert.equal(text, 'Hello');
    assert.equal(r.message.tool_calls[0].function.arguments, '{"k":1}');
    assert.equal(r.finishReason, 'tool_calls');
    assert.equal(r.usage.completion, 6);
});

test('chat: retries 429 then succeeds, honouring Retry-After through the injected sleep', async () => {
    let calls = 0; const waits = [];
    const fetchImpl = async () => (++calls < 3
        ? new Response('{"error":{"message":"slow down"}}', { status: 429, headers: { 'retry-after': '2' } })
        : json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] }));
    const r = await chat(cfg(), [{ role: 'user', content: 'x' }], [], { fetchImpl, sleepImpl: async (ms) => { waits.push(ms); } });
    assert.equal(r.message.content, 'ok');
    assert.equal(r.attempts, 3);
    assert.deepEqual(waits, [2000, 2000]);
});

test('chat: gives up after maxRetries on 5xx and reports the kind', async () => {
    let calls = 0;
    const fetchImpl = async () => { calls++; return new Response('boom', { status: 503 }); };
    await assert.rejects(chat(cfg({ maxRetries: 2 }), [], [], { fetchImpl, sleepImpl: async () => {} }), (e) => e.kind === 'server');
    assert.equal(calls, 3);
});

test('chat: 401 is not retried and explains itself; bad request is not retried', async () => {
    let calls = 0;
    await assert.rejects(chat(cfg(), [], [], { fetchImpl: async () => { calls++; return new Response('{"error":{"message":"bad key"}}', { status: 401 }); } }), (e) => e.kind === 'auth' && /bad key/.test(e.message));
    assert.equal(calls, 1);
    await assert.rejects(chat(cfg(), [], [], { fetchImpl: async () => new Response('{"msg":"no"}', { status: 400 }) }), (e) => e.kind === 'bad_request');
});

test('chat: a fetch TypeError becomes a network error with a CORS hint; the proxy 404 gets its own message', async () => {
    await assert.rejects(chat(cfg(), [], [], { fetchImpl: async () => { throw new TypeError('Failed to fetch'); } }), (e) => e.kind === 'network' && /CORS/.test(e.message));
    await assert.rejects(chat(cfg({ transport: 'st-proxy' }), [], [], { fetchImpl: async () => new Response('CORS proxy is disabled.', { status: 404 }) }), (e) => e.kind === 'proxy');
});

test('chat: aborting rejects with an AbortError and does not retry', async () => {
    const ctrl = new AbortController();
    let calls = 0;
    const fetchImpl = (url, init) => new Promise((_, reject) => {
        calls++;
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        setTimeout(() => ctrl.abort(), 5);
    });
    await assert.rejects(chat(cfg(), [], [], { fetchImpl, signal: ctrl.signal }), (e) => e.name === 'AbortError');
    assert.equal(calls, 1);
});

test('chat: a request timeout is reported as a timeout, not an abort', async () => {
    const fetchImpl = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
    await assert.rejects(chat(cfg({ timeoutMs: 1000, maxRetries: 0 }), [], [], { fetchImpl }), (e) => e.kind === 'timeout');
});

test('usage and cost maths', () => {
    assert.deepEqual(normalizeUsage({ prompt_tokens: 10, completion_tokens: 5 }), { prompt: 10, completion: 5, cached: 0, total: 15 });
    const cost = estimateCost({ prompt: 1_000_000, cached: 400_000, completion: 100_000 }, { input: 0.15, cached: 0.03, output: 0.5 });
    assert.ok(Math.abs(cost - (0.6 * 0.15 + 0.4 * 0.03 + 0.1 * 0.5)) < 1e-9);
});
