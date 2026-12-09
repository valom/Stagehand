// Stagehand: the undo journal.
//
// Every state-changing tool declares the resources it touches ({kind, key}). The journal reads those resources before
// and after the tool runs and stores both states. Undo writes the "before" state back; redo writes "after".
// Because undo works on states and not on tool-specific inverse operations, any tool that declares its touches is
// undoable by construction, including creates (before = null) and deletes (after = null).
//
// Safety rules:
//  - Undo refuses (and reports a conflict) when the resource no longer matches the state the tool left behind,
//    i.e. you or another extension changed it since. Forcing it keeps a copy of what was overwritten.
//  - A multi-resource undo that fails halfway rolls back the resources it already restored.

import { hashOf, deepClone, isBinary, stableStringify } from './util.js';

export class MemoryStore {
    constructor() { this.map = new Map(); }
    async put(entry) { this.map.set(entry.id, deepClone(entry)); }
    async get(id) { const e = this.map.get(id); return e ? deepClone(e) : null; }
    async all() { return [...this.map.values()].map(deepClone).sort((a, b) => a.seq - b.seq); }
    async delete(id) { this.map.delete(id); }
    async clear() { this.map.clear(); }
}

function approxBytes(value) {
    let total = 0;
    const walk = (v) => {
        if (v === null || v === undefined) return;
        if (typeof Blob !== 'undefined' && v instanceof Blob) { total += v.size; return; }
        if (isBinary(v)) { total += v.byteLength ?? 0; return; }
        if (typeof v === 'string') { total += v.length; return; }
        if (typeof v === 'object') { for (const k of Object.keys(v)) { total += k.length; walk(v[k]); } return; }
        total += 8;
    };
    walk(value);
    return total;
}

/** What a handler receives as its third argument: the original touch request, rebuilt from the stored entry. */
const touchArg = (t) => ({ ...(t.opts ?? {}), kind: t.kind, key: t.key, label: t.label });

export class Journal {
    /**
     * @param {object} o
     * @param {{put,get,all,delete,clear}} o.store
     * @param {Map<string, {read:(key:string)=>Promise<any>, write:(key:string, state:any)=>Promise<void>, hash?:(state:any)=>string, describe?:(key:string)=>string}>} o.resources
     */
    constructor({ store, resources, now = () => Date.now(), maxEntries = 2000, maxBytes = 256 * 1024 * 1024 }) {
        this.store = store;
        this.resources = resources;
        this.now = now;
        this.maxEntries = maxEntries;
        this.maxBytes = maxBytes;
        this.seq = 0;
        this.listeners = new Set();
    }

    async init() {
        const all = await this.store.all();
        this.seq = all.reduce((m, e) => Math.max(m, e.seq), 0);
    }

    onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
    #emit() { for (const fn of this.listeners) { try { fn(); } catch (e) { console.error('[Stagehand] journal listener failed', e); } } }

