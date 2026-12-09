// Stagehand: pure helpers. No SillyTavern or DOM access here, so every function runs under node:test.

export const uid = () =>
    (globalThis.crypto?.randomUUID?.() ?? `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`);

export function clamp(n, min, max) {
    return Math.min(max, Math.max(min, n));
}

export function clampInt(value, min, max, fallback) {
    const n = Number.parseInt(value, 10);
    return Number.isFinite(n) ? clamp(n, min, max) : fallback;
}

export function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v) && !isBinary(v);
}

export function isBinary(v) {
    return (typeof Blob !== 'undefined' && v instanceof Blob) || v instanceof ArrayBuffer || ArrayBuffer.isView(v);
}

export function deepClone(v) {
    if (v === undefined) return undefined;
    if (typeof structuredClone === 'function') return structuredClone(v);
    return JSON.parse(JSON.stringify(v));
}

/** JSON.stringify with sorted keys. Blobs and buffers are reduced to a size marker so state hashes stay cheap. */
export function stableStringify(value) {
    const seen = new WeakSet();
    const walk = (v) => {
        if (v === undefined) return 'null';
        if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
        if (typeof Blob !== 'undefined' && v instanceof Blob) return `"[blob:${v.size}:${v.type}]"`;
        if (v instanceof ArrayBuffer) return `"[buffer:${v.byteLength}]"`;
        if (ArrayBuffer.isView(v)) return `"[view:${v.byteLength}]"`;
        if (seen.has(v)) throw new TypeError('Cannot hash a circular structure.');
        seen.add(v);
        let out;
        if (Array.isArray(v)) out = `[${v.map(walk).join(',')}]`;
        else {
            const keys = Object.keys(v).filter(k => v[k] !== undefined).sort();
            out = `{${keys.map(k => `${JSON.stringify(k)}:${walk(v[k])}`).join(',')}}`;
        }
        seen.delete(v);
        return out;
    };
    return walk(value);
}

/** cyrb53: small, fast, good enough to detect "this changed since I last looked". Not cryptographic. */
export function hashOf(value) {
    const str = typeof value === 'string' ? value : stableStringify(value);
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
        const ch = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(14, '0');
}

export function debounce(fn, ms) {
    let t;
    const wrapped = (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
    wrapped.cancel = () => clearTimeout(t);
    return wrapped;
}

export class AbortedError extends Error {
    constructor(message = 'Stopped.') { super(message); this.name = 'AbortError'; }
}

export const isAbort = (e) => e?.name === 'AbortError' || e instanceof AbortedError;

export function throwIfAborted(signal) {
    if (signal?.aborted) throw new AbortedError();
}

export function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new AbortedError());
        const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
        const onAbort = () => { clearTimeout(t); reject(new AbortedError()); };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

export function truncateText(text, max, note = 'truncated') {
    const s = String(text ?? '');
    if (s.length <= max) return { text: s, truncated: false };
    return { text: `${s.slice(0, max)}\n…[${note}: ${s.length - max} more characters]`, truncated: true };
}

/** Rough token estimate (about 3.6 chars per token for mixed prose). Used for budgets only, never for billing. */
export function estimateTokens(text) {
    return Math.ceil(String(text ?? '').length / 3.6);
}

export function safeParse(text, fallback = null) {
    try { return JSON.parse(text); } catch { return fallback; }
}

export function slugify(text) {
    return String(text ?? '').normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').toLowerCase().slice(0, 60) || 'item';
}

export function formatBytes(n) {
    if (!Number.isFinite(n)) return '–';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// Diffs (used by the cue log to show what a tool changed)
// ---------------------------------------------------------------------------

/**
 * Line diff. Returns [{type: 'same'|'add'|'del', text}].
 * Uses an LCS table on the trimmed middle; very large inputs fall back to one coarse replace block.
 */
export function diffLines(a, b, { maxCells = 4_000_000 } = {}) {
    const A = String(a ?? '').split('\n');
    const B = String(b ?? '').split('\n');
    let start = 0;
    while (start < A.length && start < B.length && A[start] === B[start]) start++;
    let endA = A.length, endB = B.length;
    while (endA > start && endB > start && A[endA - 1] === B[endB - 1]) { endA--; endB--; }
    const out = [];
    for (let i = 0; i < start; i++) out.push({ type: 'same', text: A[i] });
    const midA = A.slice(start, endA), midB = B.slice(start, endB);
    if (midA.length * midB.length > maxCells) {
        midA.forEach(t => out.push({ type: 'del', text: t }));
        midB.forEach(t => out.push({ type: 'add', text: t }));
    } else if (midA.length || midB.length) {
        const n = midA.length, m = midB.length;
        const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
        for (let i = n - 1; i >= 0; i--) {
            for (let j = m - 1; j >= 0; j--) {
                dp[i][j] = midA[i] === midB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
            }
        }
        let i = 0, j = 0;
        while (i < n && j < m) {
            if (midA[i] === midB[j]) { out.push({ type: 'same', text: midA[i] }); i++; j++; }
            else if (dp[i + 1][j] >= dp[i][j + 1]) out.push({ type: 'del', text: midA[i++] });
            else out.push({ type: 'add', text: midB[j++] });
        }
        while (i < n) out.push({ type: 'del', text: midA[i++] });
        while (j < m) out.push({ type: 'add', text: midB[j++] });
    }
    for (let i = endA; i < A.length; i++) out.push({ type: 'same', text: A[i] });
    return out;
}

/** Leaf-level differences between two JSON-like values: [{path, before, after}]. */
export function changedPaths(before, after, { prefix = '', limit = 500 } = {}) {
    const out = [];
    const walk = (a, b, path) => {
        if (out.length >= limit) return;
        if (isBinary(a) || isBinary(b)) {
            if (stableStringify(a) !== stableStringify(b)) out.push({ path: path || '(root)', before: a, after: b });
            return;
        }
        const bothObj = a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b);
        if (!bothObj) {
            if (stableStringify(a) !== stableStringify(b)) out.push({ path: path || '(root)', before: a, after: b });
            return;
        }
        const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
        for (const k of keys) walk(a[k], b[k], path ? `${path}.${k}` : (prefix ? `${prefix}.${k}` : k));
    };
    walk(before, after, '');
    return out;
}
