/* Compression engine. Runs inside a Web Worker (preferred) or on the main thread (fallback).
 * Pipeline: Mediabunny demux (lazy Blob reads) -> WebCodecs VideoDecoder (hardware)
 *   -> [optional resize: OffscreenCanvas 2D drawImage, or let the encoder scale]
 *   -> WebCodecs VideoEncoder (VideoToolbox on Apple) -> Mediabunny MP4 mux
 *   Audio packets are copied straight through (no decode / re-encode).
 * Output goes to OPFS via a sync access handle when possible (keeps RAM flat), else to memory parts.
 */
(function (G) {
  'use strict';
  const MB = G.Mediabunny;
  const now = () => performance.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ---------- probing ----------
  async function probe(file) {
    const input = new MB.Input({ source: new MB.BlobSource(file), formats: MB.ALL_FORMATS });
    const t0 = now();
    const fmt = await input.getFormat();
    const vt = await input.getPrimaryVideoTrack();
    const at = await input.getPrimaryAudioTrack();
    const duration = await input.computeDuration();
    const info = { name: file.name, size: file.size, container: fmt && fmt.name, duration, video: null, audio: null };
    if (vt) {
      const st = await vt.computePacketStats(300);
      const dc = await vt.getDecoderConfig();
      info.video = {
        codec: vt.codec, codecString: dc && dc.codec, codedWidth: vt.codedWidth, codedHeight: vt.codedHeight,
        displayWidth: vt.displayWidth, displayHeight: vt.displayHeight, rotation: vt.rotation,
        fps: st.averagePacketRate, bitrate: st.averageBitrate,
        estFrames: Math.round(st.averagePacketRate * duration),
        decodable: dc ? !!(await safeSupported(VideoDecoder, dc)) : false,
        colorSpace: dc && dc.colorSpace ? dc.colorSpace : null,
      };
    }
    if (at) {
      info.audio = { codec: at.codec, channels: at.numberOfChannels, sampleRate: at.sampleRate };
      try { const s = await at.computePacketStats(200); info.audio.bitrate = s.averageBitrate; } catch (e) {}
      info.audio.copyable = !!at.codec && new MB.Mp4OutputFormat().getSupportedAudioCodecs().includes(at.codec);
    }
    info.probeMs = now() - t0;
    input.dispose && input.dispose();
    return info;
  }

  async function safeSupported(Cls, cfg) {
    try { const r = await Cls.isConfigSupported(cfg); return r.supported ? r.config : null; } catch (e) { return null; }
  }

  // ---------- NAL helpers (to find true IDR split points) ----------
  function nalLengthSize(desc, codec) {
    try {
      if (!desc) return 4;
      const b = desc instanceof ArrayBuffer ? new Uint8Array(desc) : new Uint8Array(desc.buffer, desc.byteOffset, desc.byteLength);
      if (codec === 'avc') return (b[4] & 3) + 1;
      if (codec === 'hevc') return (b[21] & 3) + 1;
    } catch (e) {}
    return 4;
  }
  function isRasl(data, codec, L) {
    if (codec !== 'hevc' || !data) return false;
    let i = 0;
    while (i + L < data.length) {
      let n = 0; for (let j = 0; j < L; j++) n = n * 256 + data[i + j];
      const t = (data[i + L] >> 1) & 63;
      if (t < 32) return t === 8 || t === 9; // first VCL NAL decides
      if (n <= 0) break; i += L + n;
    }
    return false;
  }
  // True if no other picture references this one (safe to not decode at all).
  function isNonRef(data, codec, L) {
    if (!data || (codec !== 'avc' && codec !== 'hevc')) return false;
    let i = 0;
    while (i + L < data.length) {
      let n = 0; for (let j = 0; j < L; j++) n = n * 256 + data[i + j];
      const h = data[i + L];
      if (codec === 'avc') { const t = h & 31; if (t === 1 || t === 5) return t === 1 && ((h >> 5) & 3) === 0; }
      else { const t = (h >> 1) & 63; if (t < 32) return t < 16 && t % 2 === 0; }
      if (n <= 0) break; i += L + n;
    }
    return false;
  }
  function nalKind(data, codec, L) {
    if (!data || !data.length) return 'unknown';
    if (codec !== 'avc' && codec !== 'hevc') return 'idr'; // VP8/VP9/AV1 key frames are self-contained
    let i = 0, sawSlice = false;
    while (i + L < data.length) {
      let n = 0; for (let j = 0; j < L; j++) n = n * 256 + data[i + j];
      const h = data[i + L];
      if (codec === 'avc') { const t = h & 31; if (t === 5) return 'idr'; if (t === 1) sawSlice = true; }
      else { const t = (h >> 1) & 63; if (t === 19 || t === 20) return 'idr'; if (t === 21) return 'cra'; if (t >= 16 && t <= 18) return 'bla'; if (t < 16) sawSlice = true; }
      if (n <= 0) break; i += L + n;
    }
    return sawSlice ? 'non-idr' : 'unknown';
  }

  // ---------- config helpers ----------
  const even = (x) => Math.max(2, Math.round(x / 2) * 2);
  function outSize(w, h, shortSide) {
    const s = Math.min(w, h);
    if (!shortSide || s <= shortSide) return { w: even(w), h: even(h), scaled: false };
    const k = shortSide / s;
    return { w: even(w * k), h: even(h * k), scaled: true };
  }
  function avcCodec(w, h, fps) {
    const mbps = Math.ceil(w / 16) * Math.ceil(h / 16) * fps; // macroblocks per second
    if (mbps <= 108000) return 'avc1.64001f';   // 3.1
    if (mbps <= 245760) return 'avc1.640028';   // 4.0
    if (mbps <= 522240) return 'avc1.64002a';   // 4.2
    if (mbps <= 983040) return 'avc1.640033';   // 5.1
    return 'avc1.640034';                        // 5.2
  }
  function hevcCodec(w, h, fps) {
    const lps = w * h * fps;
    const L = lps <= 33177600 ? 93 : lps <= 66846720 ? 120 : lps <= 133693440 ? 123 : lps <= 267386880 ? 150 : 153;
    return 'hvc1.1.6.L' + L + '.B0';
  }
  const BPP = { fast: 0.07, balanced: 0.09, small: 0.05 };

  async function buildEncoderConfig(cfg, w, h, fps, srcVideoBitrate) {
    const codec = cfg.codec === 'hevc' ? hevcCodec(w, h, fps) : avcCodec(w, h, fps);
    let bitrate = cfg.bitrate;
    if (!bitrate) {
      bitrate = w * h * fps * (BPP[cfg.preset] || BPP.fast) * (cfg.codec === 'hevc' ? 0.72 : 1);
      if (srcVideoBitrate) bitrate = Math.min(bitrate, srcVideoBitrate * (cfg.maxRatio || 0.65));
      bitrate = Math.max(200000, Math.round(bitrate));
    }
    const base = {
      codec, width: w, height: h, bitrate, framerate: fps,
      bitrateMode: 'variable', latencyMode: cfg.latency || 'realtime',
      hardwareAcceleration: 'prefer-hardware',
    };
    if (cfg.codec === 'hevc') base.hevc = { format: 'hevc' }; else base.avc = { format: 'avc' };
    // Try the requested config, then progressively relax options a UA might reject.
    const tries = [base,
      Object.assign({}, base, { hardwareAcceleration: 'no-preference' }),
      Object.assign({}, base, { hardwareAcceleration: 'no-preference', latencyMode: undefined }),
      Object.assign({}, base, { hardwareAcceleration: undefined, latencyMode: undefined, bitrateMode: undefined })];
    for (const t of tries) {
      Object.keys(t).forEach((k) => t[k] === undefined && delete t[k]);
      const ok = await safeSupported(VideoEncoder, t);
      if (ok) return { config: t, relaxed: t !== base };
    }
    throw new Error('This browser cannot encode ' + cfg.codec.toUpperCase() + ' at ' + w + 'x' + h);
  }

  // ---------- output targets ----------
  async function makeTarget(kind, jobId) {
    if (kind === 'discard') {
      let bytes = 0;
      return { kind, target: new MB.StreamTarget(new WritableStream({ write(c) { bytes = Math.max(bytes, c.position + c.data.byteLength); } })),
        bytes: () => bytes, finish: async () => ({ kind, size: bytes }) };
    }
    if (kind === 'opfs' && typeof G.FileSystemSyncAccessHandle !== 'undefined' && navigator.storage && navigator.storage.getDirectory && typeof G.document === 'undefined') {
      try {
        const root = await navigator.storage.getDirectory();
        for await (const name of root.keys()) if (name.startsWith('vc-out-')) { try { await root.removeEntry(name); } catch (e) {} }
        const name = 'vc-out-' + jobId + '.mp4';
        const fh = await root.getFileHandle(name, { create: true });
        const ah = await fh.createSyncAccessHandle();
        ah.truncate(0);
        let bytes = 0;
        const ws = new WritableStream({ write(c) { ah.write(c.data, { at: c.position }); bytes = Math.max(bytes, c.position + c.data.byteLength); } });
        return { kind: 'opfs', target: new MB.StreamTarget(ws, { chunked: true, chunkSize: 4 << 20 }), bytes: () => bytes,
          finish: async () => { ah.flush(); ah.close(); return { kind: 'opfs', name, size: bytes }; } };
      } catch (e) { /* fall through to memory */ }
    }
    // Memory: append-mostly list of parts; rare back-patches are applied in place. No doubling reallocations.
    const parts = []; let end = 0;
    function write(c) {
      const d = c.data, pos = c.position;
      if (pos === end) { parts.push({ pos, d: new Uint8Array(d) }); end += d.byteLength; return; }
      let off = 0; // patch existing bytes
      for (const p of parts) {
        const a = Math.max(pos, p.pos), b = Math.min(pos + d.byteLength, p.pos + p.d.byteLength);
        if (a < b) { p.d.set(d.subarray(a - pos, b - pos), a - p.pos); off += b - a; }
      }
      if (pos + d.byteLength > end) { const tail = d.subarray(end - pos); parts.push({ pos: end, d: new Uint8Array(tail) }); end += tail.byteLength; }
    }
    return { kind: 'memory', target: new MB.StreamTarget(new WritableStream({ write }), { chunked: true, chunkSize: 4 << 20 }),
      bytes: () => end, finish: async () => ({ kind: 'memory', blob: new Blob(parts.map((p) => p.d), { type: 'video/mp4' }), size: end }) };
  }

  // ---------- the job ----------
  /* params: { file, cfg, mode: 'full'|'bench'|'decode', limitSec, target: 'opfs'|'memory'|'discard', jobId }
   * cfg: { codec:'avc'|'hevc', shortSide, scale:'canvas'|'encoder', latency:'realtime'|'quality', preset, bitrate,
   *        eq, dq, optLatency, gopSec, audio:'copy'|'drop' } */
  async function runJob(params, emit, abortRef) {
    const { file, cfg, mode } = params;
    const startSec = Math.max(0, params.startSec || 0);
    const limit = params.limitSec ? startSec + params.limitSec : Infinity;
    const T = { start: now() };
    const input = new MB.Input({ source: new MB.BlobSource(file, { useStreamReader: (params.cfg.segments || 1) <= 1 }), formats: MB.ALL_FORMATS });
    const vt = await input.getPrimaryVideoTrack();
    if (!vt) throw new Error('No video track found');
    const at = cfg.audio === 'drop' || mode === 'decode' ? null : await input.getPrimaryAudioTrack();
    const duration = Math.max(0.1, Math.min(await input.computeDuration(), limit) - startSec);
    const st = await vt.computePacketStats(300);
    const fps = st.averagePacketRate || 30;
    const totalFrames = Math.max(1, Math.round((cfg.maxFps && fps > cfg.maxFps * 1.1 && mode !== 'decode' ? cfg.maxFps : fps) * duration));
    const decCfg = await vt.getDecoderConfig();
    if (!decCfg) throw new Error('Video codec "' + vt.codec + '" is not supported for decoding');
    const nalLen = nalLengthSize(decCfg.description, vt.codec);
    const decConfig = Object.assign({}, decCfg, { hardwareAcceleration: 'prefer-hardware' });
    if (cfg.optLatency) decConfig.optimizeForLatency = true;
    if (!(await safeSupported(VideoDecoder, decConfig))) { delete decConfig.hardwareAcceleration; if (!(await safeSupported(VideoDecoder, decConfig))) throw new Error('This browser cannot decode ' + decCfg.codec); }

    const fpsCap = cfg.maxFps && fps > cfg.maxFps * 1.1 ? cfg.maxFps : 0;
    const outFps = fpsCap || fps;
    const size = outSize(vt.codedWidth, vt.codedHeight, cfg.shortSide);
    const useCanvas = size.scaled && cfg.scale === 'canvas';
    let enc = null, encCfg = null, output = null, tgt = null, vSrc = null, aSrc = null;
    if (mode !== 'decode') {
      const r = await buildEncoderConfig(cfg, size.w, size.h, outFps, st.averageBitrate);
      encCfg = r.config;
      tgt = await makeTarget(mode === 'bench' ? 'discard' : params.target, params.jobId);
      const ofmt = new MB.Mp4OutputFormat({ fastStart: false });
      output = new MB.Output({ format: ofmt, target: tgt.target });
      vSrc = new MB.EncodedVideoPacketSource(cfg.codec === 'hevc' ? 'hevc' : 'avc');
      output.addVideoTrack(vSrc, { rotation: vt.rotation });
      if (at && at.codec && ofmt.getSupportedAudioCodecs().includes(at.codec)) {
        aSrc = new MB.EncodedAudioPacketSource(at.codec);
        output.addAudioTrack(aSrc, at.languageCode && at.languageCode !== 'und' ? { languageCode: at.languageCode } : undefined);
      }
      await output.start();
    }
    T.init = now() - T.start;
    emit({ type: 'start', totalFrames, fps: outFps, fpsCap, duration, out: { w: size.w, h: size.h, scaled: size.scaled, useCanvas }, encCfg, decCfg: { codec: decConfig.codec, hw: decConfig.hardwareAcceleration || 'default' }, target: tgt && tgt.kind, audio: aSrc ? 'copy' : (at ? 'dropped (codec not MP4-compatible)' : 'none'), initMs: T.init });

    // --- shared state + wakeups ---
    let fatal = null;
    let waiters = [];
    const notify = () => { const w = waiters; waiters = []; for (const r of w) r(); };
    const wait = () => new Promise((r) => { waiters.push(r); setTimeout(notify, 4); });
    const fail = (e) => { if (!fatal) fatal = e instanceof Error ? e : new Error(String(e)); notify(); };
    const aborted = () => abortRef && abortRef.aborted;

    let decoded = 0, encoded = 0, muxPending = 0, lastVideoTs = -Infinity, videoDone = false, fed = 0;
    const S = { demuxWait: 0, backpressure: 0, preprocess: 0, firstFrameMs: 0, waitEnc: 0, waitDec: 0, waitMux: 0 };
    const wallMs = params.wallSec ? params.wallSec * 1000 : 0;
    let muxChain = Promise.resolve();
    const gop = Math.max(1, Math.round(outFps * (cfg.gopSec || 4)));
    const DQ = cfg.dq || 6, EQ = cfg.eq || 8, MQ = 48;
    const vSink = new MB.EncodedPacketSink(vt);

    // --- with a frame-rate cap, skip decoding non-reference frames when that alone keeps the cadence smooth ---
    let skipNonRef = false; const skipInfo = { sampled: 0, nonRef: 0, maxGapMs: null, enabled: false };
    if (fpsCap && cfg.skipNonRef !== false && (vt.codec === 'avc' || vt.codec === 'hevc')) {
      const kept = []; let n = 0;
      for await (const p of vSink.packets()) {
        if (++n > 360) break;
        if (isNonRef(p.data, vt.codec, nalLen)) skipInfo.nonRef++; else kept.push(p.timestamp);
      }
      skipInfo.sampled = Math.min(n, 360);
      kept.sort((a, b) => a - b);
      let gap = 0; for (let i = 1; i < kept.length; i++) gap = Math.max(gap, kept[i] - kept[i - 1]);
      skipInfo.maxGapMs = Math.round(gap * 1000);
      skipNonRef = skipInfo.nonRef > 0 && kept.length > 10 && gap <= 1.6 / fpsCap;
      skipInfo.enabled = skipNonRef;
    }
    let skipped = 0;

    // --- split into N segments at key packets (parallel decode->encode sessions) ---
    // Parallel sessions: measured slower on the A15 (one shared hardware decoder) and grew native memory in Chrome; kept for experiments only.
    const nSeg = Math.max(1, Math.min(4, cfg.segments || 1));
    const bounds = [];
    const splitInfo = [];
    {
      let first = await vSink.getFirstPacket();
      if (startSec > 0) {
        // Benchmark window inside the file: start at the key packet at/before startSec (RASL leading frames skipped).
        const k = await vSink.getKeyPacket(startSec, { verifyKeyPackets: true });
        if (k) { first = k; const kd = nalKind(k.data, vt.codec, nalLen); first.__cra = kd === 'cra'; first.__startTs = k.timestamp; }
      }
      bounds.push(first);
      const t0 = first.__startTs || 0;
      const span = duration;
      for (let i = 1; i < nSeg; i++) {
        let k = await vSink.getKeyPacket(t0 + span * i / nSeg, { verifyKeyPackets: true });
        let hops = 0, kind = k ? nalKind(k.data, vt.codec, nalLen) : 'none';
        // IDR splits are clean. HEVC CRA splits are handled too: the previous segment decodes on past the CRA
        // through its RASL pictures (which reference the previous GOP), and the new segment skips them.
        while (k && kind !== 'idr' && kind !== 'cra' && hops < 300) { k = await vSink.getNextKeyPacket(k, { verifyKeyPackets: true }); kind = k ? nalKind(k.data, vt.codec, nalLen) : 'none'; hops++; }
        const inf = { target: t0 + span * i / nSeg, at: k ? k.timestamp : null, kind, hops, rasl: 0 };
        splitInfo.push(inf);
        if (!k || (kind !== 'idr' && kind !== 'cra') || k.timestamp >= t0 + span || k.sequenceNumber <= bounds[bounds.length - 1].sequenceNumber) continue;
        let prevEnd = k;
        if (kind === 'cra') {
          let p = await vSink.getNextPacket(k), guard = 0;
          while (p && isRasl(p.data, vt.codec, nalLen) && guard < 64) { inf.rasl++; p = await vSink.getNextPacket(p); guard++; }
          if (guard >= 64) { inf.kind = 'cra-unbounded'; continue; }
          prevEnd = p; // null = runs to end of file
        }
        k.__prevEnd = prevEnd; k.__cra = kind === 'cra';
        bounds.push(k);
      }
    }
    const segs = bounds.map((b, i) => ({ i, start: b, end: bounds[i + 1] ? bounds[i + 1].__prevEnd : null, skipRasl: !!b.__cra, startTs: i || b.__startTs !== undefined ? b.timestamp : -Infinity, endTs: bounds[i + 1] ? bounds[i + 1].timestamp : Infinity, buf: [], done: false, desc: null }));

    const pushToMux = (pkt, meta) => {
      muxPending++;
      lastVideoTs = Math.max(lastVideoTs, pkt.timestamp);
      muxChain = muxChain.then(() => vSrc.add(pkt, meta)).then(() => { muxPending--; notify(); }, fail);
    };
    const sameBytes = (a, b) => {
      if (!a || !b) return !a && !b;
      const x = a instanceof ArrayBuffer ? new Uint8Array(a) : new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
      const y = b instanceof ArrayBuffer ? new Uint8Array(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
      if (x.length !== y.length) return false;
      for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
      return true;
    };
    let liveSeg = 0; // the segment currently allowed to write straight into the muxer
    const drainBuffered = () => {
      while (liveSeg < segs.length && segs[liveSeg].done) {
        liveSeg++;
        const s = segs[liveSeg];
        if (!s) break;
        if (s.desc !== undefined && s.desc !== null && segs[0].desc && !sameBytes(s.desc, segs[0].desc)) {
          fail(new Error('Parallel segments produced different codec headers; turn parallel segments off on this device'));
          return;
        }
        for (const [p] of s.buf) pushToMux(p, undefined);
        s.buf.length = 0;
      }
    };

    async function runSegment(seg) {
      let canvas = null, ctx = null, submitted = 0, enc = null, nextKeep = -Infinity, segDecoded = 0;
      if (useCanvas) {
        canvas = new OffscreenCanvas(size.w, size.h);
        ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });
        ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = cfg.smoothing || 'low';
      }
      if (mode !== 'decode') {
        enc = new VideoEncoder({
          output: (chunk, meta) => {
            encoded++;
            const pkt = MB.EncodedPacket.fromEncodedChunk(chunk);
            if (meta && meta.decoderConfig && seg.desc === null) {
              seg.desc = meta.decoderConfig.description || undefined;
              if (seg.i > 0 && segs[0].desc && seg.desc && !sameBytes(seg.desc, segs[0].desc)) fail(new Error('Parallel segments produced different codec headers; turn parallel segments off on this device'));
            }
            if (seg.i === liveSeg) pushToMux(pkt, meta && meta.decoderConfig ? meta : undefined);
            else seg.buf.push([pkt]);
            notify();
          },
          error: fail,
        });
        enc.configure(encCfg);
        if ('ondequeue' in enc) enc.addEventListener('dequeue', notify);
      }
      const dec = new VideoDecoder({
        output: (frame) => {
          decoded++; segDecoded++;
          if (decoded === 1) S.firstFrameMs = now() - T.start;
          const ts = frame.timestamp / 1e6;
          if (fpsCap && enc) { if (ts + 1e-4 < nextKeep) { frame.close(); notify(); return; } nextKeep = Math.max(nextKeep + 1 / fpsCap, ts + 0.5 / fpsCap); }
          if (!enc || ts < seg.startTs - 1e-6 || ts >= seg.endTs - 1e-6 || ts > limit) { frame.close(); notify(); return; }
          try {
            const kf = submitted % gop === 0;
            submitted++;
            if (useCanvas) {
              const t = now();
              ctx.drawImage(frame, 0, 0, size.w, size.h);
              const f2 = new VideoFrame(canvas, { timestamp: frame.timestamp, duration: fpsCap ? Math.round(1e6 / fpsCap) : (frame.duration || undefined) });
              frame.close();
              S.preprocess += now() - t;
              enc.encode(f2, { keyFrame: kf });
              f2.close();
            } else if (fpsCap) {
              const f2 = new VideoFrame(frame, { timestamp: frame.timestamp, duration: Math.round(1e6 / fpsCap) });
              frame.close();
              enc.encode(f2, { keyFrame: kf });
              f2.close();
            } else {
              enc.encode(frame, { keyFrame: kf });
              frame.close();
            }
          } catch (e) { try { frame.close(); } catch (_) {} fail(e); }
          notify();
        },
        error: (e) => fail(new Error((e && e.message || 'Decoder error') + ' [segment ' + (seg.i + 1) + '/' + segs.length + ' starting at ' + (seg.i ? seg.start.timestamp.toFixed(2) + 's, ' + nalKind(seg.start.data, vt.codec, nalLen) : 'start') + ', after ' + segDecoded + ' frames]')),
      });
      dec.configure(decConfig);
      if ('ondequeue' in dec) dec.addEventListener('dequeue', notify);

      // One segment: the preloading iterator is fastest. Several: step manually, since a paused
      // preloading iterator kept reading ahead and memory grew without bound in testing.
      const it = segs.length === 1 ? vSink.packets(seg.start, seg.end || undefined) : (() => {
        let nextP = seg.start, started = false;
        return {
          async next() {
            const p = started ? (nextP ? await vSink.getNextPacket(nextP) : null) : nextP;
            started = true; nextP = p;
            if (!p || (seg.end && p.sequenceNumber >= seg.end.sequenceNumber)) return { done: true, value: undefined };
            return { done: false, value: p };
          },
          async return() { return { done: true }; },
        };
      })();
      try {
        while (true) {
          if (aborted()) { fail(new Error('Cancelled')); break; }
          if (fatal) break;
          let t = now();
          const { value: pkt, done } = await it.next();
          S.demuxWait += now() - t;
          if (done || pkt.timestamp > limit + 0.5) break;
          if (skipNonRef && pkt.type !== 'key' && isNonRef(pkt.data, vt.codec, nalLen)) { skipped++; continue; }
          if (seg.skipRasl && pkt.sequenceNumber !== seg.start.sequenceNumber) { if (isRasl(pkt.data, vt.codec, nalLen)) continue; seg.skipRasl = false; }
          t = now();
          // Buffered (non-live) segments also stop when too far ahead, to bound memory.
          while (!fatal && (dec.decodeQueueSize >= DQ || (enc && (enc.encodeQueueSize >= EQ || muxPending >= MQ || seg.buf.length > 4000)))) {
            const w0 = now();
            const why = enc && enc.encodeQueueSize >= EQ ? 'waitEnc' : dec.decodeQueueSize >= DQ ? 'waitDec' : 'waitMux';
            await wait(); report();
            S[why] += now() - w0;
          }
          S.backpressure += now() - t;
          if (wallMs && now() - T.start > wallMs) break;
          if (fatal) break;
          dec.decode(pkt.toEncodedVideoChunk());
          fed++;
          report();
        }
      } finally { if (it.return) { try { await it.return(); } catch (e) {} } }
      if (!fatal) { try { await dec.flush(); } catch (e) { fail(e); } }
      if (!fatal && enc) { try { await enc.flush(); } catch (e) { fail(e); } }
      try { dec.state !== 'closed' && dec.close(); } catch (e) {}
      try { enc && enc.state !== 'closed' && enc.close(); } catch (e) {}
      seg.done = true;
      if (!fatal) drainBuffered();
    }

    // --- progress reporting ---
    const samples = [];
    let lastEmit = 0, lastSampleT = now(), lastSampleF = 0;
    const encodedOrDecoded = () => (mode !== 'decode' ? encoded : decoded);
    function report(force) {
      const t = now();
      if (t - lastSampleT >= 1000) { samples.push({ t: Math.round((t - T.start) / 1000), fps: Math.round((encodedOrDecoded() - lastSampleF) * 1000 / (t - lastSampleT)) }); lastSampleT = t; lastSampleF = encodedOrDecoded(); }
      if (!force && t - lastEmit < 250) return;
      lastEmit = t;
      emit({ type: 'progress', decoded, encoded, totalFrames, elapsed: t - T.start, bytes: tgt ? tgt.bytes() : 0, muxPending, samples: samples.slice(-1) });
    }

    // --- audio passthrough pump (kept within ~1.5 s of muxed video) ---
    let audioPackets = 0;
    const audioTask = (async () => {
      if (!aSrc) return;
      const adc = await at.getDecoderConfig();
      const sink = new MB.EncodedPacketSink(at);
      let first = true;
      const aStart = startSec > 0 ? await sink.getPacket(segs[0].start.timestamp) : null;
      for await (const p of (aStart ? sink.packets(aStart) : sink.packets())) {
        if (fatal || aborted()) break;
        if (p.timestamp > limit) break;
        while (!videoDone && !fatal && p.timestamp > lastVideoTs + 1.5) await sleep(10);
        if (fatal) break;
        await aSrc.add(p, first ? { decoderConfig: adc } : undefined);
        first = false; audioPackets++;
      }
    })().catch(fail);

    await Promise.all(segs.map((s) => runSegment(s).catch(fail)));
    const T_flush = now();
    videoDone = true; notify();
    await muxChain.catch(fail);
    await audioTask;
    if (fatal) { try { output && (await output.cancel()); } catch (e) {} input.dispose && input.dispose(); throw fatal; }
    const flushMs = now() - T_flush;
    let result = { kind: 'none', size: 0 };
    if (output) {
      vSrc.close(); aSrc && aSrc.close();
      const tf = now();
      await output.finalize();
      S.finalizeMs = now() - tf;
      result = await tgt.finish();
    }
    input.dispose && input.dispose();
    const total = now() - T.start;
    report(true);
    const frames = mode !== 'decode' ? encoded : decoded;
    return {
      result, stats: {
        totalMs: total, initMs: T.init, flushMs, framesFed: fed, decoded, encoded, audioPackets,
        mediaSec: frames / (mode !== 'decode' ? outFps : fps), fps: frames / ((total - T.init) / 1000), fpsInclInit: frames / (total / 1000),
        srcFps: fps, outFps, splitInfo, skipInfo: Object.assign(skipInfo, { skipped }),
        speedX: (frames / (mode !== 'decode' ? outFps : fps)) / (total / 1000), demuxWaitMs: S.demuxWait, backpressureMs: S.backpressure,
        preprocessMs: S.preprocess, waitEncMs: S.waitEnc, waitDecMs: S.waitDec, waitMuxMs: S.waitMux, firstFrameMs: S.firstFrameMs, finalizeMs: S.finalizeMs || 0,
        outBytes: result.size, outKbps: result.size ? (result.size * 8 / 1000) / (frames / (mode !== 'decode' ? outFps : fps)) : 0,
        samples, encCfg, out: size, useCanvas, segments: segs.length,
      },
    };
  }

  // Checks that a config really produces a correct picture (e.g. that the encoder scales rather than crops):
  // encode ~1.5 s, decode the first output frame and compare a 64x36 thumbnail with the source's first frame.
  async function verify(file, cfg) {
    const r = await runJob({ file, cfg, mode: 'full', limitSec: 1.5, target: 'memory', jobId: 'verify' }, () => {});
    const thumb = async (blob) => {
      const inp = new MB.Input({ source: new MB.BlobSource(blob), formats: MB.ALL_FORMATS });
      const t = await inp.getPrimaryVideoTrack();
      const fp = await new MB.EncodedPacketSink(t).getFirstPacket();
      const cs = new MB.CanvasSink(t, { width: 64, height: 36, fit: 'fill' });
      const wc = await cs.getCanvas(fp ? fp.timestamp : 0);
      const c = wc.canvas; const d = c.getContext('2d').getImageData(0, 0, 64, 36).data;
      inp.dispose && inp.dispose();
      return d;
    };
    const a = await thumb(file), b = await thumb(r.result.blob);
    let sum = 0; for (let i = 0; i < a.length; i += 4) sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    const mad = sum / (a.length / 4) / 3;
    return { ok: mad < 18, meanAbsDiff: Math.round(mad * 10) / 10 };
  }

  G.VCEngine = { probe, runJob, outSize, verify };

  // ---------- worker glue ----------
  if (typeof G.document === 'undefined' && typeof G.postMessage === 'function') {
    let abortRef = null;
    G.onmessage = async (ev) => {
      const m = ev.data;
      if (m.type === 'abort') { if (abortRef) abortRef.aborted = true; return; }
      try {
        if (m.type === 'probe') { G.postMessage({ id: m.id, type: 'done', value: await probe(m.file) }); return; }
        if (m.type === 'run') {
          abortRef = { aborted: false };
          const r = await runJob(m.params, (e) => G.postMessage(Object.assign({ id: m.id }, e)), abortRef);
          G.postMessage({ id: m.id, type: 'done', value: r });
          return;
        }
        if (m.type === 'verify') { G.postMessage({ id: m.id, type: 'done', value: await verify(m.file, m.cfg) }); return; }
        if (m.type === 'caps') { G.postMessage({ id: m.id, type: 'done', value: await caps() }); return; }
      } catch (e) {
        G.postMessage({ id: m.id, type: 'error', message: (e && e.message) || String(e) });
      }
    };
  }

  // ---------- capability report (what this browser actually exposes) ----------
  async function caps() {
    const c = { worker: typeof G.document === 'undefined', VideoEncoder: typeof G.VideoEncoder, VideoDecoder: typeof G.VideoDecoder,
      AudioEncoder: typeof G.AudioEncoder, AudioDecoder: typeof G.AudioDecoder, OffscreenCanvas: typeof G.OffscreenCanvas,
      SyncAccessHandle: typeof G.FileSystemSyncAccessHandle, gpu: !!(navigator.gpu), cores: navigator.hardwareConcurrency, enc: {}, dec: {} };
    if (typeof VideoEncoder === 'undefined') return c;
    const sizes = [[1280, 720], [1920, 1080], [3840, 2160]];
    for (const [w, h] of sizes) for (const codec of ['avc', 'hevc']) for (const hw of ['prefer-hardware', 'prefer-software']) {
      const cs = codec === 'hevc' ? hevcCodec(w, h, 30) : avcCodec(w, h, 30);
      const cfg = { codec: cs, width: w, height: h, bitrate: 2e6, framerate: 30, hardwareAcceleration: hw };
      if (codec === 'hevc') cfg.hevc = { format: 'hevc' }; else cfg.avc = { format: 'avc' };
      c.enc[codec + ' ' + h + 'p ' + hw] = !!(await safeSupported(VideoEncoder, cfg));
    }
    for (const codec of ['av01.0.08M.08', 'vp09.00.40.08']) c.enc[codec] = !!(await safeSupported(VideoEncoder, { codec, width: 1280, height: 720, bitrate: 2e6, framerate: 30 }));
    for (const codec of ['avc1.640028', 'hvc1.1.6.L120.B0', 'hvc1.2.4.L153.B0', 'vp09.00.40.08', 'av01.0.08M.08'])
      c.dec[codec] = !!(await safeSupported(VideoDecoder, { codec, codedWidth: 1920, codedHeight: 1080 }));
    return c;
  }
  G.VCEngine.caps = caps;
})(self);
