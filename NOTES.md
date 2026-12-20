# Fast video compressor for iPhone 14 Safari

A static, fully client-side video compressor built around Safari's WebCodecs hardware path. It is a single `index.html` (about 800 KB) with its one dependency, Mediabunny 1.66.8 (MPL-2.0), bundled inside. It needs no backend and no install.

**Status:** the pipeline is tested end to end in headless Chrome on Linux, with software codecs and no GPU. **It has not been run on an iPhone 14.** There are no iPhone numbers below. The page has an on-device benchmark (Auto-tune) that produces them: see *How to get the iPhone 14 numbers*.

---

## 1. Launch on iPhone

Safari only allows WebCodecs, OPFS and Wake Lock on a secure (https) page, so the file must be served over https.

- **Easiest:** upload `dist/index.html` to any static host (GitHub Pages, Netlify Drop, Cloudflare Pages). Open the URL in Safari on the iPhone.
- **Local test from a Mac:** run `npx serve dist` and open it through an https tunnel (for example `cloudflared tunnel --url http://localhost:3000`). Plain `http://<LAN-IP>` is not a secure context, so it will not work.
- You need iOS 16.4 or later. iOS 17.4 or later is needed for HEVC output, and iOS 26 for the full WebCodecs set.

## 2. Architecture (what is actually used)

```
File (<input>) ──BlobSource (lazy, ranged reads; file never fully loaded)
  └─ Mediabunny demux (MP4 / MOV / MKV / WebM) ── EncodedPacketSink (decode order)
       └─ VideoDecoder  (hardware via VideoToolbox, in WebKit's GPU process)
            └─ [resize]  A: OffscreenCanvas 2D drawImage → new VideoFrame(canvas)
            │            B: hand the frame straight to the encoder and let it scale
            └─ VideoEncoder (H.264 High or HEVC Main, VideoToolbox)
                 └─ Mediabunny MP4 mux ── StreamTarget → OPFS sync access handle (disk)
  Audio: compressed AAC/Opus/etc. packets copied straight to the MP4 (no decode, no encode)
```

- **Everything runs in a dedicated Web Worker**, so the UI stays responsive. If a worker cannot start, the page falls back to the main thread.
- **Bounded queues everywhere:** decode queue (default 6), encode queue (default 8) and mux queue (48) are capped. The demux loop waits on `dequeue` events, with a 4 ms polling fallback. Every `VideoFrame` is closed in the same callback that receives it. A canvas frame lives for exactly one `encode()` call.
- **Output goes to OPFS** (`createSyncAccessHandle`), so the compressed file sits on disk instead of in RAM. It then comes back as a disk-backed `File` for preview, share or download. If OPFS is unavailable, it falls back to a list of memory chunks (no doubling reallocation).
- **Audio passthrough** avoids AudioDecoder/AudioEncoder entirely. Those only exist from iOS 26, and copying is effectively free. The audio pump is kept within 1.5 s of the muxed video so interleaving stays tight.
- **Rotation is copied as metadata**, not baked into pixels, so there is no rotation cost. Aspect ratio and frame timestamps are preserved, and so is the frame rate, including VFR, because the source timestamps are reused.
- **Keyframe every 4 s** (forced), so the output can be seeked.
- **Parallel sessions (removed from the UI after iPhone testing; see 5b):** the video is split at source keyframes and each part gets its own decoder and encoder. Part 1 muxes live; later parts buffer their compressed packets until it is their turn. Each WebCodecs call crosses an IPC hop into WebKit's GPU process, so one session may leave the media engine idle between frames. Parallel sessions hide that latency if it exists. A guard rejects the run if the encoders produce different codec headers.

### Architectures considered

| | Verdict | Why |
|---|---|---|
| A. WebCodecs only | **Used** | Hardware decode and encode are exposed to the page from iOS 16.4. This is the only path that can beat real time by a wide margin. |
| B. WebCodecs + WebGL | Not used | Resizing is the only preprocessing needed. The 2D canvas `drawImage` is already GPU-backed. WebGL adds a texture upload plus the same readback into a `VideoFrame`. |
| C. WebCodecs + WebGPU | Not used | WebGPU arrived on iOS only in iOS 26. There is no compute work worth doing (no denoise or filter), and import plus readback would add copies. Worth revisiting only for quality filters. |
| D. FFmpeg.wasm | Rejected | x264 in WASM on the CPU runs far below the hardware encoder. Multithreading also needs COOP/COEP headers, which many static hosts can't set. It would land around real time at best, which is the current baseline. |
| E. Hybrid | Used, in the sense above | Mediabunny (JS) handles container work, WebCodecs handles codecs, and the canvas or encoder resizes. Auto-tune picks the combination on the device. |
| MediaRecorder | Rejected | It records in real time from playback, so it can never be much faster than 1×. The 18-minute baseline is almost certainly this kind of pipeline. |

