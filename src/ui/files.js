// Stagehand UI: attached files the agent can read (text, images, card PNGs).

import { h, clear } from './dom.js';
import { formatBytes } from '../core/util.js';

export function createFiles(app) {
    const root = h('section', { class: 'sh-view sh-files' });
    const drop = h('label', { class: 'sh-drop' }, h('b', { text: 'Drop files here' }), h('span', { text: 'or click to choose · text, images, card PNGs · 25 MB each' }));
    const input = h('input', { type: 'file', multiple: true, hidden: true, onchange: async (e) => { await add([...e.target.files]); e.target.value = ''; } });
    drop.append(input);
    const msg = h('p', { class: 'sh-fail', hidden: true, role: 'alert' });
    const list = h('div', { class: 'sh-filelist' });
    const bar = h('div', { class: 'sh-actions' });
    root.append(drop, msg, list, bar);
    let urls = [];

    async function add(files) {
        msg.hidden = true;
        for (const f of files) { try { await app.files.add(f); } catch (e) { msg.textContent = e.message; msg.hidden = false; } }
    }
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('is-over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('is-over'));
    drop.addEventListener('drop', async (e) => { e.preventDefault(); drop.classList.remove('is-over'); await add([...e.dataTransfer.files]); });

    async function render() {
        urls.forEach(u => URL.revokeObjectURL(u)); urls = [];
        const items = await app.files.list();
        clear(list); clear(bar);
        if (!items.length) { list.append(h('p', { class: 'sh-muted', text: 'No files. Anything attached here, or in the chat box, can be read by the agent by name.' })); return; }
        for (const f of items) {
            let thumb = h('div', { class: `sh-thumb kind-${f.kind}`, text: f.kind === 'text' ? 'TXT' : f.kind === 'card' ? 'CARD' : 'BIN' });
            if (f.kind === 'image' || f.kind === 'card') {
                const rec = await app.files.get(f.id);
                if (rec) { const u = URL.createObjectURL(rec.blob); urls.push(u); thumb = h('img', { class: 'sh-thumb', src: u, alt: '' }); }
            }
            list.append(h('div', { class: 'sh-file' }, thumb,
                h('div', { class: 'sh-file-main' }, h('div', { class: 'sh-file-name', text: f.name }), h('div', { class: 'sh-muted', text: `${f.kind} · ${formatBytes(f.size)}${f.note ? ` · ${f.note}` : ''}` })),
                h('button', { class: 'sh-btn sh-btn-small sh-btn-quiet', type: 'button', onclick: () => app.files.remove(f.id) }, 'Remove')));
        }
        bar.append(h('button', { class: 'sh-btn sh-btn-small sh-btn-quiet', type: 'button', onclick: () => { if (confirm('Remove all attached files?')) app.files.clear(); } }, 'Remove all'));
    }

    app.files.onChange(render);
    render();
    return { el: root, refresh: render };
}
