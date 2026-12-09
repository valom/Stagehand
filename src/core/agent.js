// Stagehand: the agent loop.
//
//   user message -> model -> (tool calls -> validate -> approve -> capture -> run -> capture -> journal -> result)* -> model -> ... -> reply
//
// Everything outside this file is injected: the model (llm), the tools (registry), the undo journal, approvals and
// the event sink. That keeps the loop testable with a scripted model and fake tools.

import { validate } from './schema.js';
import { parseToolArguments } from './toolargs.js';
import { hashOf, throwIfAborted, isAbort, truncateText, estimateTokens, uid } from './util.js';

export class ToolError extends Error {
    /** An expected, explainable failure (not found, bad input). The message goes straight back to the model. */
    constructor(message, { hint } = {}) { super(message); this.name = 'ToolError'; this.hint = hint; }
}

export const RISK = Object.freeze({ READ: 'read', WRITE: 'write', DESTRUCTIVE: 'destructive' });

export function defineTool(def) {
    const need = (k) => { if (!def[k]) throw new Error(`Tool "${def.name ?? '?'}" is missing "${k}".`); };
    ['name', 'description', 'parameters', 'run'].forEach(need);
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(def.name)) throw new Error(`Invalid tool name "${def.name}".`);
    const risk = def.risk ?? RISK.READ;
    if (!Object.values(RISK).includes(risk)) throw new Error(`Tool "${def.name}" has unknown risk "${risk}".`);
    if (risk !== RISK.READ && !def.touches) throw new Error(`Tool "${def.name}" changes things but declares no touches, so it could not be undone.`);
    return Object.freeze({ ...def, risk });
}

export class ToolRegistry {
    constructor(tools = []) {
        this.map = new Map();
        for (const t of tools) this.add(t);
    }
    add(tool) {
        if (this.map.has(tool.name)) throw new Error(`Duplicate tool "${tool.name}".`);
        this.map.set(tool.name, tool);
    }
    get(name) { return this.map.get(name); }
    has(name) { return this.map.has(name); }
    list() { return [...this.map.values()]; }
    names() { return [...this.map.keys()]; }
    /** The OpenAI "tools" array. */
    schemas() {
        return this.list().map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    }
}

export const DEFAULT_BEHAVIOR = Object.freeze({
    approval: 'ask-destructive',   // 'ask-all-changes' | 'ask-destructive' | 'never'
    maxSteps: 14,
    maxResultChars: 12_000,
    maxInvalidCalls: 6,
    historyBudgetTokens: 28_000,
});

export function needsApproval(tool, behavior) {
    if (tool.risk === RISK.READ) return false;
    if (tool.irreversible) return true; // cannot be undone, so the user always decides
    if (behavior.approval === 'never') return false;
    if (behavior.approval === 'ask-all-changes') return true;
    return tool.risk === RISK.DESTRUCTIVE;
}

/** A readable one-liner for tools that did not define one: the name and a short rendering of the arguments. */
function defaultSummary(name, args) {
    const parts = Object.entries(args ?? {}).filter(([k]) => !k.startsWith('__')).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
    const text = parts.join(', ');
    return text ? `${name} (${text.length > 90 ? `${text.slice(0, 90)}…` : text})` : name;
}

const stub = (text) => JSON.stringify({ ok: false, error: text });

export class Agent {
    /**
     * @param {object} o
     * @param {(messages:any[], tools:any[], opts:{signal?:AbortSignal, onText?:Function, onReasoning?:Function})=>Promise<{message:any, finishReason:string|null, usage:any}>} o.llm
     * @param {ToolRegistry} o.registry
     * @param {import('./journal.js').Journal} o.journal
     * @param {any} o.host passed to tools as their second argument
     * @param {()=>Partial<typeof DEFAULT_BEHAVIOR>} o.getBehavior
     * @param {(req:{tool:any,args:any,summary:string,touches:any[]})=>Promise<'allow'|'deny'|'always'>} [o.approve]
     * @param {(evt:any)=>void} [o.emit]
     */
    constructor({ llm, registry, journal, host, getBehavior = () => ({}), approve, emit = () => {} }) {
        Object.assign(this, { llm, registry, journal, host, getBehavior, approve, emit });
    }