## 3. Hardware / API compatibility (iPhone 14, A15)

| Capability | Exposed to Safari pages? |
|---|---|
| VideoDecoder / VideoEncoder | Yes, from iOS 16.4 |
| HEVC in WebCodecs | Yes, from iOS 17.4 |
| AudioDecoder / AudioEncoder | Only from iOS 26 (not needed: audio is copied) |
| AV1 encode | No. The A15 has no AV1 hardware (AV1 hardware decode starts with A17 Pro/M3). |
| WebGPU | iOS 26+ |
| OffscreenCanvas 2D in workers | iOS 16.4+ |
| OPFS sync access handle (workers) | Yes, from iOS 15.2 |
| Screen Wake Lock | iOS 16.4+ |
| Web Share with files | Yes |
| SharedArrayBuffer / WASM threads | Only with COOP/COEP headers. Not needed: this design has no CPU-heavy JS. |
| `hardwareAcceleration` hint | Accepted, but Safari does not report which path it actually used. Press **"What this browser supports"** on the device for the real answer. |

Native-only features are **not** available to the page: VTCompressionSession properties, ProRes, multi-pass encoding, the thermal-state API and memory-pressure notifications.

## 4. How to get the iPhone 14 numbers (benchmark protocol)

1. Open the page on the iPhone. Pick the 228 MB / 18-minute reference video.
2. Press **Auto-tune on this device** (20 s per setup). It runs:
   - decode only (the decode ceiling)
   - H.264 realtime with canvas resize, and with encoder resize
   - H.264 quality mode
   - HEVC realtime
   - shallow (3/3) and deep (16/12) queues
   - decoder optimizeForLatency
   - 2 and 3 parallel sessions
   It then reruns the top two configs to average out warm-up and thermal effects. If the winner uses encoder resizing, it checks the picture against the source (64×36 thumbnail difference) before accepting it. The winner is saved as the *Fastest* preset on that device.
3. Press **Compress** with Fastest on the full file. The page shows speed vs real time, fps, time left and an fps-over-time graph, where a drop shows thermal throttling.
4. Press **Copy measurements as JSON**. Each run records: device user agent, config, effective encoder config, wall time, speed × (18 min ÷ time), fps, output size/bitrate, init/flush/finalize ms, time blocked on demux vs backpressure vs canvas work, fps per second, throughput change from start to end, and time the page spent in the background.
5. Repeat Compress 2–3 times with the phone cooled down between runs, and report the median.

Comparing "Decode only" fps with the winning encode fps tells you which stage is the bottleneck. The page states this after auto-tune.

## 5. Measured results (headless Chrome on a 2-core Linux VM, software codecs, no GPU)

**These numbers validate correctness. They do not predict iPhone speed.**

| Test | Result |
|---|---|
| 228 MB, 18:00, 720p30 H.264 + AAC (synthetic) → 540p H.264, encoder resize | **1 m 26 s (12.6×)**, 377 fps, 32,400/32,400 frames, audio intact, fps change from start to end −4%, output 159 MB (source was already only 1.6 Mbps) |
| 30 s 1080p → 720p, canvas resize | 2.6–3.0×, 78–89 fps. SSIM 0.970 vs bicubic-scaled source (after color-range normalization). |
| 30 s 1080p → 720p, encoder resize | 6.3–6.9×, 191–210 fps. SSIM 0.988. Picture check passed. |
| 2 / 3 parallel sessions | Output correct (900/900 frames, no duplicates or gaps). Slower on this 2-core software machine; that is expected and says nothing about the A15. |
| Rotated MOV (display matrix 90°) | Rotation preserved, picture matches the source (mean abs diff 1.2/255) |
| HEVC source / HEVC output | Untestable here: Linux Chrome has no HEVC. Error handling verified. |

## 5b. Measured on the iPhone 14 (Claude app WebView, first auto-tune, 20 s per setup; the user agent says iOS 18_7, but Safari froze that string from 26.2 and the later Safari run reports Safari 27.2)

Source: 228 MB, 17:48, HEVC 1170×2532 portrait screen recording at 59.6 fps, about 1.0 Mbps video. Output at 540p short side.

