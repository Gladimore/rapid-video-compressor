import sys, time, subprocess
from playwright.sync_api import sync_playwright
seg = sys.argv[1]
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome')
    pg = b.new_page(accept_downloads=True)
    pg.goto('http://localhost:8765/dist/index.html')
    pg.set_input_files('#file', 'test/ref18.mp4')
    pg.wait_for_function("!document.getElementById('go').disabled", timeout=60000)
    pg.evaluate(f"document.getElementById('o-res').value='540'; document.getElementById('o-seg').value='{seg}'")
    pg.click('#go'); peak=0; t=time.time()
    while not pg.is_visible('#result') and not pg.is_visible('#p-msg .err') and time.time()-t<900:
        out = subprocess.run("ps -eo rss,comm | grep -i chrome | awk '{s+=$1} END {print s}'", shell=True, capture_output=True, text=True).stdout.strip()
        peak = max(peak, int(out or 0)); time.sleep(2)
    print('segments', seg, '|', pg.inner_text('#p-msg') if pg.is_visible('#p-msg .err') else pg.inner_text('#result h2'), '| peak chrome RSS MB', peak//1024)
    b.close()
