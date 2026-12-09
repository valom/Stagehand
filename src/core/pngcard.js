// Stagehand: reading character cards out of PNG files (the "chara" text chunk) and sniffing image types.
// Pure byte work, no DOM.

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function sniffImageType(bytes) {
    const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (b.length >= 8 && PNG_SIG.every((v, i) => b[i] === v)) return 'image/png';
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b.length >= 12 && String.fromCharCode(...b.slice(0, 4)) === 'RIFF' && String.fromCharCode(...b.slice(8, 12)) === 'WEBP') return 'image/webp';
    if (b.length >= 6 && String.fromCharCode(...b.slice(0, 3)) === 'GIF') return 'image/gif';
    return null;
}

/** Returns {keyword: text} for every tEXt chunk. Throws if this is not a PNG. */
export function readPngTextChunks(input) {
    const b = input instanceof Uint8Array ? input : new Uint8Array(input);
    if (sniffImageType(b) !== 'image/png') throw new Error('Not a PNG file.');
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const out = {};
    let pos = 8;
    while (pos + 12 <= b.length) {
        const len = dv.getUint32(pos);
        const type = String.fromCharCode(b[pos + 4], b[pos + 5], b[pos + 6], b[pos + 7]);
        const start = pos + 8;
        if (start + len > b.length) break;
        if (type === 'tEXt') {
            const data = b.subarray(start, start + len);
            const nul = data.indexOf(0);
            if (nul > 0) {
                const keyword = String.fromCharCode(...data.subarray(0, nul));
                out[keyword] = String.fromCharCode(...data.subarray(nul + 1));
            }
        }
        if (type === 'IEND') break;
        pos = start + len + 4;
    }
    return out;
}

function decodeB64Json(text) {
    const bin = atob(text.trim());
    const bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
    return JSON.parse(new TextDecoder('utf-8').decode(bytes));
}

/** @returns {object|null} the embedded card JSON (V3 "ccv3" is preferred over V2 "chara"), or null when none is present */
export function readCardFromPng(bytes) {
    const chunks = readPngTextChunks(bytes);
    for (const key of ['ccv3', 'chara']) {
        if (chunks[key]) {
            try { return decodeB64Json(chunks[key]); } catch { /* try the next */ }
        }
    }
    return null;
}

/** Pulls the fields an agent cares about out of a V1/V2/V3 card, whatever shape it is in. */
export function flattenCard(card) {
    const d = card?.data && typeof card.data === 'object' ? card.data : card ?? {};
    return {
        spec: card?.spec ?? null,
        name: d.name ?? '',
        description: d.description ?? '',
        personality: d.personality ?? '',
        scenario: d.scenario ?? '',
        first_mes: d.first_mes ?? '',
        mes_example: d.mes_example ?? '',
        alternate_greetings: Array.isArray(d.alternate_greetings) ? d.alternate_greetings : [],
        system_prompt: d.system_prompt ?? '',
        post_history_instructions: d.post_history_instructions ?? '',
        creator_notes: d.creator_notes ?? card?.creatorcomment ?? '',
        tags: Array.isArray(d.tags) ? d.tags : [],
        creator: d.creator ?? '',
        character_version: d.character_version ?? '',
        has_lorebook: !!(d.character_book?.entries?.length),
    };
}
