// Stagehand: OpenRouter's model catalogue. Used to offer a model picker and to fill in price, vision and tool support.
// parseModels is pure; fetchModels does the one GET (the list is public, no key needed).

const perMillion = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.round(n * 1e6 * 1e6) / 1e6 : null; };

/** @returns {{id:string,name:string,context:number|null,input:number|null,output:number|null,cached:number|null,vision:boolean,tools:boolean}[]} */
export function parseModels(json) {
    const list = Array.isArray(json?.data) ? json.data : [];
    const out = [];
    for (const m of list) {
        if (!m || typeof m.id !== 'string') continue;
        const mods = m.architecture?.input_modalities ?? [];
        const params = m.supported_parameters;
        out.push({
            id: m.id,
            name: typeof m.name === 'string' ? m.name : m.id,
            context: Number(m.context_length) || null,
            input: perMillion(m.pricing?.prompt),
            output: perMillion(m.pricing?.completion),
            cached: perMillion(m.pricing?.input_cache_read),
            vision: Array.isArray(mods) && mods.includes('image'),
            tools: Array.isArray(params) ? params.includes('tools') : null, // null = the catalogue does not say
        });
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
}

export async function fetchModels(baseUrl, { fetchImpl = globalThis.fetch, signal } = {}) {
    const url = `${String(baseUrl).replace(/\/+$/, '')}/models`;
    const resp = await fetchImpl(url, { signal });
    if (!resp.ok) throw new Error(`The model list request failed (${resp.status}).`);
    const models = parseModels(await resp.json());
    if (!models.length) throw new Error('The server returned no models.');
    return models;
}
