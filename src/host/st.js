// Stagehand: the single boundary to SillyTavern. Everything that touches ST goes through here or src/host/resources.js,
// so a change in ST's internals has one place to be fixed.

export const ctx = () => globalThis.SillyTavern.getContext();

export class HostError extends Error {
    constructor(message, { status } = {}) { super(message); this.name = 'HostError'; this.status = status; }
}

/**
 * Calls a SillyTavern server endpoint with its CSRF header.
 * @param {string} path e.g. '/api/characters/get'
 * @param {object} [body] JSON body
 * @param {{form?:FormData, as?:'json'|'blob'|'text'|'none', allow404?:boolean, query?:string}} [opts]
 */
export async function api(path, body, { form, as = 'json', allow404 = false, query = '' } = {}) {
    const c = ctx();
    const init = form
        ? { method: 'POST', headers: c.getRequestHeaders({ omitContentType: true }), body: form }
        : { method: 'POST', headers: c.getRequestHeaders(), body: JSON.stringify(body ?? {}) };
    const resp = await fetch(path + query, init);
    if (resp.status === 404 && allow404) return null;
    if (!resp.ok) {
        let text = '';
        try { text = (await resp.text()).slice(0, 300); } catch { /* ignore */ }
        throw new HostError(`SillyTavern refused ${path} (${resp.status}). ${text}`.trim(), { status: resp.status });
    }
    if (as === 'blob') return resp.blob();
    if (as === 'text') return resp.text();
    if (as === 'none') return null;
    const text = await resp.text();
    if (!text) return null;
    try { return JSON.parse(text); } catch { return text; }
}

const scriptsBase = (() => {
    const u = import.meta.url;
    const i = u.indexOf('/scripts/');
    return i < 0 ? null : u.slice(0, i + '/scripts/'.length);
})();

const moduleCache = new Map();

/**
 * Imports one of SillyTavern's own modules (relative to /scripts/), e.g. 'world-info.js' or '../script.js'.
 * Used only where the public context does not expose what is needed. Returns null when it cannot be loaded.
 */
export async function stModule(name) {
    if (moduleCache.has(name)) return moduleCache.get(name);
    let mod = null;
    if (scriptsBase) {
        try { mod = await import(/* webpackIgnore: true */ new URL(name, scriptsBase).href); } catch (e) { console.warn(`[Stagehand] could not load ${name}`, e); }
    }
    moduleCache.set(name, mod);
    return mod;
}

export const isGroupChat = () => !!ctx().groupId;

export function currentCharacter() {
    const c = ctx();
    if (c.groupId || c.characterId === undefined || c.characterId === null) return null;
    return c.characters[c.characterId] ?? null;
}

export function currentChatId() { return ctx().chatId || null; }

export function bannotesInstalled() {
    const c = ctx();
    return typeof globalThis.betterAuthorsNoteInterceptor === 'function' || !!c.extensionSettings?.better_authors_note;
}

export function toast(kind, text, title = 'Stagehand') {
    try { globalThis.toastr?.[kind]?.(text, title); } catch { /* toasts are best effort */ }
}

/** Best-effort refresh of the open character's editor form so a stale form cannot overwrite an edit made by Stagehand. */
export async function refreshCharacterForm(avatar) {
    const c = ctx();
    const idx = c.characters.findIndex(x => x.avatar === avatar);
    if (idx < 0 || String(c.characterId) !== String(idx)) return;
    const mod = await stModule('../script.js');
    try { mod?.select_selected_character?.(idx, { switchMenu: false }); } catch (e) { console.warn('[Stagehand] could not refresh the character form', e); }
}
