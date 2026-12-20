{
'use strict';
const $ = (id) => document.getElementById(id);
const fmtB = (b) => b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b >= 1e6 ? (b / 1e6).toFixed(1) + ' MB' : (b / 1e3).toFixed(0) + ' KB';
const fmtT = (s) => { if (!isFinite(s)) return '–'; s = Math.max(0, Math.round(s)); const m = Math.floor(s / 60); return m ? m + 'm ' + String(s % 60).padStart(2, '0') + 's' : s + 's'; };
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- engine host: worker if possible, main thread otherwise ----------
const libText = $('lib-mb').textContent, engText = $('lib-engine').textContent;
let worker = null, mode = 'worker', seq = 0;
const pending = new Map();
function startWorker() {
  try {
    const url = URL.createObjectURL(new Blob([libText, '\n;\n', engText], { type: 'text/javascript' }));
    worker = new Worker(url);
    worker.onmessage = (ev) => {
      const m = ev.data, p = pending.get(m.id);
      if (!p) return;
      if (m.type === 'done') { pending.delete(m.id); p.resolve(m.value); }
      else if (m.type === 'error') { pending.delete(m.id); p.reject(new Error(m.message)); }
      else p.onEvent && p.onEvent(m);
    };
    worker.onerror = (e) => { for (const p of pending.values()) p.reject(new Error('Worker crashed: ' + (e.message || 'unknown'))); pending.clear(); worker = null; };
  } catch (e) { worker = null; }
  if (!worker) loadMain();
}
let mainAbort = null;
function loadMain() {
  mode = 'main';
  if (window.VCEngine) return;
  for (const t of [libText, engText]) { const s = document.createElement('script'); s.textContent = t; document.head.appendChild(s); }
}
function call(type, payload, onEvent) {
  if (!worker && mode === 'worker') startWorker();
  if (worker) {
    const id = ++seq;
    return new Promise((resolve, reject) => { pending.set(id, { resolve, reject, onEvent }); worker.postMessage(Object.assign({ id, type }, payload)); });
  }
  const E = window.VCEngine;
  if (type === 'probe') return E.probe(payload.file);
  if (type === 'caps') return E.caps();
  if (type === 'verify') return E.verify(payload.file, payload.cfg);
  mainAbort = { aborted: false };
  return E.runJob(Object.assign({}, payload.params, { target: 'memory' }), onEvent || (() => {}), mainAbort);
}
function abort() { if (worker) worker.postMessage({ type: 'abort' }); if (mainAbort) mainAbort.aborted = true; }

// ---------- state / settings ----------
const PRESETS = {
  fastest: { codec: 'avc', shortSide: 720, scale: 'encoder', latency: 'quality', preset: 'fast', smoothing: 'medium', eq: 8, dq: 6, optLatency: false, gopSec: 4, audio: 'copy', segments: 1, maxFps: 0 },
  balanced: { codec: 'avc', shortSide: 720, scale: 'encoder', latency: 'quality', preset: 'balanced', smoothing: 'high', maxRatio: 0.75, eq: 8, dq: 6, optLatency: false, gopSec: 4, audio: 'copy', segments: 1, maxFps: 0 },
  smallest: { codec: 'hevc', shortSide: 540, scale: 'encoder', latency: 'quality', preset: 'small', smoothing: 'high', maxRatio: 0.45, eq: 8, dq: 6, optLatency: false, gopSec: 4, audio: 'copy', segments: 1, maxFps: 0 },
};
let store = {}; try { store = JSON.parse(localStorage.getItem('vc-tuned') || '{}'); } catch (e) {}
let file = null, info = null, busy = false, lastOut = null, benchLog = [];
let preset = 'fastest';

function readAdv() {
  const c = Object.assign({}, PRESETS[preset]);
  c.codec = $('o-codec').value; c.shortSide = +$('o-res').value; c.scale = $('o-scale').value; c.latency = $('o-lat').value;
  c.eq = +$('o-eq').value; c.dq = +$('o-dq').value; c.audio = $('o-audio').value; c.optLatency = $('o-optlat').checked; c.segments = 1; c.maxFps = +$('o-fps').value;
  const kb = +$('o-kbps').value; c.bitrate = kb > 0 ? kb * 1000 : 0;
  return c;
}
function writeAdv(c) {
  $('o-codec').value = c.codec; $('o-res').value = String(c.shortSide); $('o-scale').value = c.scale; $('o-lat').value = c.latency;
  $('o-eq').value = String(c.eq); $('o-dq').value = String(c.dq); $('o-audio').value = c.audio; $('o-optlat').checked = !!c.optLatency; $('o-fps').value = String(c.maxFps || 0);
  $('o-kbps').value = c.bitrate ? Math.round(c.bitrate / 1000) : '';
}
function setPreset(p) {
  preset = p;
  document.querySelectorAll('#presets button').forEach((b) => b.setAttribute('aria-pressed', b.dataset.p === p));
  const c = Object.assign({}, PRESETS[p]);
  if (p === 'fastest' && store.best) Object.assign(c, store.best.cfg);
  writeAdv(c);
  $('tuned-note').textContent = p === 'fastest' && store.best ? 'Using the settings auto-tune measured fastest on this device (' + store.best.fps.toFixed(0) + ' fps).' : '';
}
document.querySelectorAll('#presets button').forEach((b) => b.addEventListener('click', () => setPreset(b.dataset.p)));

// ---------- file selection ----------
async function pick(f) {
  if (!f || busy) return;
  file = f; info = null; lastOut = null;
  $('result').hidden = true; $('prog').hidden = true;
  $('info').hidden = false; $('info-body').innerHTML = '<p>Reading ' + esc(f.name) + '…</p>';
  try {
    info = await call('probe', { file: f });
    renderInfo();
    $('go').disabled = false; $('tune').disabled = false;
  } catch (e) {
    $('info-body').innerHTML = '<p class="err">Could not read this file: ' + esc(e.message) + '</p>';
  }
}
$('file').addEventListener('change', (e) => pick(e.target.files[0]));
const drop = $('drop');
['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', (e) => pick(e.dataTransfer.files[0]));

function renderInfo() {
  const v = info.video, a = info.audio;
  const rows = [
    ['File', esc(info.name)], ['Size', fmtB(info.size)], ['Length', fmtT(info.duration)], ['Container', esc(info.container || '?')],
  ];
  if (v) {
    rows.push(['Video', esc((v.codec || '?').toUpperCase()) + ' · ' + v.codedWidth + '×' + v.codedHeight + (v.rotation ? ' (rotated ' + v.rotation + '°)' : '') + ' · ' + v.fps.toFixed(2) + ' fps']);
    rows.push(['Video bitrate', (v.bitrate / 1e6).toFixed(2) + ' Mbps · ~' + v.estFrames.toLocaleString() + ' frames']);
    if (v.colorSpace && /pq|hlg/.test(v.colorSpace.transfer || '')) rows.push(['Note', 'HDR source (' + esc(v.colorSpace.transfer) + '). Output is SDR; colors are converted when resizing.']);
    if (!v.decodable) rows.push(['Problem', '<span class="err">This browser can’t decode this video codec.</span>']);
  } else rows.push(['Video', '<span class="err">none found</span>']);
  rows.push(['Audio', a ? esc(a.codec) + ' · ' + a.channels + ' ch · ' + a.sampleRate + ' Hz' + (a.copyable ? ' · copied as-is' : ' · <span class="err">can’t be copied; will be dropped</span>') : 'none']);
  $('info-body').innerHTML = '<dl class="rows">' + rows.map(([k, v]) => '<div><dt>' + k + '</dt><dd>' + v + '</dd></div>').join('') + '</dl>';
}

// ---------- wake lock / navigation guard ----------
let wake = null, hiddenMs = 0, hiddenAt = 0;
async function lockOn() { try { if ('wakeLock' in navigator) wake = await navigator.wakeLock.request('screen'); } catch (e) { wake = null; } }
function lockOff() { try { wake && wake.release(); } catch (e) {} wake = null; }
document.addEventListener('visibilitychange', () => {
  if (!busy) return;
  if (document.hidden) hiddenAt = performance.now();
  else { if (hiddenAt) hiddenMs += performance.now() - hiddenAt; hiddenAt = 0; lockOn(); }
});
window.addEventListener('beforeunload', (e) => { if (busy) { e.preventDefault(); e.returnValue = ''; } });

// ---------- compress ----------
const spark = [];
function drawSpark() {
  const c = $('spark'), w = c.clientWidth, h = c.clientHeight; if (!w) return;
  c.width = w * devicePixelRatio; c.height = h * devicePixelRatio;
  const g = c.getContext('2d'); g.scale(devicePixelRatio, devicePixelRatio); g.clearRect(0, 0, w, h);
  if (spark.length < 2) return;
  const max = Math.max(...spark) * 1.1;
  g.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue('--lime').trim() || '#cdf35c'; g.lineWidth = 2; g.beginPath();
  spark.forEach((v, i) => { const x = i / (spark.length - 1) * w, y = h - v / max * h; i ? g.lineTo(x, y) : g.moveTo(x, y); });
  g.stroke();
}
function setBusy(b) { busy = b; $('go').disabled = b || !file; $('tune').disabled = b || !file; $('file').disabled = b; $('cancel').hidden = !b; }

$('go').addEventListener('click', async () => {
  if (!file || busy) return;
  const cfg = readAdv();
  setBusy(true); hiddenMs = 0; spark.length = 0;
  $('result').hidden = true; $('prog').hidden = false; $('p-msg').textContent = 'Starting…';
  if (lastOut && lastOut.url) URL.revokeObjectURL(lastOut.url);
  await lockOn();
  let startInfo = null;
  const t0 = performance.now();
  try {
    const r = await call('run', { params: { file, cfg, mode: 'full', target: 'opfs', jobId: Date.now() } }, (m) => {
      if (m.type === 'start') { startInfo = m; $('p-msg').textContent = 'Encoding ' + m.out.w + '×' + m.out.h + ' ' + (cfg.codec === 'hevc' ? 'HEVC' : 'H.264') + ' · audio ' + m.audio + (mode === 'main' ? ' · main thread' : ''); }
      if (m.type === 'progress') {
        const done = m.encoded, pct = Math.min(1, done / m.totalFrames), el = m.elapsed / 1000;
        const fps = done / Math.max(0.001, el);
        if (m.samples && m.samples.length) { spark.push(m.samples[0].fps); drawSpark(); }
        $('bar').style.width = (pct * 100).toFixed(1) + '%';
        $('p-pct').textContent = (pct * 100).toFixed(1) + '%';
        $('p-x').textContent = (startInfo ? (done / startInfo.fps) / Math.max(0.001, el) : 0).toFixed(1) + '×';  // startInfo.fps = output fps
        $('p-fps').textContent = fps.toFixed(0);
        $('p-eta').textContent = fmtT((m.totalFrames - done) / Math.max(1, fps));
        $('p-el').textContent = fmtT(el);
        $('p-out').textContent = fmtB(m.bytes);
      }
    });
    const st = r.stats, wall = (performance.now() - t0) / 1000;
    let outFile;
    if (r.result.kind === 'opfs') {
      const root = await navigator.storage.getDirectory();
      outFile = await (await root.getFileHandle(r.result.name)).getFile();
    } else outFile = r.result.blob;
    const name = file.name.replace(/\.[^.]+$/, '') + '-compressed.mp4';
    const blob = outFile instanceof File ? outFile : new File([outFile], name, { type: 'video/mp4' });
    lastOut = { blob, name, url: URL.createObjectURL(blob) };
    const early = st.samples.slice(2, 12), late = st.samples.slice(-10);
    const avg = (a) => a.reduce((s, x) => s + x.fps, 0) / Math.max(1, a.length);
    const drop = early.length >= 5 && late.length >= 5 && st.samples.length > 30 ? 1 - avg(late) / avg(early) : null;
    const runRec = {
      kind: 'full', when: new Date().toString(), ua: navigator.userAgent, engineHost: mode, file: { size: file.size, duration: info.duration, video: info.video, audio: info.audio },
      cfg, encCfg: st.encCfg, wallSec: wall, mediaSec: st.mediaSec, speedX: info.duration / wall, fps: st.fps, outBytes: st.outBytes, ratio: file.size / st.outBytes,
      outKbps: st.outKbps, initMs: st.initMs, flushMs: st.flushMs, finalizeMs: st.finalizeMs, demuxWaitMs: st.demuxWaitMs, backpressureMs: st.backpressureMs,
      preprocessMs: st.preprocessMs, waitEncMs: st.waitEncMs, waitDecMs: st.waitDecMs, waitMuxMs: st.waitMuxMs, hiddenSec: hiddenMs / 1000, throughputDrop: drop, skipInfo: st.skipInfo, decoded: st.decoded, samples: st.samples, target: r.result.kind,
    };
    benchLog.push(runRec); renderLog();
    $('r-size').textContent = fmtB(st.outBytes);
    $('r-ratio').textContent = (file.size / st.outBytes).toFixed(2) + '× smaller (' + Math.round(100 - st.outBytes / file.size * 100) + '% saved)';
    $('r-time').textContent = fmtT(wall);
    $('r-x').textContent = (info.duration / wall).toFixed(1) + '× real time';
    $('r-detail').textContent = st.out.w + '×' + st.out.h + ' · ' + (st.outKbps / 1000).toFixed(2) + ' Mbps · ' + st.fps.toFixed(0) + ' fps avg' +
      (drop !== null ? ' · throughput change start→end: ' + (drop > 0 ? '−' : '+') + Math.abs(drop * 100).toFixed(0) + '%' : '') +
      (st.skipInfo && st.skipInfo.enabled ? ' · ' + st.skipInfo.skipped.toLocaleString() + ' frames skipped before decoding' : '') + (hiddenMs > 1000 ? ' · page was in background ' + fmtT(hiddenMs / 1000) : '');
    $('r-video').src = lastOut.url;
    $('r-dl').href = lastOut.url; $('r-dl').download = name;
    const hostDl = await hostDownloads();
    $('r-host').hidden = !hostDl;
    $('r-share').hidden = !!hostDl || !(navigator.canShare && navigator.canShare({ files: [blob] }));
    $('r-dl').hidden = !!hostDl;
    $('result').hidden = false; $('prog').hidden = true;
    $('result').scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    $('p-msg').innerHTML = '<span class="err">' + esc(e.message) + '</span>';
  } finally { setBusy(false); lockOff(); }
});
$('cancel').addEventListener('click', abort);
$('r-share').addEventListener('click', async () => {
  try { await navigator.share({ files: [lastOut.blob], title: lastOut.name }); } catch (e) { if (e.name !== 'AbortError') $('r-share-msg').textContent = 'Share failed: ' + e.message + '. Use Download instead.'; }
});

// When this page runs inside a Claude artifact frame, native downloads and share are blocked; the host offers a save instead.
let hostDlP = null;
function hostDownloads() {
  if (!window.claude || typeof window.claude.use !== 'function') return Promise.resolve(null);
  if (!hostDlP) hostDlP = Promise.race([window.claude.use('downloads').catch(() => null), new Promise((r) => setTimeout(() => r(null), 8000))]);
  return hostDlP;
}
$('r-host').addEventListener('click', async () => {
  const d = await hostDownloads();
  if (!d) return;
  try { await d.save({ filename: lastOut.name, data: lastOut.blob }); $('r-share-msg').textContent = 'Saved.'; }
  catch (e) { $('r-share-msg').textContent = e.code === 'declined' ? 'Not saved.' : 'Could not save: ' + (e.message || e.code); }
});

// ---------- auto-tune (on-device benchmark) ----------
// Phase 1 finds the fastest resize path; phase 2 varies everything else on top of that winner,
// so one slow stage can't hide the effect of the others.
$('tune').addEventListener('click', async () => {
  if (!file || busy) return;
  setBusy(true); await lockOn();
  const secs = +$('t-secs').value || 20;
  const userCfg = readAdv();
  const base = Object.assign({}, PRESETS.fastest, { shortSide: userCfg.shortSide, maxFps: 0, segments: 1 });
  const v = info.video;
  const needScale = v && base.shortSide > 0 && Math.min(v.codedWidth, v.codedHeight) > base.shortSide;
  const res = [];
  $('tune-out').hidden = false;
  let total = 0, done = 0;
  const draw = (msg) => {
    $('tune-table').innerHTML = '<tr><th>Setup</th><th>fps</th><th>Speed</th><th>Full file</th></tr>' + res.map((r) =>
      '<tr' + (r.best ? ' class="best"' : '') + '><td>' + esc(r.label) + (r.note ? '<br><small>' + esc(r.note) + '</small>' : '') + '</td><td>' + (r.fps ? r.fps.toFixed(0) : '–') + '</td><td>' + (r.x ? r.x.toFixed(1) + '×' : '–') + '</td><td>' + (r.proj ? fmtT(r.proj) : '–') + '</td></tr>').join('');
    $('tune-msg').textContent = msg || '';
  };
  const one = async (r) => {
    done++;
    draw('Run ' + done + ' of ~' + total + ': ' + r.label + '…');
    try {
      const out = await call('run', { params: { file, cfg: r.cfg, mode: r.decode ? 'decode' : (r.full ? 'full' : 'bench'), target: 'opfs', limitSec: r.wallSec ? 0 : secs, wallSec: r.wallSec || 0, startSec: r.startSec || 0, jobId: 'b' + Date.now() } });
      const st = out.stats;
      const proj = info.duration / st.speedX; // media seconds / speed
      return { label: r.label, cfg: r.cfg, decode: !!r.decode, info: !!r.info, fps: st.fps, x: st.speedX, proj,
        initMs: st.initMs, demuxWaitMs: st.demuxWaitMs, backpressureMs: st.backpressureMs, preprocessMs: st.preprocessMs,
        waitEncMs: st.waitEncMs, waitDecMs: st.waitDecMs, waitMuxMs: st.waitMuxMs, samples: st.samples, wallSec: st.totalMs / 1000,
        burstFps: avgFps(st.samples.slice(0, 4)), sustainedFps: st.samples.length >= 20 ? avgFps(st.samples.slice(-15)) : null,
        frames: st.encoded || st.decoded, decoded: st.decoded, outKbps: st.outKbps, segments: st.segments, splitInfo: st.splitInfo, skipInfo: st.skipInfo, outFps: st.outFps, note: r.note };
    } catch (e) { return { label: r.label, cfg: r.cfg, decode: !!r.decode, info: !!r.info, err: e.message, note: 'failed: ' + e.message }; }
  };
  const avgFps = (a) => a.length ? a.reduce((x, y) => x + y.fps, 0) / a.length : null;
  const runAll = async (list) => { total += list.length; for (const r of list) { if (!busy) return; res.push(await one(r)); draw(); } };
  const pickable = (r) => r && !r.decode && !r.err && !r.info;
  const bestOf = () => res.filter(pickable).sort((a, b) => b.x - a.x)[0];
  const mk = (o, label, extra) => Object.assign({ label, cfg: Object.assign({}, base, o) }, extra || {});
  try {
    total = 2;
    // Phase 0/1: ceilings and resize paths
    await runAll([{ label: 'Decode only (ceiling)', decode: true, cfg: base }]);
    const p1 = needScale
      ? [mk({ scale: 'encoder' }, 'H.264 · encoder resizes'), mk({ scale: 'canvas' }, 'H.264 · GPU canvas resize'), mk({ shortSide: 0 }, 'H.264 · original resolution', { info: true, note: 'shows encoder cost without resizing; bigger file' })]
      : [mk({}, 'H.264 · no resize needed')];
    await runAll(p1);
    let win = bestOf();
    if (win && win.cfg.scale === 'encoder' && needScale) {
      draw('Checking the encoder really resizes (not crops)…');
      const chk = await call('verify', { file, cfg: win.cfg }).catch((e) => ({ ok: false, err: e.message }));
      win.note = chk.ok ? 'picture verified' : 'picture check failed (' + (chk.meanAbsDiff ?? chk.err) + ')';
      if (!chk.ok) { win.err = 'picture check failed'; win = bestOf(); }
    }
    if (!win) throw new Error('No encoder setup worked on this device.');
    // Phase 2: greedy search, one setting at a time, each built on the current winner.
    let cur = win;
    const tryDim = async (label, variants) => {
      const list = variants.map(([o, l, extra]) => Object.assign({ label: l, cfg: Object.assign({}, cur.cfg, o) }, extra || {}));
      total += list.length;
      const start = res.length;
      await runAll(list);
      const cand = res.slice(start).filter(pickable).concat([cur]).sort((a, b) => b.x - a.x)[0];
      if (cand !== cur && cand.x > cur.x * 1.03) cur = cand; // keep a change only if it is clearly faster
    };
    await tryDim('latency', [[{ latency: cur.cfg.latency === 'quality' ? 'realtime' : 'quality' }, 'H.264 · ' + (cur.cfg.latency === 'quality' ? 'realtime' : 'quality') + ' mode']]);
    const tag = () => (cur.cfg.latency === 'quality' ? 'quality' : 'realtime') + ' mode';
    total += 1;
    res.push(await one({ label: 'Decode only · deep queue (16)', decode: true, cfg: Object.assign({}, base, { dq: 16 }), note: 'decoder ceiling with more in flight' })); draw();
    await tryDim('queues', [[{ eq: 16, dq: 12 }, 'H.264 · deep queues 16/12 · ' + tag()], [{ eq: 4, dq: 3 }, 'H.264 · shallow queues 4/3 · ' + tag()]]);
    total += 1 + (v.fps > 33 ? 1 : 0);
    { const r = await one({ label: 'HEVC · same settings', cfg: Object.assign({}, cur.cfg, { codec: 'hevc' }), info: true }); if (!r.err) r.note = 'smaller file; Fastest stays H.264 for compatibility'; res.push(r); draw(); }
    if (v.fps > 33) {
      total += 1;
      for (const [skip, lab] of [[false, 'H.264 · 30 fps · decode every frame'], [true, 'H.264 · 30 fps · skip unneeded frames']]) {
        const r = await one({ label: lab, cfg: Object.assign({}, cur.cfg, { maxFps: 30, skipNonRef: skip }), info: true });
        if (!r.err) {
          const si = r.skipInfo || {};
          r.note = 'changes frame rate; only used if you pick 30 fps' + (skip ? (si.enabled ? ' · skipped ' + si.skipped + ' frames before decoding' : ' · skipping not safe for this video (' + si.nonRef + '/' + si.sampled + ' non-reference, gap ' + si.maxGapMs + ' ms)') : '');
        }
        res.push(r); draw();
      }
    }
    total += 1;
    // Confirm the winner with a second run.
    {
      const again = await one({ label: cur.label, cfg: cur.cfg });
      if (!again.err) { cur.x = (cur.x + again.x) / 2; cur.fps = (cur.fps + again.fps) / 2; cur.proj = info.duration / cur.x; cur.note = (cur.note ? cur.note + '; ' : '') + 'avg of 2 runs'; }
      else { cur.err = again.err; cur.note = 'failed on rerun: ' + again.err; }
    }
    // Content check: the first seconds of a video can be much easier (or harder) than the rest.
    let wholeEst = null;
    if (pickable(cur) && info.duration > secs * 4) {
      total += 2;
      const mids = [[info.duration * 0.5, 'middle'], [Math.max(0, info.duration - secs - 2), 'end']];
      const sp = [cur.x];
      for (const [at, where] of mids) {
        const r = await one({ label: 'Same settings · ' + where + ' of the video', cfg: cur.cfg, startSec: at, info: true });
        if (!r.err) { r.note = 'checks content from ' + fmtT(at) + ' on'; sp.push(r.x); }
        res.push(r); draw();
      }
      total += 1;
      if (sp.length === 3) {
        wholeEst = (info.duration / 3) * sp.reduce((a, x) => a + 1 / x, 0);
        res.push({ label: 'Whole-file estimate (start + middle + end)', info: true, x: info.duration / wholeEst, proj: wholeEst, cfg: cur.cfg, note: 'cool phone; a long job heats it and runs slower' });
        draw();
      }
    }
    // Sustained phase: the media engine boosts for a few seconds and then settles, so short tests overstate speed.
    let sustained = null;
    if (pickable(cur) && $('t-sustain').checked) {
      const S = +$('t-sustain-s').value || 40;
      const list = [
        { label: 'Sustained ' + S + ' s · decode only', decode: true, cfg: base, wallSec: S, info: true },
        { label: 'Sustained ' + S + ' s · ' + cur.label.replace('H.264 · ', 'H.264 · '), cfg: cur.cfg, wallSec: S, info: true },
      ];
      if (v.fps > 33) list.push({ label: 'Sustained ' + S + ' s · same at 30 fps', cfg: Object.assign({}, cur.cfg, { maxFps: 30 }), wallSec: S, info: true });
      if (Math.min(v.codedWidth, v.codedHeight) > 540 && cur.cfg.shortSide !== 540) list.push({ label: 'Sustained ' + S + ' s · same at 540p', cfg: Object.assign({}, cur.cfg, { shortSide: 540 }), wallSec: S, info: true });
      total += list.length;
      for (const r of list) {
        const out = await one(r);
        if (!out.err && out.sustainedFps) {
          const fpsS = out.sustainedFps, outFps = out.outFps || v.fps;
          out.x = fpsS / outFps; out.fps = fpsS; out.proj = info.duration / out.x;
          const w = out.wallSec * 1000, why = r.decode ? '' : ' · waiting on encoder ' + Math.round(100 * out.waitEncMs / w) + '%, decoder ' + Math.round(100 * out.waitDecMs / w) + '%';
          out.note = 'first seconds ' + Math.round(out.burstFps) + ' fps → settled ' + Math.round(fpsS) + ' fps' + why;
        } else if (!out.err) out.note = 'ended after ' + Math.round(out.wallSec) + ' s (video too short for a sustained test); speed shown is the average';
        res.push(out); draw();
      }
      sustained = res.find((r) => r.label.startsWith('Sustained') && !r.decode && !r.err && r.cfg === cur.cfg);
    }
    res.forEach((r) => { if (r !== cur && pickable(r)) r.cand = false; });
    const bestOf2 = () => (pickable(cur) ? cur : bestOf());
    const best = bestOf2();
    if (best) {
      best.best = true;
      store.best = { cfg: Object.assign({}, best.cfg, { maxFps: 0 }), fps: best.fps, x: best.x, when: Date.now() };
      try { localStorage.setItem('vc-tuned', JSON.stringify(store)); } catch (e) {}
      setPreset('fastest');
    }
    const dec = res.find((r) => r.decode && !r.err && r.cfg.segments !== 2);
    const cap = res.filter((r) => r.cfg.maxFps && !r.err).sort((a, b) => b.x - a.x)[0];
    let verdict = '';
    const sDec = res.find((r) => r.decode && r.sustainedFps), sEnc = sustained;
    if (sDec && sEnc && sEnc.sustainedFps) {
      const share = sEnc.sustainedFps / sDec.sustainedFps;
      verdict = ' Sustained: the decoder settles at ' + Math.round(sDec.sustainedFps) + ' fps and the full pipeline at ' + Math.round(sEnc.sustainedFps) + ' fps (' + Math.round(share * 100) + '% of it). ' +
        (share > 0.85 ? 'Decoding the source is the limit, so output settings (resolution, 30 fps, codec) won’t make long jobs faster.' : 'Encoding is the limit; lower resolution or 30 fps will help.');
    } else if (best && dec) verdict = best.fps > dec.fps * 0.85 ? ' Bottleneck: decoding.' : ' Bottleneck: encoding/resizing (decoding alone runs ' + (dec.fps / best.fps).toFixed(1) + '× faster).';
    if (cap && best && cap.x > best.x * 1.2) verdict += ' Choosing 30 fps under Advanced would make it about ' + (cap.x / best.x).toFixed(1) + '× faster still.';
    if (sustained && wholeEst) { const k = sustained.fps / cur.fps; wholeEst = wholeEst / k; res.push({ label: 'Whole-file estimate, sustained', info: true, x: info.duration / wholeEst, proj: wholeEst, cfg: cur.cfg, note: 'content check × settled speed' }); }
    draw(best ? 'Fastest: ' + best.label + ' (' + best.x.toFixed(1) + '× on the first ' + secs + ' s' + (wholeEst ? ', about ' + fmtT(wholeEst) + ' for the whole file' : '') + '). Saved as the Fastest preset on this device.' + verdict + ' Auto-tune warms the phone up: let it cool for a few minutes before a long job.' : 'No configuration worked.');
    window.__lastTune = res;
    benchLog.push({ kind: 'autotune2', when: new Date().toString(), ua: navigator.userAgent, engineHost: mode, seconds: secs, file: { size: file.size, duration: info.duration, video: info.video, audio: info.audio }, runs: res });
    renderLog();
  } catch (e) { draw('Auto-tune stopped: ' + e.message); }
  finally { setBusy(false); lockOff(); }
});

// ---------- log / caps ----------
function renderLog() { $('log').hidden = !benchLog.length; $('log-n').textContent = benchLog.length; }
$('log-copy').addEventListener('click', async () => {
  const txt = JSON.stringify(benchLog, null, 1);
  try { await navigator.clipboard.writeText(txt); $('log-msg').textContent = 'Copied ' + (txt.length / 1024).toFixed(0) + ' KB of JSON.'; }
  catch (e) { $('log-pre').hidden = false; $('log-pre').textContent = txt; $('log-msg').textContent = 'Clipboard blocked; select the text below.'; }
});
async function runCaps() {
  const badge = $('caps-badge');
  try {
    const c = await call('caps', {});
    c.host = mode; c.ua = navigator.userAgent; c.wakeLock = 'wakeLock' in navigator; c.share = !!navigator.canShare; c.crossOriginIsolated = self.crossOriginIsolated;
    try { c.webgl2 = !!document.createElement('canvas').getContext('webgl2'); } catch (e) { c.webgl2 = false; }
    $('caps-out').textContent = JSON.stringify(c, null, 1);
    const has = c.VideoEncoder === 'function' && c.VideoDecoder === 'function';
    const enc = (k) => c.enc[k + ' 720p prefer-hardware'] ? ['Hardware accepted', 'ok'] : c.enc[k + ' 720p prefer-software'] ? ['Software only', 'mid'] : ['Not available', 'no'];
    const rows = [
      ['WebCodecs', has ? ['Available', 'ok'] : ['Not available', 'no']],
      ['H.264 encoder', has ? enc('avc') : ['Not available', 'no']],
      ['HEVC encoder', has ? enc('hevc') : ['Not available', 'no']],
      ['HEVC decoder', c.dec && c.dec['hvc1.1.6.L120.B0'] ? ['Available', 'ok'] : ['Not available', 'no']],
      ['AV1 encoder', c.enc && c.enc['av01.0.08M.08'] ? ['Available', 'ok'] : ['Not available', 'no']],
      ['Audio', ['Copied as-is', 'ok']],
      ['Output storage', c.SyncAccessHandle === 'function' ? ['On-device file', 'ok'] : ['Memory', 'mid']],
      ['Screen wake lock', c.wakeLock ? ['Available', 'ok'] : ['Not available', 'mid']],
      ['WebGPU adapter', c.gpu ? ['present · not used for encoding', 'mid'] : ['Not available', 'mid']],
      ['CPU threads', [(c.cores || '?') + ' logical', '']],
    ];
    $('caps-rows').innerHTML = rows.map(([k, [v, cls]]) => '<div><dt>' + esc(k) + '</dt><dd class="' + cls + '">' + esc(v) + '</dd></div>').join('');
    badge.textContent = has ? 'Ready' : 'Limited'; badge.classList.toggle('warn', !has);
    $('status-txt').textContent = has ? 'ready' : 'unsupported'; $('status-dot').classList.toggle('off', !has);
  } catch (e) {
    $('caps-rows').innerHTML = '<div><dt>Check failed</dt><dd class="no">' + esc(e.message) + '</dd></div>';
    badge.textContent = 'Error'; badge.classList.add('warn');
    $('status-txt').textContent = 'error'; $('status-dot').classList.add('off');
  }
}
$('caps-run').addEventListener('click', runCaps);

// ---------- boot ----------
if (typeof VideoEncoder === 'undefined' || typeof VideoDecoder === 'undefined') {
  $('nosupport').hidden = false;
}
setPreset('fastest');
startWorker();
runCaps();
window.__vcCall = call; window.__vcFile = () => file;
}
