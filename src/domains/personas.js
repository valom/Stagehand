// Stagehand: personas (the "You" side). A persona is a name + description + avatar image, keyed by its avatar file name.
//
// Undo state: {name, descriptor, png?}. The descriptor holds description, position, depth, role, lorebook, title, connections.
// The image is only captured when a tool says it touches it (withImage).

import { defineTool, RISK, ToolError } from '../core/agent.js';
import { deepClone, estimateTokens } from '../core/util.js';
import { ctx, api, HostError, stModule } from '../host/st.js';

const POSITIONS = { in_prompt: 0, after_scenario: 1, at_depth: 4, none: 9 };
const POSITION_NAMES = Object.fromEntries(Object.entries(POSITIONS).map(([k, v]) => [v, k]));
const ROLES = { system: 0, user: 1, assistant: 2 };
const ROLE_NAMES = Object.fromEntries(Object.entries(ROLES).map(([k, v]) => [v, k]));

const pu = () => ctx().powerUserSettings;
const personasMod = () => stModule('personas.js');

async function activeAvatar() { return (await personasMod())?.user_avatar ?? null; }

async function fetchImage(avatar) {
    const r = await fetch(`/User Avatars/${encodeURIComponent(avatar)}`, { cache: 'reload' });
    return r.ok ? r.blob() : null;
}

async function uploadImage(avatar, blob) {
    const fd = new FormData();
    fd.append('avatar', blob, avatar);
    fd.append('overwrite_name', avatar);
    await api('/api/avatars/upload', null, { form: fd });
}

async function redraw() {
    try { await (await personasMod())?.getUserAvatars?.(true); } catch (e) { console.warn('[Stagehand] persona list redraw failed', e); }
}

/** Pushes the active persona's stored values into the live fields ST reads when building a prompt. */
async function syncActive(avatar) {
    const m = await personasMod();
    if (!m || m.user_avatar !== avatar) return;
    const p = pu();
    const d = p.persona_descriptions[avatar];
    if (d) {
        p.persona_description = d.description ?? '';
        p.persona_description_position = d.position ?? 0;
        p.persona_description_depth = d.depth ?? 2;
        p.persona_description_role = d.role ?? 0;
        p.persona_description_lorebook = d.lorebook ?? '';
    }
    const script = await stModule('../script.js');
    const name = p.personas[avatar];
    if (name && script?.setUserName) script.setUserName(name, { toastPersonaNameChange: false });
    m.setPersonaDescription?.();
}

const personaHandler = {
    describe: (key) => `Persona · ${pu().personas?.[key] ?? key}`,

    async read(avatar, touch) {
        const p = pu();
        if (!(avatar in p.personas) && !(avatar in p.persona_descriptions)) return null;
        const state = { name: p.personas[avatar] ?? '', descriptor: deepClone(p.persona_descriptions[avatar] ?? null) };
        if (touch?.withImage) state.png = await fetchImage(avatar);
        return state;
    },

    async write(avatar, state, touch) {
        const p = pu();
        const exists = avatar in p.personas;
        if (state === null) {
            if (!exists) return;
            await api('/api/avatars/delete', { avatar }, { as: 'none' });
            delete p.personas[avatar];
            delete p.persona_descriptions[avatar];
            if (p.default_persona === avatar) p.default_persona = null;
            ctx().saveSettingsDebounced();
            await redraw();
            return;
        }
        if (state.png && (touch?.withImage || !exists)) await uploadImage(avatar, state.png);
        else if (!exists) await uploadImage(avatar, await (await fetch('/img/user-default.png')).blob());
        p.personas[avatar] = state.name;
        if (state.descriptor) p.persona_descriptions[avatar] = deepClone(state.descriptor);
        else delete p.persona_descriptions[avatar];
        ctx().saveSettingsDebounced();
        await syncActive(avatar);
        await redraw();
    },
};

// ---------------------------------------------------------------------------

