// Stagehand UI: the Prompt Book (conversation), approvals and composer.

import { h, clear, timeLabel } from './dom.js';
import { formatBytes } from '../core/util.js';

const EXAMPLES = [
    'Make a character card about a retired lighthouse keeper',
    'Add a lorebook entry for the open character\'s best friend',
    'Add an emotions prompt to my preset',
    'Summarize this chat',
    'Make a persona from the attached image',
];

const STATUS = { running: '▶', waiting: '⏸', done: '✓', failed: '✕', declined: '⊘' };
const STATUS_TEXT = { running: 'running', waiting: 'needs your OK', done: 'done', failed: 'failed', declined: 'declined' };

export function createBook(app) {
    const root = h('section', { class: 'sh-view sh-book' });
    const bar = h('div', { class: 'sh-bookbar' });
    const log = h('div', { class: 'sh-log', role: 'log', 'aria-live': 'polite' });
    const live = h('div', { class: 'sh-live', hidden: true });
    const approvalBox = h('div', { class: 'sh-approval-slot' });
    const composer = h('div', { class: 'sh-composer' });
    const meter = h('div', { class: 'sh-meter' });
    root.append(bar, log, approvalBox, composer, meter);

    let pendingFiles = []; // [{id,name,kind,size}]
    let atBottom = true;
    log.addEventListener('scroll', () => { atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40; });
    const stick = () => { if (atBottom) log.scrollTop = log.scrollHeight; };

    // ----- session bar -----
    const sessionSel = h('select', { class: 'sh-select', 'aria-label': 'Session', onchange: async (e) => { await app.openSession(e.target.value); } });
    const newBtn = h('button', { class: 'sh-btn sh-btn-small', type: 'button', onclick: () => app.newSession(), title: 'Start a fresh session' }, 'New');
    const delBtn = h('button', { class: 'sh-btn sh-btn-small sh-btn-quiet', type: 'button', title: 'Delete this session\'s transcript (changes already made stay, and stay undoable)', onclick: async () => { if (!app.busy) await app.deleteSession(app.session.id); } }, 'Delete');
    bar.append(sessionSel, newBtn, delBtn);

    async function refreshSessions() {
        const list = await app.listSessions();
        clear(sessionSel);
        const cur = app.session.id;
        const all = list.some(s => s.id === cur) ? list : [{ id: cur, title: app.session.title, updatedAt: Date.now() }, ...list];
        for (const s of all) sessionSel.append(h('option', { value: s.id, selected: s.id === cur, text: s.title || 'Session' }));
        sessionSel.disabled = app.busy;
        delBtn.disabled = app.busy;
    }

    // ----- transcript -----
    function renderItem(it) {
        const el = h('article', { class: `sh-item sh-${it.type}`, dataset: { id: it.id } });
        fillItem(el, it);
        return el;
    }

    function fillItem(el, it) {
        clear(el);
        el.className = `sh-item sh-${it.type}${it.status ? ` is-${it.status}` : ''}${it.warn ? ' is-warn' : ''}`;
        const label = { user: 'YOU', assistant: 'STAGE', tool: 'CUE', note: 'NOTE', error: 'FAULT' }[it.type] ?? '';
        const gutter = h('div', { class: 'sh-gutter' }, h('span', { class: 'sh-tag', text: label }), h('time', { text: timeLabel(it.ts) }));
        const body = h('div', { class: 'sh-body' });
        if (it.type === 'user') {
            body.append(h('p', { class: 'sh-text', text: it.text }));
            if (it.files?.length) body.append(h('div', { class: 'sh-chips' }, it.files.map(f => h('span', { class: 'sh-chip', text: f }))));
        } else if (it.type === 'assistant' || it.type === 'note' || it.type === 'error') {
            body.append(h('p', { class: 'sh-text', text: it.text }));
            if (it.type === 'error' && /CORS|proxy|network/i.test(it.text)) body.append(h('p', { class: 'sh-hint', text: 'Setup tab: try the "Through SillyTavern" connection route.' }));
        } else if (it.type === 'tool') {
            body.append(
                h('div', { class: 'sh-toolhead' },
                    h('span', { class: 'sh-glyph', text: STATUS[it.status] ?? '·', title: STATUS_TEXT[it.status] ?? '' }),
                    h('span', { class: 'sh-toolname', text: it.name }),
                    it.cue ? h('span', { class: 'sh-cueno', text: `#${it.cue}` }) : null),
                h('p', { class: 'sh-summary', text: it.summary ?? '' }),
            );
            if (it.touches?.length) body.append(h('div', { class: 'sh-chips' }, it.touches.map(t => h('span', { class: 'sh-chip', text: t }))));
            if (it.status === 'failed' && it.result) body.append(h('p', { class: 'sh-fail', text: it.result }));
            if (it.args && Object.keys(it.args).length) {
                const text = JSON.stringify(Object.fromEntries(Object.entries(it.args).filter(([k]) => !k.startsWith('__'))), null, 2);
                body.append(h('details', { class: 'sh-args' }, h('summary', { text: 'Arguments' }), h('pre', { text: text.length > 4000 ? `${text.slice(0, 4000)}\n…` : text })));
            }
            if (it.entryId && it.status === 'done') {
                const out = h('span', { class: 'sh-undo-out' });
                body.append(h('div', { class: 'sh-actions' },
                    h('button', { class: 'sh-btn sh-btn-small', type: 'button', onclick: async (e) => {
                        e.target.disabled = true;
                        const r = await app.undo(it.entryId);
                        out.textContent = r.ok ? 'Undone.' : r.needsForce ? `Changed since: ${r.conflicts.map(c => c.label).join(', ')}. Use the Cues tab to undo anyway.` : r.error;
                        e.target.disabled = !!r.ok;
                    } }, 'Undo'), out));
            }
        }
        el.append(gutter, body);
    }

    function renderAll() {
        clear(log);
        const items = app.session.items;
        if (!items.length) {
            log.append(h('div', { class: 'sh-empty' },
                h('h3', { text: 'Nothing on the book yet.' }),
                h('p', { text: 'Say what you want done. Everything it changes is logged on the Cues tab and can be undone.' }),
                h('div', { class: 'sh-examples' }, EXAMPLES.map(t => h('button', { class: 'sh-example', type: 'button', onclick: () => { input.value = t; input.focus(); autosize(); } }, t)))));
        } else for (const it of items) log.append(renderItem(it));
        log.append(live);
        atBottom = true; stick();
    }

    // ----- live streaming bubble -----
    let liveText = '';
    let liveReason = '';
    function renderLive() {
        clear(live);
        const showR = app.settings.ui.showReasoning && liveReason;
        live.hidden = !app.busy && !liveText;
        if (live.hidden) return;
        live.append(h('div', { class: 'sh-gutter' }, h('span', { class: 'sh-tag', text: 'STAGE' })),
            h('div', { class: 'sh-body' },
                showR ? h('p', { class: 'sh-reason', text: liveReason.slice(-600) }) : null,
                liveText ? h('p', { class: 'sh-text', text: liveText }) : h('p', { class: 'sh-working' }, h('span', { class: 'sh-dots' }), ' working')));
        stick();
    }

    // ----- approval -----
    function renderApproval(p) {
        clear(approvalBox);
        if (!p) return;
        const shownArgs = JSON.stringify(Object.fromEntries(Object.entries(p.args ?? {}).filter(([k]) => !k.startsWith('__'))), null, 2);
        approvalBox.append(h('div', { class: `sh-approval${p.irreversible ? ' is-irreversible' : ''}`, role: 'alertdialog', 'aria-label': 'Approval needed' },
            h('div', { class: 'sh-approval-head' }, h('b', { text: p.irreversible ? 'CAN\'T BE UNDONE · NEEDS YOUR OK' : 'NEEDS YOUR OK' })),
            h('p', { class: 'sh-approval-sum', text: p.summary }),
            p.touches.length ? h('div', { class: 'sh-chips' }, p.touches.map(t => h('span', { class: 'sh-chip', text: t }))) : null,
            h('details', {}, h('summary', { text: 'Exact arguments' }), h('pre', { text: shownArgs.length > 6000 ? `${shownArgs.slice(0, 6000)}\n…` : shownArgs })),
            h('div', { class: 'sh-approval-buttons' },
                h('button', { class: 'sh-btn sh-btn-go', type: 'button', onclick: () => app.resolveApproval('allow') }, 'Allow'),
                h('button', { class: 'sh-btn', type: 'button', onclick: () => app.resolveApproval('deny') }, 'Deny'),
                p.irreversible ? null : h('button', { class: 'sh-btn sh-btn-quiet', type: 'button', title: `Stop asking about ${p.name} until you start a new session`, onclick: () => app.resolveApproval('always') }, 'Allow this tool for the session'))));
        approvalBox.querySelector('.sh-btn-go')?.focus();
        stick();
    }

    // ----- composer -----
    const input = h('textarea', { class: 'sh-input', rows: 1, placeholder: 'What should I do?', 'aria-label': 'Message', onkeydown: (e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
    }, oninput: () => autosize() });
    const chips = h('div', { class: 'sh-pending' });
    const fileInput = h('input', { type: 'file', multiple: true, hidden: true, onchange: async (e) => { await attach([...e.target.files]); e.target.value = ''; } });
    const attachBtn = h('button', { class: 'sh-btn sh-btn-icon', type: 'button', title: 'Attach files or images', 'aria-label': 'Attach files', onclick: () => fileInput.click() }, '＋');
    const sendBtn = h('button', { class: 'sh-btn sh-btn-go sh-send', type: 'button', onclick: () => (app.busy ? app.stop() : submit()) }, 'Send');
    composer.append(chips, h('div', { class: 'sh-composer-row' }, attachBtn, input, sendBtn), fileInput);

    function autosize() { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 180)}px`; }

    async function attach(files) {
        for (const f of files) {
            try { pendingFiles.push(await app.files.add(f)); } catch (e) { log.insertBefore(renderItem({ id: `err-${Date.now()}`, type: 'error', ts: Date.now(), text: e.message }), live); stick(); }
        }
        renderChips();
    }

    function renderChips() {
        clear(chips);
        for (const f of pendingFiles) {
            chips.append(h('span', { class: 'sh-chip sh-chip-file' }, `${f.name} · ${f.kind} · ${formatBytes(f.size)}`,
                h('button', { type: 'button', class: 'sh-x', 'aria-label': `Remove ${f.name}`, onclick: () => { pendingFiles = pendingFiles.filter(x => x.id !== f.id); renderChips(); } }, '×')));
        }
    }

    root.addEventListener('paste', async (e) => {
        const files = [...(e.clipboardData?.files ?? [])];
        if (!files.length) return;
        e.preventDefault();
        await attach(files.map((f, i) => (f.name && f.name !== 'image.png' ? f : new File([f], `pasted-${Date.now()}-${i}.${(f.type.split('/')[1] || 'png')}`, { type: f.type }))));
    });
    for (const ev of ['dragenter', 'dragover']) root.addEventListener(ev, (e) => { if (e.dataTransfer?.types?.includes('Files')) { e.preventDefault(); root.classList.add('is-drop'); } });
    for (const ev of ['dragleave', 'drop']) root.addEventListener(ev, (e) => { if (ev === 'dragleave' && root.contains(e.relatedTarget)) return; root.classList.remove('is-drop'); });
    root.addEventListener('drop', async (e) => { if (e.dataTransfer?.files?.length) { e.preventDefault(); await attach([...e.dataTransfer.files]); } });

    async function submit() {
        const text = input.value;
        if (!text.trim() && !pendingFiles.length) return;
        const files = pendingFiles;
        input.value = ''; pendingFiles = []; autosize(); renderChips();
        await app.send(text, { attachments: files });
    }

    // ----- meter -----
    function renderMeter() {
        const u = app.session.usage;
        const cost = app.cost(u);
        const parts = [`${u.prompt.toLocaleString()} in`, `${u.completion.toLocaleString()} out`];
        if (u.cached) parts.push(`${u.cached.toLocaleString()} cached`);
        meter.textContent = `This session: ${parts.join(' · ')}${cost > 0 ? ` · about $${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(3)}` : ''}`;
        meter.title = 'Token counts come from the provider. The dollar figure uses the prices you entered in Setup and is an estimate.';
    }

    app.on(async (evt) => {
        switch (evt.type) {
            case 'session': renderAll(); await refreshSessions(); renderMeter(); break;
            case 'item': {
                if (log.querySelector('.sh-empty')) clear(log), log.append(live);
                log.insertBefore(renderItem(evt.item), live);
                liveText = ''; liveReason = ''; renderLive(); stick(); break;
            }
            case 'item_update': { const el = log.querySelector(`[data-id="${evt.item.id}"]`); if (el) fillItem(el, evt.item); break; }
            case 'stream':
                if (evt.kind === 'text') liveText += evt.text; else if (evt.kind === 'reasoning') liveReason += evt.text; else { liveText = ''; liveReason = ''; }
                renderLive(); break;
            case 'busy':
                sendBtn.textContent = evt.busy ? 'Stop' : 'Send';
                sendBtn.classList.toggle('is-stop', evt.busy);
                root.classList.toggle('is-busy', evt.busy);
                if (!evt.busy) { liveText = ''; liveReason = ''; }
                renderLive(); await refreshSessions(); renderMeter(); break;
            case 'usage': renderMeter(); break;
            case 'approval': renderApproval(evt.pending); break;
            case 'settings': renderLive(); renderMeter(); break;
            default: break;
        }
    });

    return { el: root, focus: () => input.focus(), refresh: async () => { renderAll(); await refreshSessions(); renderMeter(); } };
}
