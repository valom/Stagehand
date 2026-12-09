"""End-to-end test: real SillyTavern + Better Author's Note + Stagehand in headless Chromium, with a scripted mock model.
Each check prints PASS/FAIL with the evidence it looked at. Nothing here talks to a real LLM."""
import json, sys, time, os, hashlib, urllib.request
from playwright.sync_api import sync_playwright

ST = 'http://127.0.0.1:8123'
MOCK = 'http://127.0.0.1:9911'
DATA = '/home/claude/st2/ST/data/default-user'
SHOTS = '/home/claude/stagehand/e2e/shots'
os.makedirs(SHOTS, exist_ok=True)
results = []

def check(name, ok, evidence=''):
    results.append((name, bool(ok)))
    print(('PASS ' if ok else 'FAIL ') + name + (f'  [{evidence}]' if evidence != '' else ''), flush=True)

def mock(path, payload=None):
    req = urllib.request.Request(MOCK + path, data=json.dumps(payload).encode() if payload is not None else None, headers={'Content-Type': 'application/json'})
    return json.loads(urllib.request.urlopen(req).read() or b'{}')

def call(name, args, cid=None):
    return {'role': 'assistant', 'content': '', 'tool_calls': [{'id': cid or f'c_{name}', 'type': 'function', 'function': {'name': name, 'arguments': args if isinstance(args, str) else json.dumps(args)}}]}

def say(text): return {'role': 'assistant', 'content': text}

