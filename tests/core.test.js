import test from 'node:test';
import assert from 'node:assert/strict';
import { validate } from '../src/core/schema.js';
import { parseToolArguments } from '../src/core/toolargs.js';
import { hashOf, stableStringify, diffLines, changedPaths, truncateText } from '../src/core/util.js';
import { Journal, MemoryStore } from '../src/core/journal.js';

// ---------------------------------------------------------------- util
test('stableStringify is key-order independent and hashOf distinguishes content', () => {
    assert.equal(stableStringify({ b: 1, a: [2, { d: 1, c: 2 }] }), stableStringify({ a: [2, { c: 2, d: 1 }], b: 1 }));
    assert.notEqual(hashOf({ a: 1 }), hashOf({ a: 2 }));
    assert.equal(hashOf(undefined), hashOf(null));
    assert.notEqual(hashOf(new Blob(['abc'])), hashOf(new Blob(['abcd'])));
});

test('diffLines marks added, removed and unchanged lines', () => {
    const d = diffLines('a\nb\nc', 'a\nB\nc\nd');
    assert.deepEqual(d.map(x => x.type + ':' + x.text), ['same:a', 'del:b', 'add:B', 'same:c', 'add:d']);
    assert.deepEqual(diffLines('x', 'x').map(x => x.type), ['same']);
    const big = diffLines('a\n'.repeat(3000), 'b\n'.repeat(3000), { maxCells: 100 });
    assert.ok(big.some(x => x.type === 'add') && big.some(x => x.type === 'del'));
});

test('changedPaths lists leaf differences only', () => {
    const p = changedPaths({ a: 1, b: { c: 2, d: [1, 2] } }, { a: 1, b: { c: 3, d: [1, 2, 3] } });
    assert.deepEqual(p.map(x => x.path).sort(), ['b.c', 'b.d.2']);
});

test('truncateText reports truncation', () => {
    assert.equal(truncateText('abc', 10).truncated, false);
    const t = truncateText('abcdefghij', 4);
    assert.ok(t.truncated && t.text.startsWith('abcd') && t.text.includes('6 more'));
});

// ---------------------------------------------------------------- schema
const schema = {
    type: 'object',
    properties: {
        name: { type: 'string', minLength: 1 },
        depth: { type: 'integer', minimum: 0, maximum: 10, default: 4 },
        mode: { type: 'string', enum: ['a', 'b'] },
        keys: { type: 'array', items: { type: 'string' } },
        on: { type: 'boolean' },
    },
    required: ['name'],
    additionalProperties: false,
};

test('validate applies defaults and accepts valid input', () => {
    const r = validate(schema, { name: 'x' });
    assert.ok(r.ok); assert.equal(r.value.depth, 4);
});

test('validate coerces sloppy-but-obvious model output and says so', () => {
    const r = validate(schema, { name: 'x', depth: '7', on: 'true', keys: 'solo', mode: 'A' });
    assert.ok(r.ok, r.errors.join());
    assert.deepEqual([r.value.depth, r.value.on, r.value.keys, r.value.mode], [7, true, ['solo'], 'a']);
    assert.ok(r.coerced.length >= 4);
});

test('validate rejects with model-readable messages', () => {
    const r = validate(schema, { depth: 99, mode: 'z', bogus: 1 });
    assert.ok(!r.ok);
    const text = r.errors.join('\n');
    assert.match(text, /\$\.name: required/);
    assert.match(text, /\$\.depth: must be <= 10/);
    assert.match(text, /\$\.mode: must be one of/);
    assert.match(text, /unknown parameter\(s\) bogus/);
});

test('validate checks nested array items and non-integers', () => {
    const r = validate({ type: 'object', properties: { list: { type: 'array', items: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] } } } }, { list: [{ n: 1.5 }, {}] });
    assert.ok(!r.ok);
    assert.ok(r.errors.some(e => e.startsWith('$.list[0].n')));
    assert.ok(r.errors.some(e => e.startsWith('$.list[1].n: required')));
});

