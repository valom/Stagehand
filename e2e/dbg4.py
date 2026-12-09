import json, sys
exec(open('e2e.py').read().split("# ---------------------------------------------------------------- 0. boot")[0].replace("with sync_playwright() as p:", "p = sync_playwright().start()\nif True:"))
ev("""() => window.stagehand.app.update(s => { s.connection.baseUrl = 'http://127.0.0.1:9911/v1'; s.connection.apiKey = 'k'; s.connection.maxRetries = 0; })""")
ev("async () => { const c = window.SillyTavern.getContext(); await c.selectCharacterById(c.characters.findIndex(x => x.avatar === 'default_Seraphina.png')); }")
page.wait_for_timeout(2500)
print('chat', ev("() => window.SillyTavern.getContext().chatId"))
run('note', [call('create_note', {'scope': 'global', 'title': 'Inject Test', 'text': 'BAN-injected-by-stagehand', 'position': 'chat', 'depth': 3}), say('ok')])
r = ev("""async () => { await globalThis.betterAuthorsNoteInterceptor([], 0, () => {}, 'normal'); const ep = window.SillyTavern.getContext().extensionPrompts; return Object.entries(ep).filter(([k]) => k.startsWith('better_authors_note_')).map(([k, v]) => ({k, value: v.value, depth: v.depth, position: v.position})); }""")
print(json.dumps(r))