function resolvePersona(ref, active) {
    const p = pu();
    const entries = Object.entries(p.personas);
    const q = String(ref ?? '').trim();
    if (!q) {
        if (active && p.personas[active]) return active;
        throw new ToolError('Name a persona (or select one first).');
    }
    if (q in p.personas) return q;
    const lower = q.toLowerCase();
    const exact = entries.filter(([, n]) => String(n).toLowerCase() === lower);
    if (exact.length === 1) return exact[0][0];
    const sub = entries.filter(([k, n]) => String(n).toLowerCase().includes(lower) || k.toLowerCase().includes(lower));
    if (!exact.length && sub.length === 1) return sub[0][0];
    const many = exact.length ? exact : sub;
    if (many.length) throw new ToolError(`"${q}" matches several personas: ${many.map(([k, n]) => `${n} [${k}]`).join('; ')}. Use the avatar id.`);
    throw new ToolError(`No persona matches "${q}".`, { hint: 'Use list_personas.' });
}

const str = (description, extra = {}) => ({ type: 'string', description, ...extra });

const view = (avatar, active, full = false) => {
    const p = pu();
    const d = p.persona_descriptions[avatar] ?? {};
    const v = {
        avatar, name: p.personas[avatar] ?? '', title: d.title || undefined,
        active: avatar === active, default: p.default_persona === avatar,
        position: POSITION_NAMES[d.position] ?? 'in_prompt', tokens: estimateTokens(d.description ?? ''),
    };
    if (d.position === POSITIONS.at_depth) { v.depth = d.depth; v.role = ROLE_NAMES[d.role] ?? 'system'; }
    if (d.lorebook) v.lorebook = d.lorebook;
    if (full) v.description = d.description ?? ''; else if (d.description) v.preview = d.description.length > 140 ? `${d.description.slice(0, 140)}…` : d.description;
    return v;
};

const applyDescriptor = (d, a) => {
    if (a.description !== undefined) d.description = a.description;
    if (a.title !== undefined) d.title = a.title;
    if (a.position !== undefined) d.position = POSITIONS[a.position];
    if (a.depth !== undefined) d.depth = a.depth;
    if (a.role !== undefined) d.role = ROLES[a.role];
    if (a.lorebook !== undefined) d.lorebook = a.lorebook;
    return d;
};

const FIELDS = {
    description: str('What the persona is: appearance, background, traits. Sent with every prompt.'),
    title: str('Display-only label.'),
    position: { type: 'string', enum: Object.keys(POSITIONS), description: 'Where the description goes in the prompt. Default in_prompt.' },
    depth: { type: 'integer', minimum: 0, description: 'For position at_depth: how many messages from the end.' },
    role: { type: 'string', enum: Object.keys(ROLES), description: 'For position at_depth.' },
    lorebook: str('Name of a lorebook attached to this persona.'),
};

