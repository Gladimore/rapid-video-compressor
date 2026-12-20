import time, subprocess, sys
from playwright.sync_api import sync_playwright
seg=sys.argv[1]
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome', args=['--enable-precise-memory-info','--js-flags=--expose-gc'])
    pg = b.new_page()
    pg.add_init_script("window.Worker = undefined")
    pg.goto('http://localhost:8765/dist/index.html')
    pg.set_input_files('#file', 'test/ref18.mp4')
    pg.wait_for_function("!document.getElementById('go').disabled", timeout=60000)
    pg.evaluate(f"window.__r=null; __vcCall('run', {{ params: {{ file: __vcFile(), cfg: {{codec:'avc',shortSide:540,scale:'encoder',latency:'quality',eq:8,dq:6,gopSec:4,audio:'drop',segments:{seg}}}, mode: 'bench', limitSec: 300, jobId: 'm' }} }}).then(r => window.__r = r.stats.fps, e => window.__r = String(e))")
    t=time.time()
    while time.time()-t<200:
        h = pg.evaluate("(gc&&gc(), performance.memory.usedJSHeapSize/1e6|0)")
        rss = int(subprocess.run("ps -eo rss,args | grep -i 'type=renderer' | grep -v grep | awk '{s+=$1} END {print s}'", shell=True, capture_output=True, text=True).stdout.strip() or 0)//1024
        r = pg.evaluate("window.__r"); print(int(time.time()-t), 'heapMB', h, 'rendererMB', rss, r, flush=True)
        if r: break
        time.sleep(3)
    b.close()
