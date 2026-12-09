import json, sys
sys.argv=['x']
exec(open('e2e.py').read().split("# ---------------------------------------------------------------- 0. boot")[0].replace("with sync_playwright() as p:", "p = sync_playwright().start()\nif True:"))
ev("""() => window.stagehand.app.update(s => { s.connection.baseUrl = 'http://127.0.0.1:9911/v1'; s.connection.apiKey = 'k'; s.connection.maxRetries = 0; })""")
items = run('make', [call('create_character', {'name': 'Dbg One', 'description': 'd'}), say('ok')])
j = ev("async () => { const e = (await window.stagehand.app.journal.list())[0]; return {tool: e.tool, touches: e.touches.map(t => ({before: t.before === null ? null : Object.keys(t.before), after: t.after && Object.keys(t.after), key: t.key}))}; }")
print(json.dumps(j))
r = ev("async () => { const e = (await window.stagehand.app.journal.list())[0]; return await window.stagehand.app.undo(e.id); }")
print(r)
print(ev("async () => { const c = window.SillyTavern.getContext(); const r = await fetch('/api/characters/all', {method:'POST', headers: c.getRequestHeaders(), body:'{}'}); return (await r.json()).map(c => c.avatar); }"))
import os; print(os.path.exists(f'{DATA}/characters/Dbg One.png'))
print(ev("() => window.SillyTavern.getContext().characters.map(c=>c.avatar)"))
