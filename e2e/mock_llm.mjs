// A scripted OpenAI-compatible server for end-to-end tests. POST /__script {replies:[...]} queues replies (each is a
// chat-completion "message"); every incoming request is recorded for GET /__log. Not a model: it plays back what the test says.
import http from 'node:http';

const queue = [];
const log = [];
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization,content-type,x-csrf-token', 'Access-Control-Allow-Methods': 'POST,GET,OPTIONS' };
const body = (req) => new Promise((res) => { let d = ''; req.on('data', c => d += c); req.on('end', () => res(d)); });

http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    const url = req.url.split('?')[0];
    if (url === '/__script') { const j = JSON.parse(await body(req)); if (j.reset) { queue.length = 0; log.length = 0; } queue.push(...(j.replies ?? [])); res.writeHead(200, cors); return res.end('{}'); }
    if (url.endsWith('/models')) {
        res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [
            { id: 'acme/vision-pro', name: 'Acme Vision Pro', context_length: 200000, pricing: { prompt: '0.000001', completion: '0.000004', input_cache_read: '0.0000001' }, architecture: { input_modalities: ['text', 'image'] }, supported_parameters: ['tools'] },
            { id: 'acme/text-only', name: 'Acme Text', context_length: 32000, pricing: { prompt: '0.0000002', completion: '0.0000006' }, architecture: { input_modalities: ['text'] }, supported_parameters: ['temperature'] }] }));
    }
    if (url === '/__log') { res.writeHead(200, { ...cors, 'Content-Type': 'application/json' }); return res.end(JSON.stringify(log)); }
    if (url.endsWith('/chat/completions')) {
        const b = JSON.parse(await body(req));
        log.push({ auth: req.headers.authorization, body: b });
        const msg = queue.shift() ?? { role: 'assistant', content: '(mock: no scripted reply left)' };
        if (b.stream) {
            // Server-sent events, split the way real providers do: text in pieces, tool-call arguments in pieces, usage last.
            res.writeHead(200, { ...cors, 'Content-Type': 'text/event-stream' });
            const send = (delta, finish = null, extra = {}) => res.write(`data: ${JSON.stringify({ id: 'mock', object: 'chat.completion.chunk', model: b.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`);
            send({ role: 'assistant' });
            if (msg.content) for (let i = 0; i < msg.content.length; i += 7) send({ content: msg.content.slice(i, i + 7) });
            (msg.tool_calls ?? []).forEach((tc, idx) => {
                send({ tool_calls: [{ index: idx, id: tc.id, type: 'function', function: { name: tc.function.name, arguments: '' } }] });
                const a = tc.function.arguments;
                for (let i = 0; i < a.length; i += 11) send({ tool_calls: [{ index: idx, function: { arguments: a.slice(i, i + 11) } }] });
            });
            send({}, msg.tool_calls ? 'tool_calls' : 'stop', { usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } });
            res.write('data: [DONE]\n\n');
            return res.end();
        }
        const out = { id: 'mock', object: 'chat.completion', model: b.model, choices: [{ index: 0, finish_reason: msg.tool_calls ? 'tool_calls' : 'stop', message: { role: 'assistant', content: msg.content ?? '', tool_calls: msg.tool_calls } }], usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 } };
        res.writeHead(200, { ...cors, 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(out));
    }
    res.writeHead(404, cors); res.end('not found');
}).listen(9911, '127.0.0.1', () => console.log('mock llm on 9911'));
