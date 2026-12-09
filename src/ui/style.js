// Stagehand UI: House Style. Per-type writing instructions folded into the system prompt.

import { h, clear } from './dom.js';
import { STYLE_TYPES, DEFAULT_STYLES, BLOCK_SCOPES, MAX_BLOCK_CHARS, newBlock } from '../core/styles.js';
import { estimateTokens } from '../core/util.js';
import { ctx } from '../host/st.js';

export function createStyle(app) {
    const root = h('section', { class: 'sh-view sh-style' });

    function render() {
        clear(root);
        root.append(h('p', { class: 'sh-lede', text: 'Standing instructions for each kind of work. They are sent with every request, so "make a card" comes out your way without repeating yourself. A message that says otherwise wins.' }));
        for (const [key, meta] of Object.entries(STYLE_TYPES)) {
            const s = app.settings.styles[key];
            const ta = h('textarea', { class: 'sh-textarea', rows: 4, spellcheck: true, 'aria-label': meta.label, oninput: (e) => app.update(st => { st.styles[key].text = e.target.value; }) });
            ta.value = s.text;
            ta.disabled = !s.enabled;
            const toggle = h('input', { type: 'checkbox', checked: s.enabled, 'aria-label': `Use ${meta.label} style`, onchange: (e) => { app.update(st => { st.styles[key].enabled = e.target.checked; }); ta.disabled = !e.target.checked; } });
            root.append(h('fieldset', { class: 'sh-field' },
                h('legend', {}, h('label', { class: 'sh-check' }, toggle, h('span', { text: meta.label }))),
                h('p', { class: 'sh-muted', text: meta.applies }),
                ta,
                h('div', { class: 'sh-actions' }, h('button', { class: 'sh-btn sh-btn-small sh-btn-quiet', type: 'button', onclick: () => { app.update(st => { st.styles[key].text = DEFAULT_STYLES[key]; }); ta.value = DEFAULT_STYLES[key]; } }, 'Reset to default'))));
        }
        const standing = h('textarea', { class: 'sh-textarea', rows: 5, placeholder: 'Anything else it should always know or do. Example: "My cards use present tense. Never add a Scenario field."', 'aria-label': 'Extra standing instructions', oninput: (e) => app.update(st => { st.standing = e.target.value; }) });
        standing.value = app.settings.standing;
        root.append(h('fieldset', { class: 'sh-field' }, h('legend', { text: 'Anything else' }), standing));
        root.append(blocksSection());
    }

    // ---- custom blocks: any number, each with its own scope
    const blockList = () => app.settings.blocks;
    const mutateBlock = (id, fn) => app.update(st => { const b = st.blocks.find(x => x.id === id); if (b) fn(b); });

    function blocksSection() {
        const wrap = h('section', { class: 'sh-blocks' });
        wrap.append(
            h('h3', { class: 'sh-subhead', text: 'Custom blocks' }),
            h('p', { class: 'sh-lede', text: 'Write as many of your own instruction blocks as you want. Keep one always on, tie one to a single card ("how to write my messages for Nava"), or give one a situation and let Stagehand decide when it applies.' }),
        );
        const list = h('div', { class: 'sh-blocklist' });
        const blocks = blockList();
        if (!blocks.length) list.append(h('p', { class: 'sh-muted', text: 'No custom blocks yet.' }));
        blocks.forEach((b, i) => list.append(blockEditor(b, i, blocks.length)));
        wrap.append(list, h('div', { class: 'sh-actions' },
            h('button', { class: 'sh-btn', type: 'button', onclick: () => { app.update(st => { st.blocks.push(newBlock({ title: `Block ${st.blocks.length + 1}` })); }); render(); } }, '+ Add block')));
        return wrap;
    }

    function blockEditor(b, index, total) {
        const tokens = h('span', { class: 'sh-muted sh-mono' });
        const sizeLabel = () => { tokens.textContent = `~${estimateTokens(b.text)} tokens, ${b.text.length}/${MAX_BLOCK_CHARS}`; };
        const title = h('input', { class: 'sh-text-input', type: 'text', maxlength: 80, placeholder: 'Block name', 'aria-label': 'Block name', oninput: (e) => mutateBlock(b.id, x => { x.title = e.target.value; }) });
        title.value = b.title;
        const text = h('textarea', { class: 'sh-textarea', rows: 6, maxlength: MAX_BLOCK_CHARS, spellcheck: true, placeholder: 'Write the instruction exactly as you want the model to follow it.', 'aria-label': `${b.title || 'Block'} text`, oninput: (e) => { b.text = e.target.value; sizeLabel(); mutateBlock(b.id, x => { x.text = e.target.value; }); } });
        text.value = b.text;
        sizeLabel();

        const scope = h('select', { class: 'sh-select', 'aria-label': 'When this block applies', onchange: (e) => { mutateBlock(b.id, x => { x.scope = e.target.value; }); render(); } },
            ...Object.entries(BLOCK_SCOPES).map(([v, label]) => h('option', { value: v, text: label })));
        scope.value = b.scope;

        const scopeExtra = [];
        if (b.scope === 'card') scopeExtra.push(cardPicker(b));
        if (b.scope === 'when') {
            const when = h('input', { class: 'sh-text-input', type: 'text', maxlength: 400, placeholder: 'Example: when writing a first message for a fantasy card', 'aria-label': 'Situation for this block', oninput: (e) => mutateBlock(b.id, x => { x.when = e.target.value; }) });
            when.value = b.when;
            scopeExtra.push(h('div', { class: 'sh-row' }, h('span', { class: 'sh-label', text: 'Use when' }), when));
        }

        const enabled = h('input', { type: 'checkbox', checked: b.enabled, 'aria-label': `Use block ${b.title || ''}`, onchange: (e) => mutateBlock(b.id, x => { x.enabled = e.target.checked; }) });
        const move = (d) => { app.update(st => { const j = index + d; if (j < 0 || j >= st.blocks.length) return; const [it] = st.blocks.splice(index, 1); st.blocks.splice(j, 0, it); }); render(); };
        return h('fieldset', { class: 'sh-field sh-block' },
            h('legend', {}, h('label', { class: 'sh-check' }, enabled, h('span', { text: 'Block' }))),
            h('div', { class: 'sh-row' }, h('span', { class: 'sh-label', text: 'Name' }), title),
            h('div', { class: 'sh-row' }, h('span', { class: 'sh-label', text: 'Applies' }), scope),
            ...scopeExtra,
            text,
            h('div', { class: 'sh-actions' }, tokens,
                h('button', { class: 'sh-btn sh-btn-small sh-btn-quiet', type: 'button', disabled: index === 0, onclick: () => move(-1), 'aria-label': 'Move block up' }, 'Up'),
                h('button', { class: 'sh-btn sh-btn-small sh-btn-quiet', type: 'button', disabled: index === total - 1, onclick: () => move(1), 'aria-label': 'Move block down' }, 'Down'),
                h('button', { class: 'sh-btn sh-btn-small sh-btn-quiet', type: 'button', onclick: () => { if (!confirm(`Delete block "${b.title || 'Untitled'}"?`)) return; app.update(st => { st.blocks = st.blocks.filter(x => x.id !== b.id); }); render(); } }, 'Delete')));
    }

    function cardPicker(b) {
        const sel = h('select', { class: 'sh-select', 'aria-label': 'Card this block is tied to', onchange: (e) => {
            const opt = e.target.selectedOptions[0];
            mutateBlock(b.id, x => { x.avatar = e.target.value; x.avatarName = e.target.value ? opt.textContent : ''; });
        } });
        sel.append(h('option', { value: '', text: 'Choose a card...' }));
        let cards = [];
        try { cards = ctx().characters ?? []; } catch { /* host not ready; the saved card is still listed below */ }
        const known = new Set();
        for (const c of cards) { if (!c?.avatar) continue; known.add(c.avatar); sel.append(h('option', { value: c.avatar, text: c.name || c.avatar })); }
        if (b.avatar && !known.has(b.avatar)) sel.append(h('option', { value: b.avatar, text: `${b.avatarName || b.avatar} (not in library)` }));
        sel.value = b.avatar;
        return h('div', { class: 'sh-row' }, h('span', { class: 'sh-label', text: 'Card' }), sel,
            h('span', { class: 'sh-muted', text: 'Sent only while this card is the open chat (not in group chats).' }));
    }

    render();
    return { el: root, refresh: render };
}
