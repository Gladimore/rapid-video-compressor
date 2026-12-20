import sys, json, time
from playwright.sync_api import sync_playwright

URL = 'http://localhost:8765/dist/index.html'
files = sys.argv[1:] or ['test/a1080.mp4']

with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--autoplay-policy=no-user-gesture-required'])
    pg = b.new_page(accept_downloads=True)
    logs = []
    pg.on('console', lambda m: logs.append(m.type + ': ' + m.text))
    pg.on('pageerror', lambda e: logs.append('PAGEERROR: ' + str(e)))
    pg.goto(URL)
    for f in files:
        print('====', f)
        pg.set_input_files('#file', f)
        pg.wait_for_function("!document.getElementById('go').disabled || document.querySelector('#info-body .err')", timeout=30000)
        print(pg.inner_text('#info-body'))
        for preset in (sys.argv and ['fastest', 'smallest']):
            pg.click(f'#presets button[data-p={preset}]')
            t = time.time()
            pg.click('#go')
            pg.wait_for_function("!document.getElementById('result').hidden || document.querySelector('#p-msg .err')", timeout=300000)
            if pg.is_visible('#p-msg .err'):
                print('ERROR', pg.inner_text('#p-msg')); continue
            print(preset, '|', pg.inner_text('#result h2'), '|', pg.inner_text('#r-size'), pg.inner_text('#r-ratio'), '|', pg.inner_text('#r-detail'), '| wall', round(time.time() - t, 1))
            with pg.expect_download() as dl:
                pg.click('#r-dl')
            out = f'test/out_{f.split("/")[-1]}_{preset}.mp4'
            dl.value.save_as(out)
    if '--tune' in sys.argv[0:1] or True:
        pass
    print('\n'.join(logs[-20:]))
    b.close()
