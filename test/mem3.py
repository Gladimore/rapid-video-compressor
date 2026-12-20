import time, subprocess, sys, threading
from playwright.sync_api import sync_playwright
mode, seg = sys.argv[1], sys.argv[2]
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome')
    pg = b.new_page()
    pg.goto('http://localhost:8765/dist/index.html')
    pg.set_input_files('#file', 'test/ref18.mp4')
    pg.wait_for_function("!document.getElementById('go').disabled", timeout=60000)
    pg.evaluate(f"window.__r = null; __vcCall('run', {{ params: {{ file: __vcFile(), cfg: {{codec:'avc',shortSide:540,scale:'encoder',latency:'quality',eq:8,dq:6,gopSec:4,audio:'{ 'drop' if 'noaudio' in sys.argv else 'copy'}',segments:{seg}}}, mode: '{mode}', limitSec: 400, jobId: 'm' }} }}).then(r => window.__r = r.stats, e => window.__r = String(e))")
    t=time.time(); peak=0
    while time.time()-t < 120:
        rss = int(subprocess.run("ps -eo rss,comm | grep -i chrome | awk '{s+=$1} END {print s}'", shell=True, capture_output=True, text=True).stdout.strip() or 0)//1024
        peak=max(peak,rss)
        r = pg.evaluate("window.__r")
        if r or rss > 3000: break
        time.sleep(2)
    print(mode, seg, sys.argv[3:], 'peak', peak, 'secs', int(time.time()-t), (r if isinstance(r,str) else (r or {}).get('fps')))
    b.close()
