import json
from playwright.sync_api import sync_playwright
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome')
    pg = b.new_page()
    pg.goto('http://localhost:8765/dist/index.html')
    pg.set_input_files('#file', 'test/ref18.mp4')
    pg.wait_for_function("!document.getElementById('go').disabled", timeout=60000)
    r = pg.evaluate("__vcCall('run', { params: { file: __vcFile(), cfg: {codec:'avc',shortSide:540,scale:'encoder',latency:'quality',eq:8,dq:6,gopSec:4,audio:'copy',segments:1}, mode: 'bench', limitSec: 0, wallSec: 25, jobId: 's' } }).then(r => r.stats)")
    print({k: r[k] for k in ['totalMs','encoded','fps','waitEncMs','waitDecMs','waitMuxMs','backpressureMs']}, 'samples', len(r['samples']), r['samples'][:3])
    b.close()
