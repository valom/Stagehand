// Stagehand: files the user hands to the agent (text, lorebook JSON, card PNGs, images). Stored in IndexedDB, never uploaded
// anywhere except as part of a model request when the agent chooses to read or view one.

import { uid } from '../core/util.js';
import { sniffImageType, readCardFromPng } from '../core/pngcard.js';

export const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE_EDGE = 2048;
const MAX_IMAGE_BYTES = 3_500_000;
const TEXT_EXT = /\.(txt|md|markdown|json|jsonl|csv|tsv|yaml|yml|xml|html?|log|ini|cfg|srt|tex|rtf)$/i;

export class FileStore {
    constructor(store) { this.store = store; this.listeners = new Set(); }
    onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
    #emit() { for (const fn of this.listeners) { try { fn(); } catch (e) { console.error(e); } } }

    async add(file, nameOverride) {
        if (file.size > MAX_FILE_BYTES) throw new Error(`"${file.name}" is ${(file.size / 1048576).toFixed(1)} MB. The limit is ${MAX_FILE_BYTES / 1048576} MB per file.`);
        const head = new Uint8Array(await file.slice(0, 16).arrayBuffer());
        const sniffed = sniffImageType(head);
        const name = nameOverride ?? file.name ?? 'file';
        let kind = 'binary';
        let note = '';
        if (sniffed) {
            kind = 'image';
            if (sniffed === 'image/png') {
                try { if (readCardFromPng(new Uint8Array(await file.arrayBuffer()))) kind = 'card'; } catch { /* plain PNG */ }
            }
        } else if (file.type?.startsWith('text/') || TEXT_EXT.test(name) || file.type === 'application/json') {
            kind = 'text';
        } else if (/\.(pdf|docx?|epub)$/i.test(name)) {
            note = 'This format cannot be read yet. Export it as text or markdown and attach that.';
        }
        const rec = { id: uid(), name, type: sniffed ?? file.type ?? '', size: file.size, kind, note, addedAt: Date.now(), blob: file };
        await this.store.put(rec);
        this.#emit();
        return meta(rec);
    }

    async list() { return (await this.store.all()).map(meta); }
    async get(id) { return this.store.get(id); }
    async remove(id) { await this.store.delete(id); this.#emit(); }
    async clear() { await this.store.clear(); this.#emit(); }

    /** Resolves an id, an exact name, a case-insensitive name or a unique substring. Throws with the candidates when ambiguous. */
    async find(ref) {
        const all = await this.store.all();
        const q = String(ref ?? '').trim();
        const byId = all.find(f => f.id === q);
        if (byId) return byId;
        const lower = q.toLowerCase();
        const exact = all.filter(f => f.name === q);
        if (exact.length === 1) return exact[0];
        const ci = all.filter(f => f.name.toLowerCase() === lower);
        if (ci.length === 1) return ci[0];
        const sub = all.filter(f => f.name.toLowerCase().includes(lower));
        if (sub.length === 1) return sub[0];
        const candidates = (exact.length > 1 ? exact : ci.length > 1 ? ci : sub).map(f => f.name);
        if (candidates.length) throw new Error(`"${ref}" matches several files: ${candidates.join(', ')}. Use the exact name or id.`);
        throw new Error(`No attached file matches "${ref}". Attached: ${all.map(f => f.name).join(', ') || '(none)'}.`);
    }

    async text(rec) {
        const buf = new Uint8Array(await rec.blob.arrayBuffer());
        let text = new TextDecoder('utf-8').decode(buf);
        if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
        return text;
    }

    async bytes(rec) { return new Uint8Array(await rec.blob.arrayBuffer()); }

    /** A data URL the model can look at: at most 2048 px on the long edge and about 3.5 MB. */
    async imageDataUrl(rec) {
        const bitmap = await createImageBitmap(rec.blob);
        const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
        const w = Math.max(1, Math.round(bitmap.width * scale));
        const h = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        const g = canvas.getContext('2d');
        g.fillStyle = '#fff';
        g.fillRect(0, 0, w, h);
        g.drawImage(bitmap, 0, 0, w, h);
        bitmap.close?.();
        let q = 0.9;
        let blob;
        for (let i = 0; i < 5; i++) {
            blob = await new Promise(res => canvas.toBlob(res, 'image/jpeg', q));
            if (blob && blob.size <= MAX_IMAGE_BYTES) break;
            q -= 0.15;
        }
        if (!blob) throw new Error('The image could not be converted.');
        return { url: await blobToDataUrl(blob), width: w, height: h, bytes: blob.size };
    }
}

const meta = ({ blob, ...rest }) => rest;

export function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
        const r = new FileReader();
        r.onload = () => resolve(r.result);
        r.onerror = () => reject(r.error);
        r.readAsDataURL(blob);
    });
}