| Setup | fps | Speed | Projected full file |
|---|---|---|---|
| Decode only (ceiling) | 519 | 8.6× | 2 m 03 s |
| **H.264, encoder resizes, realtime** (picture verified) | **233** | **3.9×** | **4 m 33 s** |
| H.264, GPU canvas resize | 71 | 1.2× | 15 m |
| HEVC / quality mode / queue variants (all on canvas) | 71–74 | 1.2× | ~14.5 m |
| 2 / 3 parallel sessions | failed: "Decoder failure" | | |

Findings:
- **Canvas resizing is unusable on iOS:** `drawImage` plus `new VideoFrame(canvas)` costs about 13 ms per frame (15.4 s of a 16.5 s run). The default is now encoder resizing.
- With encoder resizing, the run spends 5.0 s of 5.0 s waiting on the encoder, so the **encoder (or its built-in scaler) is the bottleneck** at about 233 fps. Decoding runs 2.2× faster.
- The first suite stacked every variant on canvas resizing, so those rows only measured the canvas. The suite now runs in two phases: pick the resize path first, then vary everything else on top of it.
- Parallel sessions failed in every case. The suite now splits only at true IDR frames (CRA/open-GOP splits have leading pictures that need the previous segment), adds "Decode only · 2 sessions" to isolate the decoder, and records which segment failed and its NAL type.
- The source is 60 fps. With decoding at 519 fps and encoding at 233 fps, an explicit **30 fps cap** (Advanced → Frame rate) should give about 2× more speed. It is off by default, because the frame rate is preserved unless you change it.

### Second iPhone auto-tune (two-phase suite)

| Setup | fps | Speed | Projected full file |
|---|---|---|---|
| Decode only (ceiling) | 518 | 8.5× | 2 m 05 s |
| **H.264, encoder resizes, quality mode** | **472** | **7.8×** | **2 m 16 s** |
| HEVC, encoder resizes, realtime | 250 | 4.2× | 4 m 16 s |
| H.264, encoder resizes, realtime (any queue depth) | 231–233 | 3.9× | 4 m 36 s |
| H.264, original resolution, realtime | 110 | 1.8× | 9 m 41 s |
| H.264, realtime, capped to 30 fps | 234 (out) | 7.7× | 2 m 18 s |
| H.264, canvas resize | 72 | 1.2× | 14 m 43 s |

- **Safari's realtime mode is throttled:** it delivers about 233 encoded frames per second, whether the source is 60 or 30 fps. **Quality mode removes that cap**, doubles throughput and is now the default. Its output bitrate (about 300 kbps) also lands closer to the target than realtime's (about 188 kbps).
- With quality mode the pipeline runs at **91% of the decode ceiling**, so **HEVC decoding is now the bottleneck**.
- Parallel sessions never split: this screen recording uses only open-GOP CRA keyframes, and the IDR-only rule found none. The engine now splits at CRA frames too. The earlier segment decodes through the CRA's RASL pictures, and the next segment skips them. This was verified on an open-GOP x265 file: every frame is covered exactly once and segment 2 decodes with `-xerror`. A second hardware decoder, if Safari runs two in parallel, is the remaining lever above about 8.5×.
- Auto-tune is now a greedy search. It picks the resize path, then latency mode, then parallel sessions, then queue depth, each built on the current winner. HEVC and the 30 fps cap are reported but never chosen automatically.

### Third iPhone auto-tune: parallel sessions settled

| Setup | fps | Speed | Projected full file |
|---|---|---|---|
| Decode only, 1 session (any queue depth) | 518–519 | 8.6× | 2 m 04 s |
| Decode only, 2 sessions (CRA split, 3 RASL skipped) | 365 | 6.1× | 2 m 55 s |
| **H.264, encoder resize, quality mode** | **472–476** | **7.9×** | **2 m 15 s** |
| H.264, 2 / 3 parallel sessions | 315 / 330 | 5.1× / 5.4× | ~3 m 20 s |
| HEVC, same settings | 388 | 6.5× | 2 m 46 s |
| H.264, 30 fps cap (every frame decoded) | 255 out | 8.4× | 2 m 07 s |