    behavior() { return { ...DEFAULT_BEHAVIOR, ...this.getBehavior() }; }

    #emit(evt) { try { this.emit(evt); } catch (e) { console.error('[Stagehand] event listener failed', e); } }

    /**
     * Runs one user turn to completion.
     * @param {{sessionId?:string, turnId?:string, system:string, history:any[], user:any, signal?:AbortSignal, onMessage?:(m:any)=>void}} p
     * history: prior non-system messages. user: the new user message ({role:'user', content}).
     * @returns {Promise<{status:'done'|'stopped'|'max_steps'|'error', error?:string, usage:{prompt:number,completion:number,cached:number}, steps:number, turnId:string}>}
     */
    async runTurn({ sessionId = null, turnId = uid(), system, history, user, signal, onMessage = () => {} }) {
        const behavior = this.behavior();
        const usage = { prompt: 0, completion: 0, cached: 0 };
        const added = [];
        const push = (m) => { added.push(m); onMessage(m); };
        const seenCalls = new Map();
        let invalid = 0;
        let steps = 0;
        const base = compactHistory([...history], behavior.historyBudgetTokens);
        const messages = () => [{ role: 'system', content: system }, ...base.messages, ...added];
        push(user);
        this.#emit({ type: 'turn_start', turnId, compacted: base.dropped });

        try {
            while (steps < behavior.maxSteps) {
                throwIfAborted(signal);
                steps++;
                const res = await this.llm(messages(), this.registry.schemas(), {
                    signal,
                    onText: (t) => this.#emit({ type: 'text_delta', turnId, text: t }),
                    onReasoning: (t) => this.#emit({ type: 'reasoning_delta', turnId, text: t }),
                });
                usage.prompt += res.usage?.prompt ?? 0;
                usage.completion += res.usage?.completion ?? 0;
                usage.cached += res.usage?.cached ?? 0;
                this.#emit({ type: 'usage', turnId, usage: { ...usage }, last: res.usage });

                const msg = res.message;
                push(msg);
                this.#emit({ type: 'assistant', turnId, message: msg, finishReason: res.finishReason });

                const calls = msg.tool_calls ?? [];
                if (!calls.length) {
                    if (res.finishReason === 'length') this.#emit({ type: 'warning', turnId, text: 'The reply hit the output limit and may be cut off. Raise max output tokens in Settings.' });
                    return { status: 'done', usage, steps, turnId };
                }

                const images = [];
                for (let i = 0; i < calls.length; i++) {
                    const call = calls[i];
                    if (signal?.aborted) {
                        for (const rest of calls.slice(i)) push({ role: 'tool', tool_call_id: rest.id, content: stub('Stopped by the user before this ran.') });
                        this.#emit({ type: 'turn_end', turnId, status: 'stopped' });
                        return { status: 'stopped', usage, steps, turnId };
                    }
                    const out = await this.#handleCall({ call, sessionId, turnId, signal, behavior, seenCalls });
                    if (out.invalid) invalid++;
                    if (out.images?.length) images.push(...out.images.map(url => ({ tool: call.function.name, url })));
                    push({ role: 'tool', tool_call_id: call.id, content: out.content });
                    if (out.abortTurn || invalid > behavior.maxInvalidCalls) {
                        for (const rest of calls.slice(i + 1)) push({ role: 'tool', tool_call_id: rest.id, content: stub('Turn ended early.') });
                        const error = out.abortTurn ?? 'Too many invalid tool calls in one turn, so I stopped.';
                        this.#emit({ type: 'error', turnId, error });
                        return { status: 'error', error, usage, steps, turnId };
                    }
                }
                if (images.length) {
                    push({
                        role: 'user',
                        content: [
                            { type: 'text', text: `[Images returned by tool: ${[...new Set(images.map(i => i.tool))].join(', ')}]` },
                            ...images.map(i => ({ type: 'image_url', image_url: { url: i.url } })),
                        ],
                        synthetic: true,
                    });
                }
            }
            this.#emit({ type: 'warning', turnId, text: `Stopped after ${behavior.maxSteps} steps. Say "continue" to keep going.` });
            return { status: 'max_steps', usage, steps, turnId };
        } catch (e) {
            if (isAbort(e)) {
                // Keep the transcript valid: any tool_calls without answers get one.
                this.#closeDanglingCalls(added, push);
                return { status: 'stopped', usage, steps, turnId };
            }
            this.#closeDanglingCalls(added, push);
            const error = e?.message ?? String(e);
            this.#emit({ type: 'error', turnId, error, kind: e?.kind });
            return { status: 'error', error, usage, steps, turnId };
        }
    }

