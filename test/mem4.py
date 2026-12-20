import time, subprocess
from playwright.sync_api import sync_playwright
def procs():
    out = subprocess.run("ps -eo rss,args | grep -i chrom | grep -v grep", shell=True, capture_output=True, text=True).stdout
    d={}
    for l in out.splitlines():
        rss,args=l.strip().split(' ',1); t='browser'
        for k in ['--type=renderer','--type=gpu-process','utility-sub-type=media','--utility-sub-type=network','--type=utility','--type=zygote']:
            if k in args: t=k.split('=')[-1]; break
        d[t]=d.get(t,0)+int(rss)//1024
    return d
with sync_playwright() as p:
    b = p.chromium.launch(executable_path='/usr/bin/google-chrome')
    pg = b.new_page()
    pg.goto('http://localhost:8765/dist/index.html')
    pg.set_input_files('#file', 'test/ref18.mp4')
    pg.wait_for_function("!document.getElementById('go').disabled", timeout=60000)
    pg.evaluate("window.__r=null; __vcCall('run', { params: { file: __vcFile(), cfg: {codec:'avc',shortSide:540,scale:'encoder',latency:'quality',eq:8,dq:6,gopSec:4,audio:'drop',segments:2}, mode: 'decode', limitSec: 600, jobId: 'm' } }).then(r => window.__r = r.stats.fps, e => window.__r = String(e))")
    for i in range(12):
        print(procs(), pg.evaluate("window.__r"), flush=True)
        if pg.evaluate("window.__r"): break
        time.sleep(2)
    b.close()