// ---------------------------------------------------------------- tool arguments
test('parseToolArguments handles clean, fenced, newline-in-string and trailing comma input', () => {
    assert.deepEqual(parseToolArguments('{"a":1}').value, { a: 1 });
    assert.deepEqual(parseToolArguments('```json\n{"a":1}\n```').value, { a: 1 });
    assert.deepEqual(parseToolArguments('{"text":"line1\nline2"}').value, { text: 'line1\nline2' });
    assert.deepEqual(parseToolArguments('{"a":[1,2,],}').value, { a: [1, 2] });
    assert.deepEqual(parseToolArguments('').value, {});
});

test('parseToolArguments does not rewrite True/False/None inside strings', () => {
    const r = parseToolArguments('{"text":"True story, None of it False","ok":True,}');
    assert.ok(r.ok);
    assert.equal(r.value.text, 'True story, None of it False');
    assert.equal(r.value.ok, true);
});

test('parseToolArguments flags cut-off output instead of silently accepting it', () => {
    const r = parseToolArguments('{"title":"Nava","content":"She was born in the');
    assert.ok(r.ok && r.truncated);
    assert.ok(!parseToolArguments('{"a":1}').truncated);
    assert.ok(!parseToolArguments('not json at all').ok);
    assert.ok(!parseToolArguments('[1,2]').ok);
});

// ---------------------------------------------------------------- journal
function makeWorld() {
    const world = { docs: new Map(), writes: [] };
    const resources = new Map([['doc', {
        read: async (key) => (world.docs.has(key) ? structuredClone(world.docs.get(key)) : null),
        write: async (key, state) => {
            world.writes.push([key, state]);
            if (state === null) world.docs.delete(key); else world.docs.set(key, structuredClone(state));
        },
    }]]);
    const journal = new Journal({ store: new MemoryStore(), resources, maxEntries: 5 });
    const change = async (key, mutate, tool = 't') => {
        const touches = [{ kind: 'doc', key, label: key }];
        const before = await journal.capture(touches);
        mutate();
        const after = await journal.capture(touches);
        return journal.record({ tool, summary: tool, before, after });
    };
    return { world, journal, change };
}

test('journal: undo and redo restore edits, creates and deletes', async () => {
    const { world, journal, change } = makeWorld();
    const created = await change('a', () => world.docs.set('a', { text: 'v1' }));
    const edited = await change('a', () => world.docs.set('a', { text: 'v2' }));
    const deleted = await change('a', () => world.docs.delete('a'));

    assert.ok((await journal.undo(deleted.id)).ok);
    assert.deepEqual(world.docs.get('a'), { text: 'v2' });
    assert.ok((await journal.undo(edited.id)).ok);
    assert.deepEqual(world.docs.get('a'), { text: 'v1' });
    assert.ok((await journal.undo(created.id)).ok);
    assert.ok(!world.docs.has('a'));
    assert.ok((await journal.redo(created.id)).ok);
    assert.deepEqual(world.docs.get('a'), { text: 'v1' });
});

test('journal: no-op changes are not recorded', async () => {
    const { world, change } = makeWorld();
    world.docs.set('a', { x: 1 });
    assert.equal(await change('a', () => {}), null);
});

test('journal: undo refuses when the resource changed since, and force keeps a safety copy', async () => {
    const { world, journal, change } = makeWorld();
    world.docs.set('a', { text: 'orig' });
    const e = await change('a', () => world.docs.set('a', { text: 'agent' }));
    world.docs.set('a', { text: 'user edited this afterwards' });

    const blocked = await journal.undo(e.id);
    assert.ok(!blocked.ok && blocked.needsForce);
    assert.deepEqual(world.docs.get('a'), { text: 'user edited this afterwards' });

    const forced = await journal.undo(e.id, { force: true });
    assert.ok(forced.ok && forced.forced);
    assert.deepEqual(world.docs.get('a'), { text: 'orig' });
    const saved = (await journal.get(e.id)).overwritten;
    assert.deepEqual(saved[0].state, { text: 'user edited this afterwards' });
});

test('journal: double undo and redo-before-undo are rejected', async () => {
    const { world, journal, change } = makeWorld();
    const e = await change('a', () => world.docs.set('a', { n: 1 }));
    assert.ok(!(await journal.redo(e.id)).ok);
    assert.ok((await journal.undo(e.id)).ok);
    assert.ok(!(await journal.undo(e.id)).ok);
});