    #closeDanglingCalls(added, push) {
        const answered = new Set(added.filter(m => m.role === 'tool').map(m => m.tool_call_id));
        for (const m of added) {
            for (const c of m.tool_calls ?? []) {
                if (!answered.has(c.id)) { push({ role: 'tool', tool_call_id: c.id, content: stub('Stopped before this ran.') }); answered.add(c.id); }
            }
        }
    }

    async #handleCall({ call, sessionId, turnId, signal, behavior, seenCalls }) {
        const name = call.function?.name ?? '';
        const result = (obj, extra = {}) => ({ content: truncateText(JSON.stringify(obj), behavior.maxResultChars, 'result truncated').text, ...extra });
        const tool = this.registry.get(name);
        if (!tool) {
            this.#emit({ type: 'tool_result', turnId, callId: call.id, name, ok: false, summary: `Unknown tool ${name}` });
            return result({ ok: false, error: `There is no tool called "${name}". Available tools: ${this.registry.names().join(', ')}.` }, { invalid: true });
        }

        const parsed = parseToolArguments(call.function.arguments);
        if (!parsed.ok) {
            const msg = parsed.truncated
                ? 'Your arguments were cut off by the output limit. Retry with less text per call (split long content over several calls).'
                : `${parsed.error} Send the arguments as one JSON object.`;
            this.#emit({ type: 'tool_result', turnId, callId: call.id, name, ok: false, summary: 'Bad arguments' });
            return result({ ok: false, error: msg }, { invalid: true });
        }
        if (parsed.truncated && tool.risk !== RISK.READ) {
            this.#emit({ type: 'tool_result', turnId, callId: call.id, name, ok: false, summary: 'Arguments were cut off' });
            return result({ ok: false, error: 'Your arguments were cut off by the output limit, so nothing was changed. Retry with less text per call (split long content over several calls).' }, { invalid: true });
        }

        const v = validate(tool.parameters, parsed.value);
        if (!v.ok) {
            this.#emit({ type: 'tool_result', turnId, callId: call.id, name, ok: false, summary: 'Invalid arguments' });
            return result({ ok: false, error: `Invalid arguments for ${name}:\n- ${v.errors.join('\n- ')}` }, { invalid: true });
        }
        const args = v.value;

        const sig = `${name}:${hashOf(args)}`;
        const seen = (seenCalls.get(sig) ?? 0) + 1;
        seenCalls.set(sig, seen);
        if (seen >= 5) return result({ ok: false, error: 'Repeated identical call.' }, { abortTurn: `The model kept repeating ${name} with the same arguments, so I stopped.` });
        if (seen >= 3 && tool.risk === RISK.READ) {
            return result({ ok: false, error: `You already called ${name} with these exact arguments ${seen - 1} times this turn and the answer will not change. Use what you have, try different arguments, or answer.` });
        }

        let touches = [];
        let summary = `${name}`;
        try {
            touches = tool.touches ? await tool.touches(args, this.host) : [];
            summary = tool.summarize?.(args) ?? defaultSummary(name, args);
        } catch (e) {
            return this.#failure({ e, tool, call, turnId, name, behavior });
        }

        this.#emit({ type: 'tool_call', turnId, callId: call.id, name, args, risk: tool.risk, summary, touches });

        if (needsApproval(tool, behavior)) {
            this.#emit({ type: 'approval_needed', turnId, callId: call.id, name, summary });
            const decision = this.approve ? await this.approve({ tool, args, summary, touches, callId: call.id, turnId }) : 'deny';
            if (decision === 'deny') {
                this.#emit({ type: 'tool_result', turnId, callId: call.id, name, ok: false, summary: 'Declined', declined: true });
                return result({ ok: false, declined: true, error: 'The user declined this action. Do not retry it. Ask what they would prefer instead.' });
            }
        }
        throwIfAborted(signal);

        let before = [];
        try {
            before = touches.length ? await this.journal.capture(touches) : [];
        } catch (e) {
            return this.#failure({ e, tool, call, turnId, name, behavior, phase: 'before it ran' });
        }

        let out, runError;
        try {
            out = await tool.run(args, this.host, { signal, turnId, sessionId });
        } catch (e) {
            runError = e;
        }

        // Journal whatever actually changed, even when the tool failed halfway: that is what makes a partial write undoable.
        let entry = null;
        if (touches.length) {
            try {
                const after = await this.journal.capture(touches);
                entry = await this.journal.record({ sessionId, turnId, tool: name, summary: runError ? `${summary} (failed partway)` : summary, before, after });
            } catch (e) {
                console.error('[Stagehand] could not record undo entry', e);
                this.#emit({ type: 'warning', turnId, text: `Applied "${summary}" but could not record it for undo: ${e.message}` });
            }
        }
        if (runError) return this.#failure({ e: runError, tool, call, turnId, name, behavior, entry });

        const { images, ...plain } = out ?? {};
        this.#emit({
            type: 'tool_result', turnId, callId: call.id, name, ok: true,
            summary: tool.describeResult?.(args, plain) ?? summary,
            cue: entry?.seq, entryId: entry?.id, risk: tool.risk,
        });
        return result({ ok: true, ...plain }, { images });
    }

    #failure({ e, tool, call, turnId, name, behavior, entry = null, phase }) {
        const expected = e instanceof ToolError;
        if (!expected) console.error(`[Stagehand] ${name} failed`, e);
        const text = expected ? e.message : `${name} failed${phase ? ` ${phase}` : ''}: ${e?.message ?? e}`;
        this.#emit({ type: 'tool_result', turnId, callId: call.id, name, ok: false, summary: text, cue: entry?.seq, entryId: entry?.id });
        const body = { ok: false, error: text };
        if (e.hint) body.hint = e.hint;
        if (entry) body.note = 'Some changes may have been applied before the failure; they are recorded and can be undone.';
        return { content: truncateText(JSON.stringify(body), behavior.maxResultChars).text };
    }
}

