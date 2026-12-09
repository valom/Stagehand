from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    b = p.chromium.launch(); pg = b.new_page()
    logs = []
    pg.on('console', lambda m: logs.append(f'{m.type}: {m.text[:200]}'))
    pg.on('pageerror', lambda e: logs.append('PAGEERROR ' + str(e)[:300]))
    pg.on('requestfailed', lambda r: logs.append('REQFAIL ' + r.url[:120]))
    pg.on('response', lambda r: logs.append(f'{r.status} {r.url[:110]}') if r.status >= 400 else None)
    pg.goto('http://127.0.0.1:8123', wait_until='domcontentloaded'); pg.wait_for_timeout(15000)
    print(pg.evaluate("() => ({sh: !!window.stagehand, ctx: !!window.SillyTavern?.getContext, chars: window.SillyTavern?.getContext().characters?.length, scripts: [...document.scripts].map(s=>s.src).filter(s=>s.includes('third-party'))})"))
    print('\n'.join(logs[:40]))
