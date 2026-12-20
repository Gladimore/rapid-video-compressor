from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome')
    pg = b.new_page(viewport={'width':390,'height':844}, device_scale_factor=2)
    pg.goto('http://localhost:8765/dist/index.html'); pg.wait_for_timeout(1500)
    pg.evaluate("document.querySelector('details').open = true")
    pg.locator('section.card:has(#presets)').screenshot(path='test/s5.png')
    b.close()