export function personaDomain({ files }) {
    const tools = [
        defineTool({
            name: 'list_personas',
            description: 'List personas with the active and default ones marked.',
            parameters: { type: 'object', additionalProperties: false, properties: {} },
            run: async () => {
                const a = await activeAvatar();
                return { personas: Object.keys(pu().personas).map(k => view(k, a)) };
            },
        }),

        defineTool({
            name: 'get_persona',
            description: 'Read a persona in full. Omit "persona" for the active one.',
            parameters: { type: 'object', additionalProperties: false, properties: { persona: str('Persona name or avatar id.') } },
            run: async ({ persona }) => { const a = await activeAvatar(); return view(resolvePersona(persona, a), a, true); },
        }),

        defineTool({
            name: 'create_persona',
            description: 'Create a persona. Optionally use an attached image as its picture; otherwise it gets the default picture. This does not switch to it.',
            risk: RISK.WRITE,
            parameters: { type: 'object', additionalProperties: false, required: ['name'], properties: { name: str('Persona name.', { minLength: 1, maxLength: 80 }), ...FIELDS, image_file: str('Name or id of an attached image to use as the picture.') } },
            summarize: (a) => `Create persona "${a.name}"`,
            touches: (a) => {
                a.__avatar = `${Date.now()}-${a.name.replace(/[^a-zA-Z0-9]/g, '') || 'persona'}.png`;
                return [{ kind: 'persona', key: a.__avatar, withImage: true, label: `Persona · ${a.name}` }];
            },
            run: async (a) => {
                const p = pu();
                if (Object.values(p.personas).some(n => String(n).toLowerCase() === a.name.toLowerCase())) throw new ToolError(`A persona called "${a.name}" already exists. Use update_persona.`);
                let blob;
                if (a.image_file) {
                    const rec = await files.find(a.image_file);
                    if (rec.kind !== 'image') throw new ToolError(`"${rec.name}" is not an image.`);
                    blob = rec.blob;
                } else blob = await (await fetch('/img/user-default.png')).blob();
                await uploadImage(a.__avatar, blob);
                p.personas[a.__avatar] = a.name;
                p.persona_descriptions[a.__avatar] = applyDescriptor({ description: '', position: 0, depth: 2, role: 0, lorebook: '', title: '' }, a);
                ctx().saveSettingsDebounced();
                await redraw();
                return { avatar: a.__avatar, name: a.name };
            },
        }),

        defineTool({
            name: 'update_persona',
            description: 'Change a persona. Only the fields you pass change. Omit "persona" for the active one.',
            risk: RISK.WRITE,
            parameters: { type: 'object', additionalProperties: false, properties: { persona: str('Persona name or avatar id.'), name: str('New name.'), ...FIELDS } },
            summarize: (a) => `Edit persona ${a.persona ?? '(active)'}`,
            touches: async (a) => { const k = resolvePersona(a.persona, await activeAvatar()); a.__avatar = k; return [{ kind: 'persona', key: k, label: `Persona · ${pu().personas[k]}` }]; },
            run: async (a) => {
                const p = pu();
                const k = a.__avatar;
                if (a.name !== undefined) p.personas[k] = a.name;
                const d = p.persona_descriptions[k] ?? { description: '', position: 0, depth: 2, role: 0, lorebook: '', title: '' };
                p.persona_descriptions[k] = applyDescriptor(d, a);
                ctx().saveSettingsDebounced();
                await syncActive(k);
                await redraw();
                return view(k, await activeAvatar());
            },
        }),

        defineTool({
            name: 'set_persona_avatar',
            description: 'Use an attached image as a persona\'s picture. Omit "persona" for the active one.',
            risk: RISK.WRITE,
            parameters: { type: 'object', additionalProperties: false, required: ['file'], properties: { persona: str('Persona name or avatar id.'), file: str('Name or id of an attached image.') } },
            summarize: (a) => `Set picture of persona ${a.persona ?? '(active)'} to ${a.file}`,
            touches: async (a) => { const k = resolvePersona(a.persona, await activeAvatar()); a.__avatar = k; return [{ kind: 'persona', key: k, withImage: true, label: `Persona picture · ${pu().personas[k]}` }]; },
            run: async (a) => {
                const rec = await files.find(a.file);
                if (rec.kind !== 'image') throw new ToolError(`"${rec.name}" is not an image.`);
                await uploadImage(a.__avatar, rec.blob);
                for (const img of document.querySelectorAll(`img[src*="${CSS.escape(encodeURIComponent(a.__avatar))}"]`)) img.src = img.src.split('?')[0] + `?v=${Date.now()}`;
                await redraw();
                return { avatar: a.__avatar, image: rec.name };
            },
        }),

        defineTool({
            name: 'delete_persona',
            description: 'Delete a persona and its picture. The active persona cannot be deleted; switch away first.',
            risk: RISK.DESTRUCTIVE,
            parameters: { type: 'object', additionalProperties: false, required: ['persona'], properties: { persona: str('Persona name or avatar id.') } },
            summarize: (a) => `Delete persona ${a.persona}`,
            touches: async (a) => {
                const k = resolvePersona(a.persona, null);
                if (k === await activeAvatar()) throw new ToolError('That persona is active. Switch to another persona first, then delete it.');
                a.__avatar = k;
                return [{ kind: 'persona', key: k, withImage: true, label: `Persona · ${pu().personas[k]}` }];
            },
            run: async (a) => {
                const name = pu().personas[a.__avatar];
                await personaHandler.write(a.__avatar, null);
                return { deleted: name };
            },
        }),
    ];
    return { resources: { persona: personaHandler }, tools };
}
