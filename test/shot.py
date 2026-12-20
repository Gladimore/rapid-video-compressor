from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome')
    pg = b.new_page(viewport={'width':390,'height':844}, device_scale_factor=2); errs=[]
    pg.on('pageerror', lambda e: errs.append(str(e)))
    pg.goto('http://localhost:8765/dist/index.html'); pg.wait_for_timeout(2500)
    pg.screenshot(path='test/s1.png')
    pg.screenshot(path='test/s1full.png', full_page=True)
    pg.set_input_files('#file', 'test/p60.mp4')
    pg.wait_for_function("!document.getElementById('go').disabled", timeout=30000)
    pg.evaluate("document.querySelector('details').open = true")
    pg.click('#go'); pg.wait_for_timeout(2500)
    pg.locator('#prog').screenshot(path='test/s2.png')
    pg.wait_for_function("!document.getElementById('result').hidden", timeout=120000)
    pg.locator('#result').screenshot(path='test/s3.png')
    pg.screenshot(path='test/s4full.png', full_page=True)
    print(errs); b.close()
