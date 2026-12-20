import json
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome')
    pg = b.new_page(accept_downloads=True); logs=[]
    pg.on('pageerror', lambda e: logs.append('PAGEERROR: ' + str(e)))
    pg.goto('http://localhost:8765/dist/index.html')
    pg.set_input_files('#file', 'test/ref18.mp4')
    pg.wait_for_function("!document.getElementById('go').disabled", timeout=60000)
    print(pg.inner_text('#info-body').replace('\n',' | '))
    pg.evaluate("document.getElementById('o-res').value='540'; document.getElementById('o-scale').value='encoder'")
    pg.click('#go')
    pg.wait_for_function("!document.getElementById('result').hidden || document.querySelector('#p-msg .err')", timeout=1800000)
    print(pg.inner_text('#p-msg') if pg.is_visible('#p-msg .err') else pg.inner_text('#result h2') + ' | ' + pg.inner_text('#r-size') + ' ' + pg.inner_text('#r-ratio') + ' | ' + pg.inner_text('#r-detail'))
    m = pg.evaluate("performance.memory ? performance.memory.usedJSHeapSize : 0"); print('main heap MB', m/1e6)
    with pg.expect_download() as dl: pg.click('#r-dl')
    dl.value.save_as('test/ref18_out.mp4')
    print(logs); b.close()