- CRA-split segments now decode correctly on iOS: no "Decoder failure". But **two decoder sessions share one hardware decoder** and lose about 30% to contention. Parallel sessions are a dead end on the A15. They stay available as an option, but auto-tune won't pick them.
- At full frame rate the pipeline reaches 92% of the decoder ceiling, so **about 8.6× is the hard limit for a 60 fps HEVC source of this size**.
- The only way past it is to decode fewer frames. With an explicit 30 fps cap, the engine now **skips non-reference frames before decoding** (HEVC types TRAIL_N/TSA_N/…; H.264 nal_ref_idc = 0). It does this only after sampling the first 360 packets and confirming the remaining frames stay evenly spaced (largest gap ≤ 1.6 output frame intervals). On a desktop test with alternating non-reference frames, speed went from 6.8× to 11.1×. Whether the iPhone recording has that pattern is shown by the "30 fps · skip unneeded frames" auto-tune row.

### First full compression on the iPhone (measured, end to end)

**4 min 45 s for the 228 MB / 17:48 file = 3.8× real time** (baseline 18 min). Output 42.3 MB (5.4× smaller, 81% saved), 540×1168 H.264 at 0.32 Mbps, quality mode, encoder resize. Average 225 fps, **throughput fell 38% from start to end**.

The 20-second auto-tune predicted 7.9× (2 m 15 s). The measured run was half that because:
1. **Heat.** The phone had just run four auto-tunes back to back, and the run slowed 38% from its own start. Even its start was below the cool-phone test speed (474 fps), so the device was likely already throttled.
2. **Content.** Auto-tune only measured the first 20 s of the recording. It now also measures the middle and the end, and shows a whole-file estimate.

On this file, non-reference frame skipping finds only 11 of 360 frames that can be skipped, so it gains about 3%. The 30 fps cap gains about 7%, because decoding is the limit.

**Parallel sessions were removed from the UI and auto-tune.** On the A15 they were 30% slower (one shared hardware decoder). In desktop Chrome, two sessions also grew native memory to about 3 GB on long files (JS heap stayed at about 84 MB). The engine code remains for experiments only.

### Second full compression: the speed settles, it doesn't fade

720×1558 H.264, quality mode, encoder resize. **4 min 44 s = 3.76× real time**, 45.5 MB (5.0× smaller). The phone had cooled before this run.

Speed per second: 303–315 fps for the first 5 s, falling to about 232 fps by second 12, then **flat at 210–232 fps for the remaining 4.5 minutes**. There is no slow thermal fade. The media engine boosts for a few seconds and then holds a steady rate.

- Every earlier auto-tune row measured a 20 s slice of video, which takes only 2.5–4 s of real time. **All of them measured the boost.** That explains why they predicted 2 m 15 s.
- 232 fps is also exactly where realtime mode was capped in short tests, at both 540p and 720p. That points to a fixed sustained rate in the media engine, not to resolution or encoder settings.
- The start/middle/end estimate before this run (3 m 53 s) was closer, but it still used boosted numbers.

Auto-tune now ends with **sustained tests** (30/40/60 s of real time each): decode only, the winner, the winner at 30 fps, and the winner at 540p. Each reports the boost fps against the settled fps, and what share of the time the pipeline waited on the encoder or the decoder. Those settled numbers say which stage holds the sustained limit:
- **Settled decode-only fps ≈ 230:** the decoder is the limit. Only decoding fewer frames can help, and for this recording that isn't possible.
- **Clearly higher:** the encoder is the limit. 30 fps or 540p output will help in proportion.

### Sustained auto-tune on the iPhone: the limit is the HEVC decoder

60 s real-time tests on the cooled phone:

| Test | First seconds | Settled (last 15 s) | Waiting on |
|---|---|---|---|
| Decode only | 519 fps | **244 fps (4.1×)** | – |
| H.264 720p, quality, encoder resize | 307 fps | **223 fps (3.75×)** | decoder 81%, encoder 12% |
| Same at 540p | 318 fps | 222 fps | decoder 85% |
| Same at 30 fps output | 251 out-fps | 115 out-fps (= ~230 decoded/s) | decoder 93% |

- The A15's HEVC decoder boosts to about 519 fps for 5–7 s, then settles at about **244 fps** for this 1170×2532 / 60 fps source. That is the sustained ceiling: **about 4.1× real time, about 4 m 22 s for this file**.
- The full pipeline holds **91% of that ceiling** (223 fps). Resolution, frame-rate cap, codec and queue depth no longer change sustained speed, because the pipeline waits on the decoder 81–93% of the time.
- The sustained estimate (4 m 47 s) matched the measured full run (4 m 44 s) within 1%, so auto-tune now predicts real jobs correctly.

**Result for the reference workload: 18 min → 4 min 44 s measured (3.76×), within 9% of the hardware decode ceiling exposed to Safari.**

