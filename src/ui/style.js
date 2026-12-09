// Stagehand UI: House Style. Per-type writing instructions folded into the system prompt.

import { h, clear } from './dom.js';
import { STYLE_TYPES, DEFAULT_STYLES } from '../core/styles.js';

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
    }

    render();
    return { el: root, refresh: render };
}
