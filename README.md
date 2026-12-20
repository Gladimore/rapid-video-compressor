# Rapid: fast video compression in iPhone Safari

A static, fully client-side video compressor. It uses the phone's own hardware video decoder and encoder through WebCodecs. Nothing is uploaded and there's no backend.

**Result on an iPhone 14 (A15):** a 228 MB, 18-minute 60 fps HEVC screen recording went from **18 min to 4 min 44 s (3.8× real time)**, measured end to end, at 720p H.264 with a 5× smaller output file. That's within about 8% of the hardware decode limit Safari exposes for that video.

## Use it

1. Host `dist/index.html` on any **https** static host (GitHub Pages, Netlify, Cloudflare Pages). WebCodecs only works on secure pages.
2. Open it in Safari on the iPhone (iOS 16.4+; HEVC output needs 17.4+).
3. Choose a video, keep the **Fastest** preset and tap **Compress**. Keep the tab in front with the screen on.
4. Tap **Save or share** and pick **Save Video** to put it in Photos.

Optional: **Auto-tune** benchmarks setups on your device and saves the fastest one. Advanced settings cover codec, resolution, frame rate, bitrate, audio, and long "sustained" auto-tune tests.

**GitHub Pages:** in the repo go to Settings → Pages, deploy from the `main` branch root, and open `https://<you>.github.io/<repo>/dist/`.

## How it got fast (the process)

Every step was measured on the iPhone, not guessed from desktop results.

1. **Hardware path only.** Pipeline: Mediabunny demux → WebCodecs `VideoDecoder` → `VideoEncoder` → MP4 mux, in a Web Worker, with bounded queues and output written to on-device storage (OPFS). FFmpeg.wasm and MediaRecorder were ruled out because they run in software or only at playback speed.
2. **Audio copied, not re-encoded.** It costs almost nothing.
3. **Let the encoder resize.** Redrawing each frame through a canvas cost about 13 ms per frame on iOS (72 fps total). Encoder-side scaling ran at 233 fps. The picture is checked against the source before this path is used.
4. **Use quality latency mode, not realtime.** Safari's realtime encoder mode caps throughput at about 233 fps. Quality mode doubled it to 472 fps on short tests.
5. **Measure sustained speed, not bursts.** The media engine boosts for about 5 s and then settles. Short tests predicted 2 m 15 s; real runs took 4 m 44 s. Auto-tune can now run 40–60 s tests, and its estimates landed within 1% of real runs.
6. **Find the real wall.** Sustained decode-only speed was about 244 fps, and the full pipeline holds about 91% of that. Output resolution, frame rate, codec and queue depth no longer change long-job speed. Safari and the in-app browser measured the same.

**Tried and rejected, with measurements:** parallel decode sessions (30% slower: one shared hardware decoder), WebGL/WebGPU preprocessing (no compute worth doing, extra copies), skipping non-reference frames (helps some videos, only 3% of frames in this one), and a WASM software HEVC decoder (estimated 0–15% at best, not built).

Likely remaining limit: WebKit appears to run the hardware decoder with Apple's real-time setting on, and a page can't change it. See `NOTES.md` for every measured run and the full analysis.

## Files

- `dist/index.html`: the whole app in one file (deploy this)
- `src/engine.js`: pipeline (runs in a worker)
- `src/app.js`: UI, auto-tune, measurement log
- `src/index.template.html`: markup and styles
- `build.mjs`: rebuilds `dist/index.html` (`npm i mediabunny`, then fix the path at the top and run `node build.mjs`)
- `test/*.py`: Playwright tests
- `NOTES.md`: detailed engineering report with all iPhone measurements

Mediabunny (MPL-2.0) is bundled unmodified in `dist/index.html`.
