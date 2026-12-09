// Stagehand UI: the dock. A right-hand panel with five tabs, a resize handle, a theme and a keyboard shortcut.

import { h, clear, matchesCombo } from './dom.js';
import { createBook } from './book.js';
import { createCues } from './cues.js';
import { createStyle } from './style.js';
import { createFiles } from './files.js';
import { createSettings } from './settings.js';

const TABS = [
    ['book', '01', 'Book'],
    ['cues', '02', 'Cues'],
    ['style', '03', 'Style'],
    ['files', '04', 'Files'],
    ['setup', '05', 'Setup'],
];

export function createPanel(app) {
    const views = {
        book: createBook(app), cues: createCues(app), style: createStyle(app), files: createFiles(app), setup: createSettings(app),
    };
    const lamp = h('span', { class: 'sh-lamp', title: 'Idle' });
    const tabBar = h('nav', { class: 'sh-tabs', role: 'tablist' });
    const stage = h('div', { class: 'sh-stage' });
    const grip = h('div', { class: 'sh-grip', role: 'separator', 'aria-orientation': 'vertical', 'aria-label': 'Resize panel', tabindex: 0 });
    const closeBtn = h('button', { class: 'sh-close', type: 'button', 'aria-label': 'Close Stagehand', onclick: () => api.close() }, '×');
    const root = h('aside', { id: 'stagehand_panel', class: 'sh-panel', 'aria-label': 'Stagehand', hidden: true },
        grip,
        h('header', { class: 'sh-head' },
            h('div', { class: 'sh-title' }, h('span', { class: 'sh-mark', 'aria-hidden': 'true' }), h('div', {}, h('b', { text: 'STAGEHAND' }), h('small', { text: 'cue sheet' }))),
            lamp, closeBtn),
        tabBar, stage);
    const tabButtons = {};

    for (const [id, no, label] of TABS) {
        const b = h('button', { class: 'sh-tab', type: 'button', role: 'tab', id: `sh-tab-${id}`, 'aria-controls': `sh-view-${id}`, onclick: () => api.show(id) }, h('i', { text: no }), label);
        tabButtons[id] = b;
        tabBar.append(b);
        views[id].el.id = `sh-view-${id}`;
        views[id].el.setAttribute('role', 'tabpanel');
        views[id].el.setAttribute('aria-labelledby', `sh-tab-${id}`);
        stage.append(views[id].el);
    }

    function applyTheme() {
        root.dataset.theme = app.settings.ui.theme;
        root.style.setProperty('--sh-width', `${Math.min(Math.max(app.settings.ui.width, 340), Math.max(340, window.innerWidth - 40))}px`);
    }

    // resize
    grip.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        grip.setPointerCapture(e.pointerId);
        const move = (ev) => { const w = Math.round(window.innerWidth - ev.clientX); app.settings.ui.width = Math.min(Math.max(w, 340), window.innerWidth - 40); applyTheme(); };
        const up = () => { grip.removeEventListener('pointermove', move); grip.removeEventListener('pointerup', up); app.update(() => {}); };
        grip.addEventListener('pointermove', move); grip.addEventListener('pointerup', up);
    });
    grip.addEventListener('keydown', (e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        app.update(s => { s.ui.width = Math.min(Math.max(s.ui.width + (e.key === 'ArrowLeft' ? 24 : -24), 340), window.innerWidth - 40); });
        applyTheme();
    });

    const api = {
        el: root,
        isOpen: () => !root.hidden,
        show(tab) {
            if (!views[tab]) tab = 'book';
            for (const [id] of TABS) {
                const on = id === tab;
                views[id].el.hidden = !on;
                tabButtons[id].classList.toggle('is-on', on);
                tabButtons[id].setAttribute('aria-selected', String(on));
                tabButtons[id].tabIndex = on ? 0 : -1;
            }
            if (app.settings.ui.tab !== tab) app.update(s => { s.ui.tab = tab; });
            views[tab].refresh?.();
            if (tab === 'book') views.book.focus();
        },
        open(tab) {
            root.hidden = false;
            document.body.classList.add('sh-docked');
            if (!app.settings.ui.open) app.update(s => { s.ui.open = true; });
            applyTheme();
            api.show(tab ?? app.settings.ui.tab);
        },
        close() {
            root.hidden = true;
            document.body.classList.remove('sh-docked');
            if (app.settings.ui.open) app.update(s => { s.ui.open = false; });
        },
        toggle() { return api.isOpen() ? api.close() : api.open(); },
    };

    tabBar.addEventListener('keydown', (e) => {
        const i = TABS.findIndex(([id]) => id === app.settings.ui.tab);
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            const next = TABS[(i + (e.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length][0];
            api.show(next); tabButtons[next].focus(); e.preventDefault();
        }
    });
    root.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.defaultPrevented && !app.busy && document.activeElement?.tagName !== 'TEXTAREA') api.close(); });

    app.on((evt) => {
        if (evt.type === 'busy') { lamp.classList.toggle('is-live', evt.busy); lamp.title = evt.busy ? 'Working' : 'Idle'; }
        if (evt.type === 'approval') lamp.classList.toggle('is-wait', !!evt.pending);
        if (evt.type === 'settings') applyTheme();
        if (evt.type === 'approval' && evt.pending && !api.isOpen()) api.open('book');
    });

    window.addEventListener('keydown', (e) => {
        const combo = app.settings.ui.hotkey;
        if (!combo || !matchesCombo(e, combo)) return;
        const t = e.target;
        if (t instanceof HTMLElement && t.closest('#stagehand_panel') && t.tagName === 'BUTTON' && t.textContent?.includes('Press the keys')) return;
        e.preventDefault();
        api.toggle();
    });
    window.addEventListener('resize', applyTheme);
    applyTheme();
    return api;
}