test('journal: a multi-resource undo that fails halfway rolls back what it already did', async () => {
    const { world, journal } = makeWorld();
    world.docs.set('a', { v: 'a0' }); world.docs.set('b', { v: 'b0' });
    const touches = [{ kind: 'doc', key: 'a' }, { kind: 'doc', key: 'b' }];
    const before = await journal.capture(touches);
    world.docs.set('a', { v: 'a1' }); world.docs.set('b', { v: 'b1' });
    const after = await journal.capture(touches);
    const e = await journal.record({ tool: 't', summary: 't', before, after });

    // Make writing "a" (the second to be undone, since undo runs in reverse) fail once.
    const handler = journal.resources.get('doc');
    const realWrite = handler.write;
    handler.write = async (key, state) => { if (key === 'a') throw new Error('disk full'); return realWrite(key, state); };
    const r = await journal.undo(e.id);
    handler.write = realWrite;

    assert.ok(!r.ok && /disk full/.test(r.error) && r.rolledBack);
    assert.deepEqual(world.docs.get('b'), { v: 'b1' });
    assert.deepEqual(world.docs.get('a'), { v: 'a1' });
    assert.equal((await journal.get(e.id)).status, 'applied');
});

test('journal: undoTurn reverses a whole turn newest-first', async () => {
    const { world, journal } = makeWorld();
    const run = async (key, val) => {
        const t = [{ kind: 'doc', key }];
        const before = await journal.capture(t);
        world.docs.set(key, { val });
        return journal.record({ turnId: 'T1', tool: 't', summary: key, before, after: await journal.capture(t) });
    };
    await run('a', 1); await run('b', 2); await run('a', 3);
    assert.ok((await journal.undoTurn('T1')).ok);
    assert.ok(!world.docs.has('a') && !world.docs.has('b'));
});

test('journal: pruning drops the oldest entries but never the newest', async () => {
    const { world, journal, change } = makeWorld();
    for (let i = 0; i < 9; i++) await change('k', () => world.docs.set('k', { i }));
    const list = await journal.list();
    assert.equal(list.length, 5);
    assert.equal(list[0].seq, 9);
});

test('journal: blobs survive the round trip and take part in hashing', async () => {
    const world = new Map();
    const resources = new Map([['img', {
        read: async (k) => world.get(k) ?? null,
        write: async (k, s) => { if (s === null) world.delete(k); else world.set(k, s); },
    }]]);
    const journal = new Journal({ store: new MemoryStore(), resources });
    const t = [{ kind: 'img', key: 'x' }];
    world.set('x', { png: new Blob(['old-bytes']) });
    const before = await journal.capture(t);
    world.set('x', { png: new Blob(['new-bytes-longer']) });
    const e = await journal.record({ tool: 't', summary: 't', before, after: await journal.capture(t) });
    assert.ok(e);
    assert.ok((await journal.undo(e.id)).ok);
    assert.equal(await world.get('x').png.text(), 'old-bytes');
});

test('journal: touch options (like withImage) are remembered, so undo reads and writes the same parts', async () => {
    const seen = [];
    const world = { v: { text: 'a', img: 'one' } };
    const resources = new Map([['thing', {
        read: async (_k, touch) => { seen.push(['read', !!touch?.withImage]); return touch?.withImage ? { ...world.v } : { text: world.v.text }; },
        write: async (_k, state, touch) => { seen.push(['write', !!touch?.withImage]); world.v = { ...world.v, ...state }; },
    }]]);
    const journal = new Journal({ store: new MemoryStore(), resources });
    const touches = [{ kind: 'thing', key: 'k', withImage: true }];
    const before = await journal.capture(touches);
    world.v = { text: 'b', img: 'two' };
    const after = await journal.capture(touches);
    const e = await journal.record({ tool: 't', summary: 's', before, after });
    seen.length = 0;
    const r = await journal.undo(e.id);
    assert.ok(r.ok);
    assert.deepEqual(world.v, { text: 'a', img: 'one' }, 'the image part must be restored too');
    assert.ok(seen.every(([, flag]) => flag === true), `every handler call must see withImage: ${JSON.stringify(seen)}`);
});
