import sys
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome')
    pg = b.new_page(accept_downloads=True); logs=[]
    pg.on('pageerror', lambda e: logs.append('PAGEERROR: ' + str(e)))
    pg.goto('http://localhost:8765/dist/index.html')
    pg.set_input_files('#file', 'test/a1080.mp4')
    pg.wait_for_function("!document.getElementById('go').disabled", timeout=30000)
    for seg, scale in [('2','canvas'),('3','encoder'),('1','encoder')]:
        pg.evaluate(f"document.getElementById('o-seg').value='{seg}';document.getElementById('o-scale').value='{scale}'")
        pg.click('#go')
        pg.wait_for_function("!document.getElementById('result').hidden || document.querySelector('#p-msg .err')", timeout=300000)
        if pg.is_visible('#p-msg .err'): print('ERR', pg.inner_text('#p-msg')); continue
        print(seg, scale, '|', pg.inner_text('#result h2'), '|', pg.inner_text('#r-size'), '|', pg.inner_text('#r-detail'))
        with pg.expect_download() as dl: pg.click('#r-dl')
        dl.value.save_as(f'test/seg{seg}_{scale}.mp4')
    print(logs)
    b.close()
