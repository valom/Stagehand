// Stagehand UI: the Cue log. Every change Stagehand made, with what changed, and undo / redo.

import { h, clear, timeLabel } from './dom.js';
import { changedPaths, diffLines, isBinary } from '../core/util.js';

const SHORT = 160;

const show = (v) => {
    if (v === undefined) return '(unset)';
    if (v === null) return 'null';
    if (isBinary(v)) return `[image · ${Math.round((v.size ?? 0) / 1024)} KB]`;
    if (typeof v === 'string') return v;
    return JSON.stringify(v);
};

function changeRow(c) {
    const b = show(c.before), a = show(c.after);
    const bothText = typeof c.before === 'string' && typeof c.after === 'string';
    const long = bothText && (b.length > SHORT || a.length > SHORT || b.includes('\n') || a.includes('\n'));
    const head = h('div', { class: 'sh-path', text: c.path });
    if (!long) {
        return h('div', { class: 'sh-change' }, head,
            h('div', { class: 'sh-pair' }, h('span', { class: 'sh-del', text: b.length > 400 ? `${b.slice(0, 400)}…` : b }), h('span', { class: 'sh-arrow', text: '→' }), h('span', { class: 'sh-add', text: a.length > 400 ? `${a.slice(0, 400)}…` : a })));
    }
    const lines = diffLines(typeof c.before === 'string' ? c.before : '', typeof c.after === 'string' ? c.after : a);
    const keep = new Set();
    lines.forEach((l, i) => { if (l.type !== 'same') for (let k = Math.max(0, i - 1); k <= Math.min(lines.length - 1, i + 1); k++) keep.add(k); });
    const pre = h('pre', { class: 'sh-diff' });
    let gap = false;
    lines.forEach((l, i) => {
        if (!keep.has(i)) { gap = true; return; }
        if (gap) { pre.append(h('span', { class: 'sh-diff-gap', text: '⋯\n' })); gap = false; }
        pre.append(h('span', { class: `sh-diff-${l.type}`, text: `${l.type === 'add' ? '+ ' : l.type === 'del' ? '− ' : '  '}${l.text}\n` }));
    });
    return h('div', { class: 'sh-change' }, head, pre);
}

function describeTouch(t) {
    if (t.before === null && t.after !== null) return [{ path: '(created)', before: undefined, after: t.after?.name ?? t.label }];
    if (t.after === null && t.before !== null) return [{ path: '(deleted)', before: t.before?.name ?? t.label, after: undefined }];
    return changedPaths(t.before, t.after);
}

