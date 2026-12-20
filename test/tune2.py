from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome')
    pg = b.new_page(accept_downloads=True); logs=[]
    pg.on('pageerror', lambda e: logs.append('PAGEERROR: ' + str(e)))
    pg.goto('http://localhost:8765/dist/index.html')
    pg.set_input_files('#file', 'test/ref18.mp4')
    pg.wait_for_function("!document.getElementById('go').disabled", timeout=30000)
    pg.evaluate("document.getElementById('o-res').value='540'")
    pg.select_option('#t-secs', '10'); pg.select_option('#t-sustain-s', '30')
    pg.click('#tune')
    pg.wait_for_function("!document.getElementById('tune').disabled", timeout=900000)
    print(pg.inner_text('#tune-out'))
    for r in pg.evaluate("window.__lastTune.filter(r => r.label.startsWith('Sustained')).map(r => [r.label, r.note, r.sustainedFps, r.burstFps, (r.samples||[]).length, r.err, r.wallSec])"): print('SUS', r)
    b.close(); raise SystemExit
    pg.click('#go')
    pg.wait_for_function("!document.getElementById('result').hidden || document.querySelector('#p-msg .err')", timeout=600000)
    print(pg.inner_text('#p-msg') if pg.is_visible('#p-msg .err') else pg.inner_text('#result h2')+' | '+pg.inner_text('#r-detail'))
    with pg.expect_download() as dl: pg.click('#r-dl')
    dl.value.save_as('test/p60_out.mp4')
    print(logs); b.close()
