// Stagehand: IndexedDB storage for the undo journal, sessions and attached files.
// Journal entries and files can hold Blobs (card images), which structured clone stores natively.

const DB_NAME = 'stagehand';
const DB_VERSION = 1;
const STORES = ['journal', 'sessions', 'files'];

let dbPromise = null;

function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
            const db = req.result;
            for (const name of STORES) if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => { dbPromise = null; reject(req.error ?? new Error('IndexedDB could not be opened.')); };
        req.onblocked = () => reject(new Error('IndexedDB is blocked by another tab.'));
    });
    return dbPromise;
}

const wrap = (req) => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });

async function tx(store, mode, fn) {
    const db = await open();
    const t = db.transaction(store, mode);
    const done = new Promise((resolve, reject) => { t.oncomplete = () => resolve(); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error ?? new Error('Transaction aborted.')); });
    const result = await fn(t.objectStore(store));
    await done;
    return result;
}

/** A store object with the same shape the Journal expects. */
export function idbStore(name) {
    return {
        put: (v) => tx(name, 'readwrite', (s) => wrap(s.put(v))).then(() => undefined),
        get: (id) => tx(name, 'readonly', (s) => wrap(s.get(id))).then(v => v ?? null),
        all: () => tx(name, 'readonly', (s) => wrap(s.getAll())).then(list => list.sort((a, b) => (a.seq ?? a.addedAt ?? a.createdAt ?? 0) - (b.seq ?? b.addedAt ?? b.createdAt ?? 0))),
        delete: (id) => tx(name, 'readwrite', (s) => wrap(s.delete(id))).then(() => undefined),
        clear: () => tx(name, 'readwrite', (s) => wrap(s.clear())).then(() => undefined),
    };
}