export function createCues(app) {
    const root = h('section', { class: 'sh-view sh-cues' });
    const head = h('div', { class: 'sh-cuehead' });
    const list = h('div', { class: 'sh-cuelist' });
    root.append(head, list);
    const open = new Set();
    const notes = new Map(); // entry id -> message
    let entries = [];

    async function load() {
        entries = await app.journal.list();
        render();
    }

    async function act(entry, direction, force = false) {
        const r = await (direction === 'undo' ? app.undo(entry.id, { force }) : app.redo(entry.id, { force }));
        if (r.ok) { notes.delete(entry.id); }
        else if (r.needsForce) {
            notes.set(entry.id, { conflict: true, direction, labels: r.conflicts.map(c => c.label) });
        } else notes.set(entry.id, { error: r.error + (r.partial ? ` Could not restore: ${r.partial.join(', ')}.` : '') });
        await load();
    }

    function renderEntry(e) {
        const isOpen = open.has(e.id);
        const note = notes.get(e.id);
        const card = h('article', { class: `sh-cue is-${e.status}` });
        card.append(
            h('div', { class: 'sh-cue-top' },
                h('span', { class: 'sh-cue-no', text: String(e.seq).padStart(3, '0') }),
                h('div', { class: 'sh-cue-main' },
                    h('div', { class: 'sh-cue-sum', text: e.summary }),
                    h('div', { class: 'sh-cue-meta' }, h('span', { text: e.tool }), h('span', { text: timeLabel(e.ts) }), e.overwritten?.length ? h('span', { class: 'sh-flag', text: 'forced' }) : null)),
                h('span', { class: `sh-badge is-${e.status}`, text: e.status === 'applied' ? 'APPLIED' : 'UNDONE' })),
            h('div', { class: 'sh-chips' }, e.touches.map(t => h('span', { class: 'sh-chip', text: t.label ?? t.key }))),
            h('div', { class: 'sh-actions' },
                e.status === 'applied'
                    ? h('button', { class: 'sh-btn sh-btn-small', type: 'button', disabled: app.busy, onclick: () => act(e, 'undo') }, 'Undo')
                    : h('button', { class: 'sh-btn sh-btn-small', type: 'button', disabled: app.busy, onclick: () => act(e, 'redo') }, 'Redo'),
                h('button', { class: 'sh-btn sh-btn-small sh-btn-quiet', type: 'button', onclick: () => { if (isOpen) open.delete(e.id); else open.add(e.id); render(); } }, isOpen ? 'Hide changes' : 'Show changes')));
        if (note?.conflict) {
            card.append(h('div', { class: 'sh-conflict', role: 'alert' },
                h('p', { text: `${note.labels.join(', ')} changed since this cue (by you or something else). ${note.direction === 'undo' ? 'Undoing' : 'Redoing'} now would replace those newer changes. They are kept on this cue so you can recover them.` }),
                h('div', { class: 'sh-actions' },
                    h('button', { class: 'sh-btn sh-btn-small sh-btn-danger', type: 'button', onclick: () => act(e, note.direction, true) }, `${note.direction === 'undo' ? 'Undo' : 'Redo'} anyway`),
                    h('button', { class: 'sh-btn sh-btn-small', type: 'button', onclick: () => { notes.delete(e.id); render(); } }, 'Cancel'))));
        } else if (note?.error) card.append(h('p', { class: 'sh-fail', role: 'alert', text: note.error }));
        if (isOpen) {
            const body = h('div', { class: 'sh-changes' });
            for (const t of e.touches) {
                body.append(h('h4', { text: t.label ?? t.key }));
                const rows = describeTouch(t);
                if (!rows.length) body.append(h('p', { class: 'sh-muted', text: 'Only internal fields changed.' }));
                for (const r of rows.slice(0, 60)) body.append(changeRow(r));
                if (rows.length > 60) body.append(h('p', { class: 'sh-muted', text: `…and ${rows.length - 60} more changes.` }));
            }
            card.append(body);
        }
        return card;
    }

    function render() {
        clear(head); clear(list);
        const applied = entries.filter(e => e.status === 'applied').length;
        head.append(h('div', { class: 'sh-cuecount' }, h('b', { text: String(entries.length) }), ` cue${entries.length === 1 ? '' : 's'} · ${applied} applied`),
            h('button', { class: 'sh-btn sh-btn-small sh-btn-quiet', type: 'button', disabled: !entries.length, title: 'Forget the undo history. The changes themselves stay.', onclick: async () => { if (confirm('Clear the undo history? The changes stay, but they can no longer be undone from here.')) { await app.journal.clear(); } } }, 'Clear history'));
        if (!entries.length) { list.append(h('div', { class: 'sh-empty' }, h('h3', { text: 'No cues yet.' }), h('p', { text: 'Each change Stagehand makes shows up here with what it changed, and can be undone.' }))); return; }
        // group by turn so a whole request can be undone at once
        const groups = [];
        for (const e of entries) {
            const g = groups.at(-1);
            if (g && g.turnId && g.turnId === e.turnId) g.items.push(e); else groups.push({ turnId: e.turnId, items: [e] });
        }
        for (const g of groups) {
            if (g.items.length > 1) {
                const anyApplied = g.items.some(e => e.status === 'applied');
                list.append(h('div', { class: 'sh-turn' },
                    h('span', { text: `One request · ${g.items.length} cues` }),
                    anyApplied ? h('button', { class: 'sh-btn sh-btn-small', type: 'button', disabled: app.busy, onclick: async () => {
                        const r = await app.undoTurn(g.turnId);
                        if (!r.ok) {
                            const bad = r.results.find(x => !x.ok);
                            if (bad?.needsForce) notes.set(bad.id, { conflict: true, direction: 'undo', labels: bad.conflicts.map(c => c.label) });
                            else if (bad) notes.set(bad.id, { error: bad.error });
                        }
                        await load();
                    } }, 'Undo whole request') : null));
            }
            for (const e of g.items) list.append(renderEntry(e));
        }
    }

    app.journal.onChange(load);
    return { el: root, refresh: load };
}
