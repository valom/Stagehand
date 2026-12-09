// Stagehand: argument validation for tool calls.
// A deliberately small JSON-Schema subset: exactly what the tool definitions use, with the leniency models need
// (numbers arriving as strings, a single string where an array was expected) and error text a model can act on.

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/**
 * @returns {{ok: boolean, value: any, errors: string[], coerced: string[]}}
 * Unknown properties are reported (not silently dropped) so the model learns the real parameter names.
 */
export function validate(schema, input, path = '$') {
    const errors = [];
    const coerced = [];
    const value = check(schema, input, path, errors, coerced);
    return { ok: errors.length === 0, value, errors, coerced };
}

function check(schema, v, path, errors, coerced) {
    if (!schema || typeof schema !== 'object') return v;
    if (v === undefined || v === null) {
        if (schema.default !== undefined) return structuredCloneSafe(schema.default);
        return v;
    }

    const types = Array.isArray(schema.type) ? schema.type : schema.type ? [schema.type] : [];
    let value = v;

    if (types.length && !types.some(t => matches(t, value))) {
        const co = coerce(types, value);
        if (co.ok) { value = co.value; coerced.push(`${path}: ${typeOf(v)} -> ${typeOf(value)}`); }
        else {
            errors.push(`${path}: expected ${types.join(' or ')}, got ${typeOf(v)}`);
            return v;
        }
    }

    if (schema.enum && !schema.enum.includes(value)) {
        const ci = typeof value === 'string' ? schema.enum.find(e => typeof e === 'string' && e.toLowerCase() === value.toLowerCase()) : undefined;
        if (ci !== undefined) { coerced.push(`${path}: case-normalised`); value = ci; }
        else { errors.push(`${path}: must be one of ${schema.enum.map(e => JSON.stringify(e)).join(', ')}`); return value; }
    }

    if (typeof value === 'number') {
        if (schema.minimum !== undefined && value < schema.minimum) errors.push(`${path}: must be >= ${schema.minimum}`);
        if (schema.maximum !== undefined && value > schema.maximum) errors.push(`${path}: must be <= ${schema.maximum}`);
    }
    if (typeof value === 'string') {
        if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: must have at least ${schema.minLength} character(s)`);
        if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: must have at most ${schema.maxLength} characters (got ${value.length})`);
    }

    if (Array.isArray(value)) {
        if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: needs at least ${schema.minItems} item(s)`);
        if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path}: allows at most ${schema.maxItems} items`);
        if (schema.items) value = value.map((item, i) => check(schema.items, item, `${path}[${i}]`, errors, coerced));
    } else if (value && typeof value === 'object' && (types.includes('object') || schema.properties)) {
        const props = schema.properties ?? {};
        const out = {};
        for (const [k, sub] of Object.entries(props)) {
            const r = check(sub, value[k], `${path}.${k}`, errors, coerced);
            if (r !== undefined) out[k] = r;
        }
        for (const req of schema.required ?? []) {
            if (value[req] === undefined || value[req] === null) errors.push(`${path}.${req}: required`);
        }
        const extra = Object.keys(value).filter(k => !(k in props));
        if (extra.length) {
            if (schema.additionalProperties === false) errors.push(`${path}: unknown parameter(s) ${extra.join(', ')}. Valid parameters: ${Object.keys(props).join(', ') || '(none)'}`);
            else for (const k of extra) out[k] = value[k];
        }
        value = out;
    }
    return value;
}

function matches(type, v) {
    switch (type) {
        case 'string': return typeof v === 'string';
        case 'number': return typeof v === 'number' && Number.isFinite(v);
        case 'integer': return Number.isInteger(v);
        case 'boolean': return typeof v === 'boolean';
        case 'array': return Array.isArray(v);
        case 'object': return v !== null && typeof v === 'object' && !Array.isArray(v);
        case 'null': return v === null;
        default: return true;
    }
}

function coerce(types, v) {
    for (const t of types) {
        if (t === 'integer' || t === 'number') {
            if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) {
                const n = Number(v);
                if (t === 'integer' && !Number.isInteger(n)) continue;
                return { ok: true, value: n };
            }
            if (typeof v === 'number' && t === 'integer' && Number.isFinite(v) && Math.abs(v - Math.round(v)) < 1e-9) return { ok: true, value: Math.round(v) };
        }
        if (t === 'boolean' && typeof v === 'string') {
            const s = v.trim().toLowerCase();
            if (s === 'true') return { ok: true, value: true };
            if (s === 'false') return { ok: true, value: false };
        }
        if (t === 'string' && (typeof v === 'number' || typeof v === 'boolean')) return { ok: true, value: String(v) };
        if (t === 'array' && typeof v !== 'object') return { ok: true, value: [v] };
        if ((t === 'array' || t === 'object') && typeof v === 'string') {
            try {
                const parsed = JSON.parse(v);
                if (matches(t, parsed)) return { ok: true, value: parsed };
            } catch { /* not JSON, fall through */ }
        }
    }
    return { ok: false };
}

function structuredCloneSafe(v) {
    return v !== null && typeof v === 'object' ? JSON.parse(JSON.stringify(v)) : v;
}
