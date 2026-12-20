from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome')
    pg = b.new_page(accept_downloads=True); logs=[]
    pg.on('pageerror', lambda e: logs.append('PAGEERROR: ' + str(e)))
    pg.goto('http://localhost:8765/dist/index.html')
    pg.set_input_files('#file', 'test/ref18.mp4')
    pg.wait_for_function("!document.getElementById('go').disabled", timeout=30000)
    pg.evaluate("document.getElementById('o-res').value='540'")
    pg.select_option('#t-secs', '10')
    pg.click('#tune')
    pg.wait_for_function("!document.getElementById('tune').disabled", timeout=900000)
    print(pg.inner_text('#tune-out'))
    b.close()
