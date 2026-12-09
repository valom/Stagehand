// Stagehand: tolerant parsing of tool-call arguments.
// Models sometimes return arguments wrapped in code fences, with raw newlines inside strings, with trailing commas,
// or cut off mid-way by an output limit. This recovers the first three and *flags* the last so a half-finished
// write is never applied.

/**
 * @param {unknown} raw string (usually) or an already-parsed object
 * @returns {{ok: boolean, value?: any, repaired?: boolean, truncated?: boolean, error?: string}}
 */
export function parseToolArguments(raw) {
    if (raw !== null && typeof raw === 'object') return { ok: true, value: raw };
    let text = String(raw ?? '').trim();
    if (text === '') return { ok: true, value: {} };

    const direct = tryParse(text);
    if (direct.ok) return finish(direct.value, false);

    text = stripFences(text);
    const unfenced = tryParse(text);
    if (unfenced.ok) return finish(unfenced.value, true);

    const start = text.indexOf('{');
    if (start < 0) return { ok: false, error: 'No JSON object found in the tool arguments.' };
    const scan = scanObject(text.slice(start));
    const candidate = fixCommon(scan.text);
    const parsed = tryParse(candidate);
    if (parsed.ok) return { ...finish(parsed.value, true), truncated: scan.truncated };
    return { ok: false, error: `Arguments are not valid JSON (${parsed.error}).`, truncated: scan.truncated };
}

function finish(value, repaired) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        return { ok: false, error: 'Tool arguments must be a JSON object.' };
    }
    return { ok: true, value, repaired };
}

function tryParse(text) {
    try { return { ok: true, value: JSON.parse(text) }; } catch (e) { return { ok: false, error: e.message }; }
}

function stripFences(text) {
    const m = text.match(/^```[a-zA-Z]*\s*\n?([\s\S]*?)\n?```\s*$/);
    return (m ? m[1] : text).trim();
}

/**
 * Walks the text string-aware, escaping raw control characters inside strings, stopping at the end of the first
 * balanced object, and closing anything left open (reported as truncated).
 */
function scanObject(text) {
    let out = '';
    let depth = 0;
    let inString = false;
    let escaped = false;
    const stack = [];
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inString) {
            if (escaped) { out += ch; escaped = false; continue; }
            if (ch === '\\') { out += ch; escaped = true; continue; }
            if (ch === '"') { inString = false; out += ch; continue; }
            if (ch === '\n') { out += '\\n'; continue; }
            if (ch === '\r') { out += '\\r'; continue; }
            if (ch === '\t') { out += '\\t'; continue; }
            out += ch;
            continue;
        }
        if (ch === '"') { inString = true; out += ch; continue; }
        if (ch === '{' || ch === '[') { stack.push(ch === '{' ? '}' : ']'); depth++; out += ch; continue; }
        if (ch === '}' || ch === ']') {
            stack.pop(); depth--; out += ch;
            if (depth === 0) return { text: out, truncated: false };
            continue;
        }
        out += ch;
    }
    // Ran out of text with things still open: the model was cut off.
    if (inString) out += '"';
    out = out.replace(/[,:\s]+$/, (m) => (m.includes(':') ? ': null' : ''));
    while (stack.length) out += stack.pop();
    return { text: out, truncated: true };
}

/** Drops trailing commas and Python-style literals, but only outside strings so content like "True" is never altered. */
function fixCommon(text) {
    const literals = { True: 'true', False: 'false', None: 'null' };
    let out = '';
    let inStr = false;
    let esc = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (inStr) {
            out += ch;
            if (esc) esc = false;
            else if (ch === '\\') esc = true;
            else if (ch === '"') inStr = false;
            continue;
        }
        if (ch === '"') { inStr = true; out += ch; continue; }
        if (ch === ',') {
            let j = i + 1;
            while (j < text.length && /\s/.test(text[j])) j++;
            if (text[j] === '}' || text[j] === ']') continue;
        }
        const m = /^(True|False|None)\b/.exec(text.slice(i, i + 6));
        if (m && !/\w/.test(text[i - 1] ?? '')) { out += literals[m[1]]; i += m[1].length - 1; continue; }
        out += ch;
    }
    return out;
}