    #handler(kind) {
        const h = this.resources.get(kind);
        if (!h) throw new Error(`No handler registered for resource kind "${kind}".`);
        return h;
    }

    hashState(kind, state) {
        const h = this.resources.get(kind);
        return h?.hash ? h.hash(state) : hashOf(state ?? null);
    }

    /** Reads the current state of each touched resource. */
    async capture(touches) {
        const out = [];
        for (const t of touches) {
            const h = this.#handler(t.kind);
            const state = await h.read(t.key, t);
            const { kind, key, label, ...opts } = t; // extra flags (e.g. withImage) travel with the entry so undo reads and writes the same parts
            out.push({ kind, key, label: label ?? h.describe?.(key) ?? key, opts, state: state ?? null, hash: this.hashState(kind, state ?? null) });
        }
        return out;
    }

    /** Stores a completed change. Returns null (and stores nothing) when nothing actually changed. */
    async record({ sessionId = null, turnId = null, tool, summary, before, after }) {
        const touches = before.map((b, i) => ({
            kind: b.kind, key: b.key, label: b.label, opts: b.opts ?? {},
            before: b.state, after: after[i].state,
            beforeHash: b.hash, afterHash: after[i].hash,
        }));
        if (touches.every(t => t.beforeHash === t.afterHash)) return null;
        const entry = {
            id: `${this.now().toString(36)}-${(this.seq + 1).toString(36)}`,
            seq: ++this.seq,
            ts: this.now(),
            sessionId, turnId, tool, summary,
            status: 'applied',
            touches: touches.filter(t => t.beforeHash !== t.afterHash),
            overwritten: null,
        };
        entry.bytes = approxBytes(entry.touches);
        await this.store.put(entry);
        await this.#prune(entry.id);
        this.#emit();
        return entry;
    }

    async list() { return (await this.store.all()).reverse(); }
    async get(id) { return this.store.get(id); }

    async #prune(keepId) {
        const all = await this.store.all();
        let bytes = all.reduce((s, e) => s + (e.bytes ?? 0), 0);
        let count = all.length;
        for (const e of all) {
            if (count <= this.maxEntries && bytes <= this.maxBytes) break;
            if (e.id === keepId) continue;
            await this.store.delete(e.id);
            count--; bytes -= e.bytes ?? 0;
        }
    }

    /** Which touched resources no longer match the state we expect to find. */
    async conflictsFor(entry, direction) {
        const expectKey = direction === 'undo' ? 'afterHash' : 'beforeHash';
        const conflicts = [];
        for (const t of entry.touches) {
            const current = await this.#handler(t.kind).read(t.key, touchArg(t));
            const hash = this.hashState(t.kind, current ?? null);
            if (hash !== t[expectKey]) conflicts.push({ kind: t.kind, key: t.key, label: t.label });
        }
        return conflicts;
    }

    undo(id, opts) { return this.#apply(id, 'undo', opts); }
    redo(id, opts) { return this.#apply(id, 'redo', opts); }

    async #apply(id, direction, { force = false } = {}) {
        const entry = await this.store.get(id);
        if (!entry) return { ok: false, error: 'That cue is no longer in the journal.' };
        const wantStatus = direction === 'undo' ? 'applied' : 'undone';
        if (entry.status !== wantStatus) {
            return { ok: false, error: direction === 'undo' ? 'That change is already undone.' : 'That change is not undone, so there is nothing to redo.' };
        }
        let conflicts;
        try {
            conflicts = await this.conflictsFor(entry, direction);
        } catch (e) {
            return { ok: false, error: `Could not check the current state: ${e?.message ?? e}` };
        }
        if (conflicts.length && !force) return { ok: false, conflicts, needsForce: true };

        const order = direction === 'undo' ? [...entry.touches].reverse() : [...entry.touches];
        const targetKey = direction === 'undo' ? 'before' : 'after';
        const done = [];
        const overwritten = [];
        try {
            for (const t of order) {
                const h = this.#handler(t.kind);
                const current = await h.read(t.key, touchArg(t));
                await h.write(t.key, t[targetKey] ?? null, touchArg(t));
                done.push({ t, current });
                if (conflicts.some(c => c.kind === t.kind && c.key === t.key)) {
                    overwritten.push({ kind: t.kind, key: t.key, label: t.label, state: current ?? null });
                }
            }
        } catch (error) {
            const failedToRestore = [];
            for (const { t, current } of done.reverse()) {
                try { await this.#handler(t.kind).write(t.key, current ?? null, touchArg(t)); } catch { failedToRestore.push(t.label ?? t.key); }
            }
            return {
                ok: false,
                error: `${direction === 'undo' ? 'Undo' : 'Redo'} failed: ${error?.message ?? error}`,
                rolledBack: failedToRestore.length === 0,
                partial: failedToRestore.length > 0 ? failedToRestore : undefined,
            };
        }
        entry.status = direction === 'undo' ? 'undone' : 'applied';
        if (overwritten.length) entry.overwritten = overwritten;
        await this.store.put(entry);
        this.#emit();
        return { ok: true, forced: conflicts.length > 0, overwritten: overwritten.length };
    }

    /** Undoes every applied entry of a turn, newest first. Stops at the first conflict unless forced. */
    async undoTurn(turnId, opts) {
        const entries = (await this.store.all()).filter(e => e.turnId === turnId && e.status === 'applied').reverse();
        const results = [];
        for (const e of entries) {
            const r = await this.undo(e.id, opts);
            results.push({ id: e.id, ...r });
            if (!r.ok) break;
        }
        return { ok: results.every(r => r.ok), results };
    }

    async clear() { await this.store.clear(); this.#emit(); }
    async remove(id) { await this.store.delete(id); this.#emit(); }

    /** Plain-object equality for tests and UI badges. */
    static sameState(a, b) { return stableStringify(a ?? null) === stableStringify(b ?? null); }
}