Remaining options and their realistic upside:
- A CPU (WASM, SIMD, threads) HEVC decoder for part of the file, running alongside the hardware decoder. On the A15's two performance cores, a 1170×2532 HEVC software decoder would likely add tens of fps at best, while adding heat that could slow the hardware decoder. Estimated gain: 0–15%, not verified.
- Sources with many non-reference frames, combined with a 30 fps cap: frame skipping helps (11.1× vs 6.8× in the desktop test). This recording has only 3% of those frames.
- Nothing on the encode side helps this file any more.

### Safari vs the Claude app: identical

The same auto-tune in Safari 27.2: decode only settled at **243 fps** (Claude app: 244). The full pipeline settled at **226 fps** (223), waiting on the decoder 75% of the time. The in-app browser was not the limit. The phone is already on the current iOS, so an iOS update isn't a way forward either.

The decode-only curve holds about 519 fps for ~5 s, slides over ~20 s to about 243 fps, then stays flat for minutes. That looks like a power-budget cap on the media engine (or the WebKit decoder's real-time setting), not rising temperature, which would keep falling. Neither is reachable from a web page. The remaining lever is a WebKit bug asking for `kVTDecompressionPropertyKey_RealTime = false` when `optimizeForLatency` is not set, mirroring the encoder fix in WebKit bug 258553.

## 6. Compression and quality

- Auto bitrate = width × height × fps × bits-per-pixel (Fastest 0.07, Balanced 0.09, Smallest 0.05; HEVC ×0.72). It is then capped at 65% / 75% / 45% of the source video bitrate, so the output is always smaller.
- **The reference file is already low bitrate:** 228 MB over 18 min is about 1.7 Mbps total. Downscaling gives a moderate size reduction (about 1.4–2.5×). For a much smaller file, use *Smallest* (540p HEVC, 45% cap) or type a bitrate.
- The canvas path converts through RGB and tags the output as full-range sRGB. Colors play back correctly. It costs a little SSIM compared with encoder resizing.

## 7. Memory and thermal design

- The input is never fully loaded: demux reads are ranged and lazy. Frames are never accumulated: at most decode queue + encode queue + decoder reorder depth are alive.
- The output is on disk (OPFS). The main-thread heap stayed under 4 MB during the 18-minute run.
- Parallel-session buffers hold compressed packets only, and each session pauses when its buffer exceeds 4000 packets.
- Thermal: Safari exposes nothing. The page watches fps over time and reports the change from start to end. "Do not over-parallelize" is handled by measuring: parallel sessions are used only if auto-tune shows they win.

## 8. Known limitations

- **No iPhone measurements yet.** Every iPhone performance claim is unverified until Auto-tune and Compress are run on the device.
- **Keep Safari in front with the screen on.** iOS suspends background pages. Wake Lock keeps the screen on but does not stop suspension if the user switches apps. The JSON records hidden time.
- **HDR input** (the iPhone camera's default HLG/Dolby Vision HEVC) is converted to SDR. The canvas path tone-maps through Safari's color management. Encoder-resize and no-resize paths may keep HDR tags on 8-bit output. Untested on device.
- Encoder-side scaling behavior in Safari is not specified. That is why it is checked against the source picture before auto-tune accepts it.
- Audio codecs that MP4 can't hold are dropped, with a warning.
- When hosted inside a Claude artifact, native download and share are blocked by the frame. The page uses the host's "Save video" instead. A self-hosted copy uses the iOS share sheet.

## 9. Remaining optimization opportunities

1. **Annex-B output + avc3 sample entries:** would let parallel sessions work even when encoders produce different SPS/PPS.
2. **Measure whether `VideoFrame` from canvas costs a GPU readback on iOS.** If it does and encoder resizing is rejected, try `copyTo` into an NV12 buffer reused across frames.
3. **Two-session pipeline per hardware block:** if decode-only fps is far above encode fps, try two encoders fed from one decoder (round-robin by GOP).
4. **Adaptive queue depth during the run:** shrink queues when fps falls, which may reduce heat.

## Files

- `dist/index.html`: the whole app (deploy this file)
- `src/engine.js`: pipeline (worker)
- `src/app.js`: UI, auto-tune, measurement log
- `src/index.template.html`: markup and styles
- `build.mjs`: inlines Mediabunny and the sources into `dist/index.html`
- `test/*.py`: Playwright tests used here

Mediabunny is MPL-2.0 (https://github.com/Vanilagy/mediabunny) and is bundled unmodified; its license header is kept in `dist/index.html`.