// ---------------------------------------------------------------------------
// History compaction
// ---------------------------------------------------------------------------

const msgTokens = (m) => estimateTokens(typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')) + estimateTokens(JSON.stringify(m.tool_calls ?? '')) + 4;

/** Splits a message list into turns, each starting at a (non-synthetic) user message. */
export function splitTurns(messages) {
    const turns = [];
    for (const m of messages) {
        if (m.role === 'user' && !m.synthetic) turns.push([m]);
        else if (turns.length) turns.at(-1).push(m);
        else turns.push([m]);
    }
    return turns;
}

/**
 * Keeps the prompt under a token budget without ever orphaning a tool message.
 *  1. Old tool results (all but the last two turns) shrink to a one-line marker.
 *  2. Whole oldest turns are dropped until it fits, replaced by one short note.
 * @returns {{messages:any[], dropped:number, shrunk:number}}
 */
export function compactHistory(messages, budget) {
    const total = (ms) => ms.reduce((s, m) => s + msgTokens(m), 0);
    if (total(messages) <= budget) return { messages, dropped: 0, shrunk: 0 };

    let turns = splitTurns(messages);
    let shrunk = 0;
    const keepFull = Math.max(0, turns.length - 2);
    turns = turns.map((turn, i) => (i >= keepFull ? turn : turn.map((m) => {
        if (m.role === 'tool' && typeof m.content === 'string' && m.content.length > 240) {
            shrunk++;
            return { ...m, content: `[earlier tool result elided: ${m.content.length} characters]` };
        }
        if (Array.isArray(m.content) && m.synthetic) {
            shrunk++;
            return { ...m, content: [{ type: 'text', text: '[earlier images elided]' }] };
        }
        return m;
    })));

    let dropped = 0;
    while (turns.length > 1 && total(turns.flat()) > budget) { turns.shift(); dropped++; }
    const out = turns.flat();
    if (dropped) out.unshift({ role: 'user', content: `[${dropped} earlier turn${dropped === 1 ? '' : 's'} of this session were dropped to save space. The undo journal and the current state of SillyTavern still hold their results.]`, synthetic: true });
    return { messages: out, dropped, shrunk };
}
