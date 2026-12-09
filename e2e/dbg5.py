import json
exec(open('e2e.py').read().split("# ---------------------------------------------------------------- 0. boot")[0].replace("with sync_playwright() as p:", "p = sync_playwright().start()\nif True:"))
ev("""() => window.stagehand.app.update(s => { s.connection.baseUrl = 'http://127.0.0.1:9911/v1'; s.connection.apiKey = 'k'; s.connection.maxRetries = 0; })""")
items = run('find', [call('list_slash_commands', {'query': 'echo'}), say('ok')])
t = [i for i in items if i['type']=='tool'][0]
print(t['status'], t.get('result'))
r = ev("async () => { const out = await window.stagehand.registry.get('list_slash_commands').run({query: 'echo', limit: 5}); return out; }") if False else None
print(ev("() => { const cmds = window.SillyTavern.getContext().SlashCommandParser.commands; return Object.keys(cmds).length; }"))
print(json.dumps(ev("() => window.stagehand.app.session.messages.filter(m => m.role === 'tool').slice(-1)[0].content"))[:400])