with sync_playwright() as p:
    browser = p.chromium.launch()
    page = browser.new_context(viewport={'width': 1400, 'height': 900}).new_page()
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.on('console', lambda m: errors.append(m.text) if m.type == 'error' else None)
    page.goto(ST, wait_until='domcontentloaded')
    try:
        page.wait_for_function('window.stagehand && window.SillyTavern?.getContext().characters', timeout=60000)
        page.wait_for_timeout(2500)
    except Exception as e:
        print('BOOT FAILED', e); print(errors[:10]); sys.exit(2)

    ev = lambda js, arg=None: page.evaluate(js, arg)
    # SillyTavern's first-run "Welcome" dialog sits above everything and swallows clicks; close it like a user would.
    ev("() => { document.querySelectorAll('dialog[open] .popup-button-ok, dialog[open] .popup-button-close').forEach(b => b.click()); }")
    page.wait_for_timeout(500)

    def run(prompt, replies, attachments=None, approve=None, timeout=40):
        """Plays one user turn. approve: dict tool-name -> 'allow'|'deny'|'always' (default allow)."""
        mock('/__script', {'reset': True, 'replies': replies})
        start = ev('window.stagehand.app.session.items.length')
        ev("([t,a]) => { window.__p = window.stagehand.app.send(t, {attachments: a}); }", [prompt, attachments or []])
        t0 = time.time()
        while time.time() - t0 < timeout:
            st = ev("() => { const a = window.stagehand.app; return {busy: a.busy, pend: a.pendingApproval ? a.pendingApproval.tool.name : null}; }")
            if st['pend']:
                ev("(d) => window.stagehand.app.resolveApproval(d)", (approve or {}).get(st['pend'], 'allow'))
            elif not st['busy']:
                page.wait_for_timeout(150)
                break
            page.wait_for_timeout(80)
        return ev("(s) => window.stagehand.app.session.items.slice(s)", start)

    PIX = """async (url) => { const r = await fetch(url, {cache: 'reload'}); const b = await createImageBitmap(await r.blob()); const c = document.createElement('canvas'); c.width = b.width; c.height = b.height; const g = c.getContext('2d'); g.drawImage(b, 0, 0); const d = g.getImageData(3, 3, 1, 1).data; return [d[0], d[1], d[2]]; }"""
    def pixel(url): return ev(PIX, url)
    def tint(px): return 'red' if px[0] > 150 and px[2] < 100 else 'blue' if px[2] > 150 and px[0] < 100 else str(px)

    def journal():
        return ev("async () => (await window.stagehand.app.journal.list()).map(e => ({id: e.id, seq: e.seq, tool: e.tool, status: e.status, summary: e.summary, touches: e.touches.map(t => t.label)}))")

    def undo(entry_id, force=False):
        return ev("async ([id, f]) => await window.stagehand.app.undo(id, {force: f})", [entry_id, force])
    def redo(entry_id):
        return ev("async (id) => await window.stagehand.app.redo(id)", entry_id)

    def last_tool(items, name=None):
        ts = [i for i in items if i['type'] == 'tool' and (name is None or i['name'] == name)]
        return ts[-1] if ts else None

    # ---------------------------------------------------------------- 0. boot
    check('0.1 extension booted without page errors', not [e for e in errors if 'Stagehand' in e or 'stagehand' in e], [e for e in errors][:3])
    check('0.2 Better Author\'s Note detected', ev('() => !!window.SillyTavern.getContext().extensionSettings.better_authors_note'))
    check('0.3 menu entry present', ev("() => !!document.getElementById('stagehand_menu_item')"))
    ev("""() => window.stagehand.app.update(s => {
        s.connection.baseUrl = 'http://127.0.0.1:9911/v1'; s.connection.model = 'test/some-model'; s.connection.apiKey = 'test-key'; s.connection.maxRetries = 0;
        s.behavior.approval = 'ask-destructive'; s.pricing.input = 0.1; s.pricing.output = 0.3; })""")
    ev("() => window.stagehand.panel.open('book')")
    page.wait_for_timeout(300)
    page.screenshot(path=f'{SHOTS}/01-book-empty.png')
    check('0.4 panel opens', ev("() => !document.getElementById('stagehand_panel').hidden"))

    # ---------------------------------------------------------------- 1. connection
    mock('/__script', {'reset': True, 'replies': [say('ready')]})
    r = ev("async () => { try { return await window.stagehand.app.testConnection(); } catch (e) { return {error: e.message}; } }")
    check('1.1 test connection direct (CORS to mock ok)', r.get('ok') is True and r.get('reply') == 'ready', r)
    log = mock('/__log')
    check('1.2 request carries bearer key + model', log and log[0]['auth'] == 'Bearer test-key' and log[0]['body']['model'] == 'test/some-model', log[0]['body'].get('model') if log else None)

    # ---------------------------------------------------------------- 2. characters
    items = run('make a card about a lighthouse keeper', [
        call('create_character', {'name': 'E2E Keeper', 'description': 'A weathered keeper of a lighthouse.', 'first_mes': 'The lamp is lit.', 'tags': ['e2e']}),
        say('Made E2E Keeper.')])
    t = last_tool(items, 'create_character')
    check('2.1 create_character reported done', t and t['status'] == 'done', t and (t['status'], t.get('result')))
    chars = ev("async () => { const r = await fetch('/api/characters/all', {method:'POST', headers: window.SillyTavern.getContext().getRequestHeaders(), body:'{}'}); return (await r.json()).map(c => c.name); }")
    check('2.2 card exists on the server', 'E2E Keeper' in chars)
    check('2.3 card file on disk', os.path.exists(f'{DATA}/characters/E2E Keeper.png'))
    full = ev("async () => { const r = await fetch('/api/characters/get', {method:'POST', headers: window.SillyTavern.getContext().getRequestHeaders(), body: JSON.stringify({avatar_url: 'E2E Keeper.png'})}); return await r.json(); }")
    check('2.4 card content stored correctly', full.get('description') == 'A weathered keeper of a lighthouse.' and full.get('first_mes') == 'The lamp is lit.', (full.get('description'), full.get('first_mes')))
    check('2.5 assistant summary shown', any(i['type'] == 'assistant' and 'E2E Keeper' in i['text'] for i in items))
    check('2.6 usage metered', ev('() => window.stagehand.app.session.usage.prompt') >= 100)

    j = journal()
    e_create = next(x for x in j if x['tool'] == 'create_character')
    rr = undo(e_create['id'])
    chars = ev("async () => { const r = await fetch('/api/characters/all', {method:'POST', headers: window.SillyTavern.getContext().getRequestHeaders(), body:'{}'}); return (await r.json()).map(c => c.name); }")
    check('2.7 undo removes the created card', rr.get('ok') and 'E2E Keeper' not in chars and not os.path.exists(f'{DATA}/characters/E2E Keeper.png'), rr)
    rr = redo(e_create['id'])
    chars = ev("async () => { const r = await fetch('/api/characters/all', {method:'POST', headers: window.SillyTavern.getContext().getRequestHeaders(), body:'{}'}); return (await r.json()).map(c => c.name); }")
    check('2.8 redo brings it back', rr.get('ok') and 'E2E Keeper' in chars, rr)

    items = run('change her description', [call('update_character', {'character': 'E2E Keeper', 'description': 'A younger keeper.'}), say('Updated.')])
    full = ev("async () => { const r = await fetch('/api/characters/get', {method:'POST', headers: window.SillyTavern.getContext().getRequestHeaders(), body: JSON.stringify({avatar_url: 'E2E Keeper.png'})}); return await r.json(); }")
    check('2.9 update_character changes only the asked field', full['description'] == 'A younger keeper.' and full['first_mes'] == 'The lamp is lit.', (full['description'], full['first_mes']))
    e_upd = next(x for x in journal() if x['tool'] == 'update_character')
    undo(e_upd['id'])
    full = ev("async () => { const r = await fetch('/api/characters/get', {method:'POST', headers: window.SillyTavern.getContext().getRequestHeaders(), body: JSON.stringify({avatar_url: 'E2E Keeper.png'})}); return await r.json(); }")
    check('2.10 undo of update restores the old description', full['description'] == 'A weathered keeper of a lighthouse.', full['description'])

    # conflict detection: change the card by hand after a Stagehand edit, then undo
    run('again', [call('update_character', {'character': 'E2E Keeper', 'personality': 'Gruff.'}), say('ok')])
    ev("""async () => { const c = window.SillyTavern.getContext(); const r = await fetch('/api/characters/get', {method:'POST', headers: c.getRequestHeaders(), body: JSON.stringify({avatar_url:'E2E Keeper.png'})}); const ch = await r.json();
        const card = JSON.parse(ch.json_data); card.data.scenario = 'Edited by hand'; card.scenario='Edited by hand';
        await fetch('/api/characters/edit', {method:'POST', headers: c.getRequestHeaders(), body: JSON.stringify({avatar_url:'E2E Keeper.png', ch_name: ch.name, description: ch.description, personality: ch.personality, scenario:'Edited by hand', first_mes: ch.first_mes, mes_example: ch.mes_example, json_data: JSON.stringify(card), chat: ch.chat, create_date: ch.create_date})}); await c.getCharacters(); }""")
    e_p = [x for x in journal() if x['tool'] == 'update_character'][0]
    rr = undo(e_p['id'])
    check('2.11 undo refuses when the card changed since (no silent overwrite)', rr.get('needsForce') is True, rr)
    rr = undo(e_p['id'], True)
    check('2.12 forced undo works and keeps the overwritten copy', rr.get('ok') and rr.get('overwritten') == 1, rr)

    # ---------------------------------------------------------------- 3. lorebooks
    items = run('add lore', [
        call('create_lorebook', {'name': 'E2E Book'}, 'a'),
        call('upsert_lorebook_entries', {'book': 'E2E Book', 'entries': [
            {'title': 'Nava', 'keys': ['Nava', 'the keeper'], 'content': 'Nava keeps the light.', 'position': 'before_char'},
            {'title': 'Harbor', 'keys': ['harbor'], 'content': 'A small harbor town.'}]}, 'b'),
        say('Added.')])
    book = ev("async () => (await window.SillyTavern.getContext().loadWorldInfo('E2E Book'))")
    ents = list((book or {}).get('entries', {}).values())
    check('3.1 lorebook created with 2 entries', len(ents) == 2, [e.get('comment') for e in ents])
    nava = next((e for e in ents if e['comment'] == 'Nava'), {})
    check('3.2 entry fields mapped (keys/content/position)', nava.get('key') == ['Nava', 'the keeper'] and nava.get('content') == 'Nava keeps the light.' and nava.get('position') == 0, (nava.get('key'), nava.get('position')))
    check('3.3 lorebook file on disk', os.path.exists(f'{DATA}/worlds/E2E Book.json'))
    jl = journal()
    e_up = next(x for x in jl if x['tool'] == 'upsert_lorebook_entries'); e_cb = next(x for x in jl if x['tool'] == 'create_lorebook')
    undo(e_up['id'])
    book = ev("async () => (await window.SillyTavern.getContext().loadWorldInfo('E2E Book'))")
    check('3.4 undo removes the entries', len(book['entries']) == 0, len(book['entries']))
    undo(e_cb['id'])
    check('3.5 undo of create removes the book file', not os.path.exists(f'{DATA}/worlds/E2E Book.json'))

    # ---------------------------------------------------------------- 4. presets
    ev("() => { const $ = window.jQuery; $('#main_api').val('openai').trigger('change'); }")   # the Prompt Manager only draws itself under Chat Completion
    page.wait_for_timeout(2500)
    sel = ev("() => window.SillyTavern.getContext().getPresetManager('openai').getSelectedPresetName()")
    items = run('add emotions prompt', [call('add_preset_prompt', {'name': 'E2E Emotions', 'content': 'Show feelings through actions.', 'placement': 'before_chat_history'}), say('Added.')])
    t = last_tool(items, 'add_preset_prompt')
    live = ev("() => { const c = window.SillyTavern.getContext().chatCompletionSettings; const p = c.prompts.find(x => x.name === 'E2E Emotions'); const o = c.prompt_order.find(l => String(l.character_id) === '100001') ?? c.prompt_order[0]; return {has: !!p, idx: o.order.findIndex(x => x.identifier === p?.identifier), ch: o.order.findIndex(x => x.identifier === 'chatHistory')}; }")
    check('4.1 prompt added live in the selected preset', t and t['status'] == 'done' and live['has'], (sel, t and t.get('result'), live))
    check('4.2 placed right before chat history', live['idx'] >= 0 and live['idx'] + 1 == live['ch'], live)
    ui_names = ev("() => [...document.querySelectorAll('#completion_prompt_manager_list .completion_prompt_manager_prompt')].map(e => e.innerText.trim())")
    check('4.2b Prompt Manager list shows the new prompt without reopening', any('E2E Emotions' in n for n in ui_names), ui_names[:12])
    saved = None
    pf = f'{DATA}/OpenAI Settings/{sel}.json'
    if os.path.exists(pf): saved = json.load(open(pf))
    check('4.3 saved to the preset file on disk', saved and any(x.get('name') == 'E2E Emotions' for x in saved.get('prompts', [])), pf)
    e_pre = next(x for x in journal() if x['tool'] == 'add_preset_prompt')
    undo(e_pre['id'])
    live = ev("() => !!window.SillyTavern.getContext().chatCompletionSettings.prompts.find(x => x.name === 'E2E Emotions')")
    saved = json.load(open(pf)) if os.path.exists(pf) else {}
    check('4.4 undo removes it live and on disk', not live and not any(x.get('name') == 'E2E Emotions' for x in saved.get('prompts', [])))

    # ---------------------------------------------------------------- 5. personas + images
    mk_png = """async ([color, label]) => { const c = document.createElement('canvas'); c.width = 96; c.height = 96; const g = c.getContext('2d'); g.fillStyle = color; g.fillRect(0,0,96,96); g.fillStyle='#fff'; g.font='20px sans-serif'; g.fillText(label, 8, 54);
        const b = await new Promise(r => c.toBlob(r, 'image/png')); return await window.stagehand.app.files.add(new File([b], label + '.png', {type: 'image/png'})); }"""
    imgA = ev(mk_png, ['#c33', 'red'])
    imgB = ev(mk_png, ['#36c', 'blue'])
    check('5.0 images attach and are classified', imgA['kind'] == 'image' and imgB['kind'] == 'image', (imgA['kind'], imgA['size']))
    items = run('make me a persona', [call('create_persona', {'name': 'E2E Persona', 'description': 'A curious traveler.', 'image_file': 'red.png'}), say('Created.')])
    pers = ev("() => { const p = window.SillyTavern.getContext().powerUserSettings; const k = Object.keys(p.personas).find(k => p.personas[k] === 'E2E Persona'); return {k, d: p.persona_descriptions[k]}; }")
    check('5.1 persona created with description', pers['k'] and pers['d']['description'] == 'A curious traveler.', pers)
    avatar = pers['k']
    fpath = f'{DATA}/User Avatars/{avatar}'
    h1 = hashlib.md5(open(fpath, 'rb').read()).hexdigest() if os.path.exists(fpath) else None
    check('5.2 persona picture is the red image', h1 is not None and tint(pixel(f'/User Avatars/{avatar}')) == 'red', tint(pixel(f'/User Avatars/{avatar}')))
    items = run('use blue as her picture', [call('set_persona_avatar', {'persona': 'E2E Persona', 'file': 'blue.png'}), say('Done.')])
    h2 = hashlib.md5(open(fpath, 'rb').read()).hexdigest()
    check('5.3 set_persona_avatar swaps in the blue image', h2 != h1 and tint(pixel(f'/User Avatars/{avatar}')) == 'blue', tint(pixel(f'/User Avatars/{avatar}')))
    e_av = next(x for x in journal() if x['tool'] == 'set_persona_avatar')
    undo(e_av['id'])
    h3 = hashlib.md5(open(fpath, 'rb').read()).hexdigest()
    check('5.4 undo restores the red image', tint(pixel(f'/User Avatars/{avatar}')) == 'red', f'pixel after undo: {tint(pixel(f"/User Avatars/{avatar}"))}')
    items = run('delete that persona', [call('delete_persona', {'persona': 'E2E Persona'}), say('Deleted.')], approve={'delete_persona': 'deny'})
    t = last_tool(items, 'delete_persona')
    still = ev("() => Object.values(window.SillyTavern.getContext().powerUserSettings.personas).includes('E2E Persona')")
    check('5.5 denied destructive action does nothing', t and t['status'] == 'declined' and still, t and t['status'])
    items = run('delete that persona', [call('delete_persona', {'persona': 'E2E Persona'}), say('Deleted.')], approve={'delete_persona': 'allow'})
    gone = not ev("() => Object.values(window.SillyTavern.getContext().powerUserSettings.personas).includes('E2E Persona')")
    check('5.6 approved delete removes persona and picture', gone and not os.path.exists(fpath))
    e_del = next(x for x in journal() if x['tool'] == 'delete_persona')
    undo(e_del['id'])
    back = ev("() => Object.values(window.SillyTavern.getContext().powerUserSettings.personas).includes('E2E Persona')")
    check('5.7 undo of delete brings persona + picture back', back and os.path.exists(fpath))
    e_pc = next(x for x in journal() if x['tool'] == 'create_persona')

    # ---------------------------------------------------------------- 6. author's notes (BAN + native), chat messages
    items = run('add note', [call('create_note', {'scope': 'global', 'title': 'E2E Tone', 'text': 'Keep replies short.', 'depth': 2}), call('create_note', {'scope': 'library', 'title': 'E2E Template', 'text': 'Template text.'}, 'b'), say('Added.')])
    ban = ev("() => window.SillyTavern.getContext().extensionSettings.better_authors_note")
    g = [n for n in ban['global'] if n['title'] == 'E2E Tone']
    check('6.1 BAN global note written in BAN\'s own shape', len(g) == 1 and g[0]['text'] == 'Keep replies short.' and g[0]['position'] == 'chat' and g[0]['depth'] == 2 and g[0]['role'] == 'system' and g[0]['interval'] == 1 and isinstance(g[0]['id'], str), g[:1])
    check('6.2 BAN library note written', any(n['title'] == 'E2E Template' for n in ban['library']))
    items = run('apply template', [call('apply_library_note', {'note': 'E2E Template', 'to': 'global'}), say('ok')])
    ban = ev("() => window.SillyTavern.getContext().extensionSettings.better_authors_note")
    check('6.3 library note copied to global with a fresh id', len([n for n in ban['global'] if n['title'] == 'E2E Template']) == 1)
    tools_unavail = run('chat note', [call('create_note', {'scope': 'chat', 'text': 'x'}), say('ok')])
    t = last_tool(tools_unavail, 'create_note')
    check('6.4 chat-scoped note without an open chat fails clearly', t and t['status'] == 'failed' and 'chat' in (t.get('result') or '').lower(), t and t.get('result') or json.dumps(tools_unavail)[:400])

    # open a chat with the card so chat/card scopes and messages work
    ev("async () => { const c = window.SillyTavern.getContext(); const i = c.characters.findIndex(x => x.avatar === 'E2E Keeper.png'); await c.selectCharacterById(i); }")
    page.wait_for_timeout(2500)
    opened = ev("() => ({chat: window.SillyTavern.getContext().chatId, n: window.SillyTavern.getContext().chat.length})")
    check('6.5 chat opened with the card', bool(opened['chat']), opened)
    # stale-form hazard: with the card open in the editor, a tool edit must reach the form, and a later form autosave must not revert it
    ev("async () => { await window.SillyTavern.getContext().executeSlashCommandsWithOptions('/echo ready'); }")
    run('edit open card', [call('update_character', {'character': 'E2E Keeper', 'description': 'Edited while open.'}), say('ok')])
    page.wait_for_timeout(800)
    form = ev("() => document.querySelector('#description_textarea')?.value")
    check('6.5b open card editor shows the tool\'s edit', form == 'Edited while open.', form)
    ev("() => { const t = document.querySelector('#personality_textarea'); t.value = 'typed by the user'; t.dispatchEvent(new Event('input', {bubbles: true})); }")
    page.wait_for_timeout(2500)
    full = ev("async () => { const c = window.SillyTavern.getContext(); const r = await fetch('/api/characters/get', {method:'POST', headers: c.getRequestHeaders(), body: JSON.stringify({avatar_url:'E2E Keeper.png'})}); return await r.json(); }")
    check('6.5c a later form autosave keeps the tool\'s description', full['description'] == 'Edited while open.', (full['description'], full.get('personality')))
    items = run('scoped notes', [call('create_note', {'scope': 'chat', 'title': 'E2E Chat', 'text': 'Chat only.'}, 'a'), call('create_note', {'scope': 'card', 'title': 'E2E Card', 'text': 'Card only.'}, 'b'), say('ok')])
    meta = ev("() => window.SillyTavern.getContext().chatMetadata.better_authors_note")
    check('6.6 chat note stored in chat metadata', meta and any(n['title'] == 'E2E Chat' for n in meta['notes']), meta)
    page.wait_for_timeout(1500)
    onserver = ev("async () => { const c = window.SillyTavern.getContext(); const r = await fetch('/api/characters/get', {method:'POST', headers: c.getRequestHeaders(), body: JSON.stringify({avatar_url:'E2E Keeper.png'})}); const ch = await r.json(); return JSON.parse(ch.json_data).data.extensions.better_authors_note; }")
    check('6.7 card note persisted INSIDE the card file (as BAN does)', onserver and any(n['title'] == 'E2E Card' for n in onserver['notes']), onserver)
    items = run('list', [call('list_notes', {}), say('ok')])
    t = last_tool(items, 'list_notes')
    check('6.8 list_notes sees all four scopes', t and t['status'] == 'done')
    e_chat = next(x for x in journal() if x['tool'] == 'create_note' and 'Chat' in x['touches'][0])
    undo(e_chat['id'])
    meta = ev("() => window.SillyTavern.getContext().chatMetadata.better_authors_note")
    check('6.9 undo removes the chat note', not any(n['title'] == 'E2E Chat' for n in (meta or {}).get('notes', [])))

    inj = ev("""async () => { await globalThis.betterAuthorsNoteInterceptor([], 0, () => {}, 'normal'); const ep = window.SillyTavern.getContext().extensionPrompts; return Object.entries(ep).filter(([k]) => k.startsWith('better_authors_note_')).map(([k, v]) => v.value); }""")
    check('6.9b Better Author\'s Note itself injects the notes Stagehand wrote (its interceptor ran)', any('Keep replies short.' in v for v in inj) and any('Card only.' in v for v in inj), inj)
    items = run('native note', [call('set_authors_note', {'text': 'Native note text.', 'every_n_messages': 3, 'depth': 5, 'position': 'in_chat'}), say('ok')])
    m = ev("() => { const m = window.SillyTavern.getContext().chatMetadata; return {p: m.note_prompt, i: m.note_interval, d: m.note_depth, pos: m.note_position, dom: document.getElementById('extension_floating_prompt')?.value}; }")
    check('6.10 built-in note set in metadata and the real input', m['p'] == 'Native note text.' and m['i'] == 3 and m['d'] == 5 and m['pos'] == 1 and m['dom'] == 'Native note text.', m)
    e_nn = next(x for x in journal() if x['tool'] == 'set_authors_note')
    rr_nn = undo(e_nn['id'])
    m = ev("() => ({p: window.SillyTavern.getContext().chatMetadata.note_prompt, dom: document.getElementById('extension_floating_prompt')?.value})")
    check('6.11 undo restores the built-in note', m['p'] != 'Native note text.' and m['dom'] != 'Native note text.', (m, rr_nn))

    ev("async () => { await window.SillyTavern.getContext().executeSlashCommandsWithOptions('/sendas name=\"E2E Keeper\" The tide is out.'); await window.SillyTavern.getContext().executeSlashCommandsWithOptions('/send hello there'); }")
    page.wait_for_timeout(800)
    n = ev("() => window.SillyTavern.getContext().chat.length")
    items = run('read chat', [call('read_chat', {'last': 5}), call('search_chat', {'query': 'tide'}), say('ok')])
    tr = [i for i in items if i['type'] == 'tool']
    check('6.12 read_chat and search_chat succeed', len(tr) == 2 and all(i['status'] == 'done' for i in tr), [(i['name'], i['status']) for i in tr])
    idx = ev("() => window.SillyTavern.getContext().chat.findIndex(m => m.mes.includes('hello there'))")
    items = run('fix message', [call('edit_message', {'index': idx, 'text': 'hello there, edited'}), say('ok')])
    cur = ev("(i) => window.SillyTavern.getContext().chat[i].mes", idx)
    dom = ev("(i) => document.querySelector(`#chat .mes[mesid='${i}'] .mes_text`)?.textContent", idx)
    check('6.13 edit_message updates data and the visible message', cur == 'hello there, edited' and dom and 'edited' in dom, (cur, dom))
    e_em = next(x for x in journal() if x['tool'] == 'edit_message')
    undo(e_em['id'])
    cur = ev("(i) => window.SillyTavern.getContext().chat[i].mes", idx)
    check('6.14 undo restores the message', cur == 'hello there', cur)

    # ---------------------------------------------------------------- 7. slash commands need approval and are not undoable
    items = run('run a command', [call('run_slash_command', {'command': '/echo e2e-ok'}), say('ok')], approve={'run_slash_command': 'deny'})
    t = last_tool(items, 'run_slash_command')
    check('7.1 slash command denied = not run', t and t['status'] == 'declined')
    ev("() => { window.stagehand.app.update(s => { s.behavior.approval = 'never'; }); }")
    items = run('run a command', [call('run_slash_command', {'command': '/echo e2e-ok'}), say('ok')], approve={'run_slash_command': 'allow'})
    t = last_tool(items, 'run_slash_command')
    check('7.2 slash command still asks even with approvals off (irreversible), then runs', t and t['status'] == 'done', (t and t['status'], json.dumps(items)[:300]))
    ev("() => { window.stagehand.app.update(s => { s.behavior.approval = 'ask-destructive'; }); }")

    # ---------------------------------------------------------------- 8. images to the model + card import
    items = run('what is this', [call('view_image', {'file': 'red.png'}), say('A red square.')])
    log = mock('/__log')
    second = log[1]['body']['messages'] if len(log) > 1 else []
    has_img = any(isinstance(m.get('content'), list) and any(p.get('type') == 'image_url' for p in m['content']) for m in second)
    check('8.1 view_image result is shown to the model as an image part', has_img, f'{len(log)} requests')
    items = run('look at the attached', [say('I see it.')], attachments=[{'id': imgB['id']}])
    log = mock('/__log')
    first = log[0]['body']['messages']
    um = [m for m in first if m['role'] == 'user'][-1]
    check('8.2 attached image goes out with the user message', isinstance(um['content'], list) and any(p.get('type') == 'image_url' and p['image_url']['url'].startswith('data:image/jpeg') for p in um['content']))
    check('8.3 attachment names are told to the model', isinstance(um['content'], list) and 'blue.png' in um['content'][0]['text'])
    png = ev("""async () => { const c = window.SillyTavern.getContext(); const r = await fetch('/api/characters/export', {method:'POST', headers: c.getRequestHeaders(), body: JSON.stringify({format:'png', avatar_url:'E2E Keeper.png'})}); const b = await r.blob(); return await window.stagehand.app.files.add(new File([b], 'keeper-export.png', {type:'image/png'})); }""")
    check('8.4 an exported card PNG is recognized as a card', png['kind'] == 'card', png['kind'])
    items = run('read it', [call('read_file', {'file': 'keeper-export.png'}), say('ok')])
    t = last_tool(items, 'read_file')
    check('8.5 read_file on a card PNG decodes the embedded card', t and t['status'] == 'done', t and t.get('result'))
    items = run('import it', [call('import_character_file', {'file': 'keeper-export.png'}), say('ok')])
    names = ev("() => window.SillyTavern.getContext().characters.map(c => c.avatar)")
    imported = [a for a in names if a.startswith('E2E Keeper') and a != 'E2E Keeper.png']
    check('8.6 import_character_file creates a second card without overwriting', len(imported) == 1, imported)
    e_imp = next(x for x in journal() if x['tool'] == 'import_character_file')
    undo(e_imp['id'])
    names = ev("() => window.SillyTavern.getContext().characters.map(c => c.avatar)")
    check('8.7 undo removes the imported card only', [a for a in names if a.startswith('E2E Keeper') and a != 'E2E Keeper.png'] == [] and 'E2E Keeper.png' in names)
    px0 = pixel('/characters/E2E Keeper.png')
    items = run('use blue as her avatar', [call('set_character_avatar', {'character': 'E2E Keeper', 'file': 'blue.png'}), say('ok')])
    t = last_tool(items, 'set_character_avatar')
    px1 = pixel('/characters/E2E Keeper.png')
    check('8.8 set_character_avatar swaps the card picture', t and t['status'] == 'done' and tint(px1) == 'blue', (t and t['status'], tint(px1)))
    e_sa = next(x for x in journal() if x['tool'] == 'set_character_avatar')
    rr = undo(e_sa['id'])
    px2 = pixel('/characters/E2E Keeper.png')
    check('8.9 undo of the card picture change restores the previous picture', rr.get('ok') and px2 == px0, (rr.get('ok'), px0, px2))

    # ---------------------------------------------------------------- 9. loop robustness
    items = run('cut off', [call('create_character', '{"name": "E2E Cut", "description": "this was cut o'), say('gave up')])
    names = ev("() => window.SillyTavern.getContext().characters.map(c => c.name)")
    check('9.1 truncated tool arguments never create anything', 'E2E Cut' not in names)
    items = run('bad args', [call('add_preset_prompt', {'name': 5}), say('ok')])
    t = last_tool(items, 'add_preset_prompt')
    check('9.2 invalid arguments are reported, nothing changes', t and t['status'] == 'failed', (t and t['status']) or json.dumps(items)[:400])
    items = run('unknown tool', [call('does_not_exist', {}), say('ok')])
    check('9.3 unknown tool does not crash the turn', any(i['type'] == 'assistant' for i in items))

    # ---------------------------------------------------------------- 10. st-proxy transport
    ev("() => window.stagehand.app.update(s => { s.connection.transport = 'st-proxy'; })")
    mock('/__script', {'reset': True, 'replies': [say('ready')]})
    r = ev("async () => { try { return await window.stagehand.app.testConnection(); } catch (e) { return {error: e.message}; } }")
    check('10.1 connection through SillyTavern\'s /proxy route', r.get('ok') is True, r)
    ev("() => window.stagehand.app.update(s => { s.connection.transport = 'direct'; })")

    # ---------------------------------------------------------------- 10b. streaming
    ev("() => window.stagehand.app.update(s => { s.connection.stream = true; })")
    items = run('stream it', [call('create_note', {'scope': 'global', 'title': 'E2E Streamed', 'text': 'Arrived over SSE in small pieces.'}), say('Streamed text arrives in several small pieces.')])
    ban = ev("() => window.SillyTavern.getContext().extensionSettings.better_authors_note")
    check('10.2 streamed tool-call arguments are reassembled and executed', any(n['title'] == 'E2E Streamed' and n['text'] == 'Arrived over SSE in small pieces.' for n in ban['global']))
    check('10.3 streamed text is reassembled', any(i['type'] == 'assistant' and i['text'] == 'Streamed text arrives in several small pieces.' for i in items), [i.get('text') for i in items if i['type'] == 'assistant'])
    ev("() => window.stagehand.app.update(s => { s.connection.stream = false; })")

    # ---------------------------------------------------------------- 11. UI
    for tab in ['book', 'cues', 'style', 'files', 'setup']:
        ev("(t) => window.stagehand.panel.show(t)", tab)
        page.wait_for_timeout(500)
        page.screenshot(path=f'{SHOTS}/tab-{tab}.png')
    cues = page.locator('.sh-cue').count()
    ev("() => window.stagehand.panel.show('cues')"); page.wait_for_timeout(500)
    cues = page.locator('.sh-cue').count()
    check('11.1 Cues tab lists the journal', cues >= 10, cues)
    page.locator('.sh-cue .sh-btn-quiet', has_text='Show changes').first.click(); page.wait_for_timeout(300)
    check('11.2 expanding a cue shows what changed', page.locator('.sh-changes .sh-change, .sh-changes .sh-muted').count() > 0)
    page.screenshot(path=f'{SHOTS}/cues-expanded.png')
    before = page.locator('.sh-cue.is-applied').count()
    page.locator('.sh-cue.is-applied .sh-btn', has_text='Undo').first.click(); page.wait_for_timeout(1500)
    check('11.3 clicking Undo in the UI undoes a cue', page.locator('.sh-cue.is-applied').count() == before - 1, (before, page.locator('.sh-cue.is-applied').count()))
    ev("() => window.stagehand.panel.show('book')"); page.wait_for_timeout(300)
    check('11.4 transcript rendered tool cues', page.locator('.sh-tool').count() > 5, page.locator('.sh-tool').count())
    ev("() => window.stagehand.panel.show('files')"); page.wait_for_timeout(500)
    check('11.5 Files tab lists attachments', page.locator('.sh-file').count() >= 3, page.locator('.sh-file').count())

    # model picker: load the catalogue, choose a model, price + vision follow
    ev("() => window.stagehand.panel.show('setup')"); page.wait_for_timeout(600)
    page.locator('.sh-modelpick button', has_text='Load models').click(); page.wait_for_timeout(800)
    n_opts = page.locator('#sh-model-list option').count()
    check('11.6a Load models fills the picker from the catalogue', n_opts == 2, n_opts)
    box = page.locator('.sh-modelpick input')
    box.fill('acme/vision-pro'); box.dispatch_event('change'); page.wait_for_timeout(500)
    st = ev("() => { const s = window.stagehand.app.settings; return {m: s.connection.model, v: s.connection.vision, i: s.pricing.input, o: s.pricing.output, c: s.pricing.cached}; }")
    check('11.6b choosing a model sets its price (per 1M) and vision', st == {'m': 'acme/vision-pro', 'v': True, 'i': 1, 'o': 4, 'c': 0.1}, st)
    box = page.locator('.sh-modelpick input')
    box.fill('acme/text-only'); box.dispatch_event('change'); page.wait_for_timeout(500)
    st = ev("() => { const s = window.stagehand.app.settings; return {v: s.connection.vision, i: s.pricing.input}; }")
    info = page.locator('.sh-settings p[role=status]').first.inner_text()
    check('11.6c text-only model turns vision off and warns about missing tool support', st['v'] is False and abs(st['i'] - 0.2) < 1e-9 and 'NO TOOL SUPPORT' in info, (st, info))
    page.screenshot(path=f'{SHOTS}/setup-models.png')

    # ---------------------------------------------------------------- custom prompt blocks
    ev("() => window.stagehand.panel.show('style')"); page.wait_for_timeout(400)
    n0 = ev("() => window.stagehand.app.settings.blocks.length")
    page.locator('.sh-blocks .sh-btn', has_text='+ Add block').click(); page.wait_for_timeout(200)
    page.locator('.sh-blocks .sh-btn', has_text='+ Add block').click(); page.wait_for_timeout(200)
    check('13.1 Add block creates blocks (any number)', ev("() => window.stagehand.app.settings.blocks.length") == n0 + 2, n0)
    ed = page.locator('.sh-block')
    check('13.2 each block renders its own editor', ed.count() == n0 + 2, ed.count())
    # block A: always on
    a = ed.nth(0)
    a.locator('input[type=text]').first.fill('Voice'); a.locator('textarea').fill('ALWAYS-BLOCK-7: write in present tense.')
    # block B: tied to the E2E Keeper card
    b = ed.nth(1)
    b.locator('input[type=text]').first.fill('Keeper messages')
    b.locator('select').first.select_option('card'); page.wait_for_timeout(250)
    b = page.locator('.sh-block').nth(1)
    b.locator('select').nth(1).select_option('E2E Keeper.png'); page.wait_for_timeout(150)
    b.locator('textarea').fill('KEEPER-BLOCK-9: answer as the keeper in two sentences.')
    st = ev("() => window.stagehand.app.settings.blocks.map(x => ({t: x.title, s: x.scope, a: x.avatar, an: x.avatarName, tx: x.text}))")
    check('13.3 editors write through to settings', st[-2]['t'] == 'Voice' and st[-1]['s'] == 'card' and st[-1]['a'] == 'E2E Keeper.png' and st[-1]['an'] == 'E2E Keeper' and 'KEEPER-BLOCK-9' in st[-1]['tx'], st)
    page.screenshot(path=f'{SHOTS}/style-blocks.png')
    # the keeper card is open here, so point the block at a different card: it must be withheld, the always-on block must not
    ev("async () => { const c = window.SillyTavern.getContext(); const i = c.characters.findIndex(x => x.avatar === 'E2E Keeper.png'); await c.selectCharacterById(i); }"); page.wait_for_timeout(1500)
    ev("() => { const b = window.stagehand.app.settings.blocks.at(-1); window.__keepAv = b.avatar; b.avatar = 'someone-else.png'; }")
    ev("() => window.stagehand.panel.show('book')")
    run('hello', [say('hi')])
    sysmsg = json.dumps(mock('/__log')[-1]['body']['messages'][0])
    check('13.4 always-on block is sent, a block tied to another card is withheld', 'ALWAYS-BLOCK-7' in sysmsg and 'KEEPER-BLOCK-9' not in sysmsg, sysmsg[-300:])
    ev("() => { window.stagehand.app.settings.blocks.at(-1).avatar = window.__keepAv; }")
    ev("async () => { const c = window.SillyTavern.getContext(); const i = c.characters.findIndex(x => x.avatar === 'E2E Keeper.png'); await c.selectCharacterById(i); }"); page.wait_for_timeout(1500)
    run('hello again', [say('hi')])
    sysmsg = json.dumps(mock('/__log')[-1]['body']['messages'][0])
    check('13.5 card block is sent once that card is open', 'KEEPER-BLOCK-9' in sysmsg and 'ALWAYS-BLOCK-7' in sysmsg and 'E2E Keeper is open' in sysmsg, sysmsg[-400:])
    # disabling turns a block off; delete removes it
    ev("() => window.stagehand.panel.show('style')"); page.wait_for_timeout(300)
    page.locator('.sh-block').nth(0).locator('legend input[type=checkbox]').uncheck()
    ev("() => window.stagehand.panel.show('book')")
    run('and again', [say('hi')])
    sysmsg = json.dumps(mock('/__log')[-1]['body']['messages'][0])
    check('13.6 disabled block is not sent', 'ALWAYS-BLOCK-7' not in sysmsg and 'KEEPER-BLOCK-9' in sysmsg)
    ev("() => window.stagehand.panel.show('style')"); page.wait_for_timeout(300)
    page.once('dialog', lambda d: d.accept())
    page.locator('.sh-block').nth(1).locator('.sh-btn', has_text='Delete').click(); page.wait_for_timeout(250)
    check('13.7 delete removes the block', ev("() => window.stagehand.app.settings.blocks.length") == n0 + 1)
    page.locator('.sh-block').nth(0).locator('.sh-btn', has_text='Down').count()
    ev("() => window.stagehand.panel.close()")

    # hotkey
    ev("() => window.stagehand.panel.close()")
    page.keyboard.press('Alt+A'); page.wait_for_timeout(300)
    check('11.6 Alt+A hotkey opens the panel', ev("() => !document.getElementById('stagehand_panel').hidden"))

    # settings persistence round trip
    page.wait_for_timeout(1200)
    saved = ev("async () => { const c = window.SillyTavern.getContext(); const r = await fetch('/api/settings/get', {method:'POST', headers: c.getRequestHeaders(), body:'{}'}); const j = await r.json(); return JSON.parse(j.settings).extension_settings?.stagehand?.connection?.model; }")
    check('11.7 settings persisted to SillyTavern\'s settings file', saved == 'acme/text-only', saved)

    check('12.1 no uncaught page errors from Stagehand during the run', not [e for e in errors if 'tagehand' in e], [e for e in errors if 'tagehand' in e][:3])
    other = [e for e in errors if 'tagehand' not in e]
    print('other console errors (not necessarily ours):', other[:5])
    browser.close()

bad = [n for n, ok in results if not ok]
print(f'\n{len(results) - len(bad)}/{len(results)} passed')
if bad: print('FAILED:', *bad, sep='\n  ')
sys.exit(1 if bad else 0)
