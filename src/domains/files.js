// Stagehand: files the user attached to the panel (text, images, character card PNGs). Read-only tools; nothing here changes ST.

import { defineTool, ToolError } from '../core/agent.js';
import { estimateTokens } from '../core/util.js';
import { flattenCard } from '../core/pngcard.js';
import { cardFromRecord } from './characters.js';

const READ_CHUNK = 20000;

export function fileDomain({ files }) {
    const tools = [
        defineTool({
            name: 'list_files',
            description: 'List files the user attached in the Files tab: name, kind (text, image, card, binary), size.',
            parameters: { type: 'object', additionalProperties: false, properties: {} },
            run: async () => ({
                files: (await files.list()).map(f => ({ name: f.name, id: f.id, kind: f.kind, bytes: f.size, note: f.note || undefined })),
            }),
        }),

        defineTool({
            name: 'read_file',
            description: `Read an attached text file, or the card embedded in an attached card PNG. Long files come in chunks of ${READ_CHUNK} characters; pass "offset" to continue.`,
            parameters: { type: 'object', additionalProperties: false, required: ['file'], properties: { file: { type: 'string', description: 'Name or id.' }, offset: { type: 'integer', minimum: 0, default: 0 } } },
            run: async ({ file, offset }) => {
                const rec = await files.find(file);
                if (rec.kind === 'card') {
                    const card = await cardFromRecord(files, rec);
                    return { file: rec.name, kind: 'card', card: flattenCard(card) };
                }
                if (rec.kind === 'image') throw new ToolError(`"${rec.name}" is an image. Use view_image.`);
                if (rec.kind !== 'text') throw new ToolError(`"${rec.name}" cannot be read as text.`, { hint: rec.note || undefined });
                const text = await files.text(rec);
                const slice = text.slice(offset, offset + READ_CHUNK);
                const end = offset + slice.length;
                return {
                    file: rec.name, offset, chars: slice.length, total_chars: text.length, tokens_total: estimateTokens(text),
                    next_offset: end < text.length ? end : undefined, text: slice,
                };
            },
        }),

        defineTool({
            name: 'view_image',
            description: 'Look at an attached image (or the picture of an attached card PNG). The image is shown to you in the next message.',
            parameters: { type: 'object', additionalProperties: false, required: ['file'], properties: { file: { type: 'string', description: 'Name or id.' } } },
            run: async ({ file }) => {
                const rec = await files.find(file);
                if (!['image', 'card'].includes(rec.kind)) throw new ToolError(`"${rec.name}" is not an image.`);
                const img = await files.imageDataUrl(rec);
                return { file: rec.name, width: img.width, height: img.height, images: [img.url] };
            },
        }),
    ];
    return { resources: {}, tools };
}
