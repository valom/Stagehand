// Stagehand: gathers every domain's tools and undo handlers in one place.

import { characterDomain } from './characters.js';
import { lorebookDomain } from './lorebooks.js';
import { presetDomain } from './presets.js';
import { personaDomain } from './personas.js';
import { noteDomain } from './notes.js';
import { chatDomain } from './chat.js';
import { fileDomain } from './files.js';
import { slashDomain } from './stscript.js';

export function buildDomains({ files }) {
    const parts = [
        characterDomain({ files }), lorebookDomain(), presetDomain(), personaDomain({ files }),
        noteDomain(), chatDomain(), fileDomain({ files }), slashDomain(),
    ];
    const resources = {};
    const tools = [];
    for (const p of parts) {
        for (const [kind, handler] of Object.entries(p.resources)) {
            if (resources[kind]) throw new Error(`Duplicate resource kind "${kind}".`);
            resources[kind] = handler;
        }
        tools.push(...p.tools);
    }
    return { resources, tools };
}
