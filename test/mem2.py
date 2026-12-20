import time, subprocess
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome')
    pg = b.new_page()
    pg.goto('http://localhost:8765/dist/index.html')
    pg.set_input_files('#file', 'test/ref18.mp4')
    pg.wait_for_function("!document.getElementById('go').disabled", timeout=60000)
    pg.evaluate("document.getElementById('o-res').value='540'; document.getElementById('o-seg').value='2'")
    pg.click('#go'); t=time.time()
    while time.time()-t < 60:
        rss = int(subprocess.run("ps -eo rss,comm | grep -i chrome | awk '{s+=$1} END {print s}'", shell=True, capture_output=True, text=True).stdout.strip() or 0)//1024
        print(int(time.time()-t), 'rss', rss, '|', pg.inner_text('#p-pct'), pg.inner_text('#p-fps'), pg.inner_text('#p-out'), flush=True)
        if rss > 3000: break
        time.sleep(4)
    pg.click('#cancel'); time.sleep(2); b.close()
