// Stagehand: SillyTavern extension entry point. Wires the controller to the panel, the extensions menu and slash commands.

import { App } from './src/app.js';
import { createPanel } from './src/ui/panel.js';
import { h } from './src/ui/dom.js';

const ctx = () => globalThis.SillyTavern.getContext();

function addMenuEntry(panel) {
    const item = h('div', { id: 'stagehand_menu_item', class: 'list-group-item flex-container flexGap5', title: 'Open Stagehand', onclick: () => panel.toggle() },
        h('div', { class: 'fa-solid fa-masks-theater extensionsMenuExtensionButton' }),
        h('span', { text: 'Stagehand' }));
    document.getElementById('extensionsMenu')?.append(item);
}

function registerCommands(app, panel) {
    const { SlashCommandParser, SlashCommand, SlashCommandArgument, ARGUMENT_TYPE } = ctx();
    if (!SlashCommandParser || !SlashCommand) return;
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'stagehand',
        aliases: ['agent'],
        callback: async (_args, value) => {
            panel.open('book');
            const text = String(value ?? '').trim();
            if (text) app.send(text); // runs in the panel; the command does not wait for the whole turn
            return '';
        },
        unnamedArgumentList: [SlashCommandArgument.fromProps({ description: 'what to do (optional)', typeList: [ARGUMENT_TYPE.STRING], isRequired: false })],
        helpString: 'Opens Stagehand. Add text to give it a job right away, e.g. /agent make a lorebook entry for Nava.',
    }));
}

async function start() {
    const app = new App();
    await app.init();
    const panel = createPanel(app);
    document.body.append(panel.el);
    addMenuEntry(panel);
    registerCommands(app, panel);
    globalThis.stagehand = { app, panel }; // handy for debugging and for the end-to-end test
    if (app.settings.ui.open) panel.open();
}

jQuery(async () => {
    try { await start(); } catch (e) { console.error('[Stagehand] failed to start', e); globalThis.toastr?.error(`Stagehand failed to start: ${e?.message ?? e}`, 'Stagehand'); }
});
