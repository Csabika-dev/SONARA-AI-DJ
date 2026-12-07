# SONARA Remix Studio

Remix Studio makes new versions of **your own music files**: an instrumental, an acapella, a rebalanced mix (each part
louder or quieter), an extended intro (drums only for the first 8 to 64 bars, on the track's own beat grid, then the
whole track) or a **vocal remix** (the track's vocals over a new beat in a club style, arranged in phrases and mixed
to a club master, §6). A finished remix is a normal track of your library: it streams, has its beat grid, and the DJ can play it
in any set.

Everything runs on your computer. Nothing is uploaded. YouTube tracks can't be remixed.

This page covers phase 1 (stems engine and stem edits) and phase 3 (single-track vocal remix, §6). The full plan for
later phases is in
[REMIX-STUDIO-PLAN.md](REMIX-STUDIO-PLAN.md).

## 1. Using it

1. Open the **Remix** tab on the desktop page.
2. Press **Set up remix engine** once. The page shows the download size before you start: about 3.9 GB with an NVIDIA
   graphics card (PyTorch with CUDA), about 1 GB on the processor only. Setup can be cancelled; **Continue setup** picks
   up where it stopped (finished steps are not repeated).
3. Pick a track, an edit and a quality (Fast = `htdemucs`, High = `htdemucs_ft`, about 4× slower), then **Create remix**.
4. Follow the progress in the list. **Listen** plays the remix on the page's own audio element (never on the DJ decks,
   and not while a set plays). **Add to set** queues it as the next track of the running set.

5. **Remix type** has four modes: **Stem edit**, **Vocal remix** (§6), **Mashup** and **Automatic** (§7).
6. The engine box shows where the engine runs (the graphics card's name, or the processor) and the speed measured by the
   setup self-test. Nothing else is shown there: no estimated or made-up utilisation figures.
7. **Your remixes** lists every remix with its kind, its sources, its length and its file size, and the total disk use.
   While you listen to one, **Original / Remix** switches the page's audio element between the remix and its source
   at the same position (a mashup's original is its vocal track). Vocal remixes show their arrangement as a strip of
   coloured blocks (intro and outro dark, build violet, vocal part purple, drop light lilac, breakdown muted).
   Delete asks first and is off while a set plays.

Timing: with a recent NVIDIA card a 4-minute track separates in well under a minute. On the processor only it takes
about 5 minutes, so while a set plays new remixes wait (the row says so) unless you press **Run now**.

Stems (the separated parts) are cached, so a second edit of the same track skips the separation. The cache keeps at
most 10 GB by default (least recently used stems go first); change it with `remix.stemCacheGB` (§4).

### Licence notice (shown on the page)

- Demucs (the separation code, by Meta / Alexandre Défossez) is MIT-licensed.
- The pretrained model weights have no licence stated by their author and were trained partly on research-only data.
  SONARA therefore **never bundles** them: the worker downloads them on first use from the original source
  (`dl.fbaipublicfiles.com`, with the SHA-256 check that `torch.hub` does; the author's own Hugging Face repository is
  the fallback). Use them, and the remixes, for personal use only.
- Remixes stay on this computer. Sharing them needs the rights holder's permission.

## 2. How it works

```
web/ui/remixView.js ──HTTP (host token, loopback)──► server/api.js /api/remix/*
                                                         │
                                server/remix/index.js (createRemix: wires the parts below)
               ┌──────────────────┬───────────────┬──────┴─────────┬────────────────────┐
         runtime.js           jobs.js          stems.js          assets.js         src/remix/recipes.js
   (uv, Python, torch,    (persisted FIFO,  (stem cache,      (rx- ids, virtual    (pure: presets, recipe
    worker process)        one at a time)    LRU cap)          library entries)     key, render plan)
         │
   worker.py (JSON lines over stdin/stdout: ping, selftest, separate, render, pcm, quit)

jobs.js analyse stage ──► worker.py pcm (22.05 kHz mono float32) ──► analyse.js ──► worker_thread: src/analysis
```

- **Runtime** (`server/remix/runtime.js`). A private Python 3.12 managed by [uv](https://github.com/astral-sh/uv)
  (0.13.13, downloaded from its GitHub release and checked against the pinned SHA-256). `nvidia-smi` picks the PyTorch
  build: CUDA 12.8 (`cu128`, also Blackwell / RTX 50 series, compute capability 12.0) for compute capability 7.0 and
  newer, CUDA 12.6 for 5.x–6.x, CPU otherwise; macOS uses the default wheels (MPS). Packages: `demucs>=4.1,<5`,
  `soundfile`, `pedalboard`, `numpy`. The last step is a self-test (10 s of synthetic music) that reports the device
  and the speed (× real time).
  The runtime lives in `%LOCALAPPDATA%\Sonara\remix` on Windows and `data/remix-runtime` elsewhere (override:
  `remix.runtimeDir`). Setup steps: `check`, `gpu`, `download-uv` (only when uv is not found), `python`, `venv`,
  `torch`, `packages`, `model`, `selftest`, and without a working NVIDIA card `openvino`, `accel` (below); each is
  skipped when its probe already passes.
- **Device order** (the same for every AI job): 1. a working NVIDIA card (CUDA), 2. the laptop's own graphics (Intel
  Arc / Iris through OpenVINO, device `igpu`), 3. the NPU (Intel AI Boost through OpenVINO, `npu`) only when it was
  measured faster than the processor, 4. the processor (`cpu`). When the self-test finds no working CUDA (no NVIDIA
  card, switched off, or no kernels for it) on Windows / Linux x64, the setup installs OpenVINO
  (`openvino`, `openvino-genai`, `openvino-tokenizers` 2026.5.x) into the same venv and runs the self-test again on
  the Intel graphics and on the NPU. Each result is compared with the processor's stems: the worst stem's difference
  against the mix must stay above 30 dB (`minMixDb`), or the device is not used. The winner (`chooseSeparationDevice`:
  the graphics whenever they pass, so the processor stays free for the decks; else the NPU, only when faster than the
  processor; else the processor) is stored in `runtime.json` (`device`,
  `cpuSpeed`, `accel: { igpu, npu }` with speed, quality, compile time, the NPU driver build, or the reason it failed).
  OpenVINO failing to install leaves the processor, with the reason recorded. Each device's self-test has a 5-minute
  limit (`ACCEL_TIMEOUT_MS`, model compile included): a hang is recorded as `timed out` and the setup goes on. Measured on a Core Ultra 9 285H (10 s
  signal, htdemucs): processor 2.6× real time (14 threads), Arc 140T 14.9× (FP16, 59 dB), NPU 3.4× (driver
  32.0.100.3159, 45 dB): the Arc graphics are chosen.
- **NVIDIA ARM machines.** RTX Spark laptops (N1/N1X, Windows on ARM64) and DGX Spark (Linux aarch64) need the ARM64
  Node.js: an x64 Node.js on Windows on ARM runs emulated (`server/hardware.js` reads `Win32_Processor.Architecture`,
  12 = ARM64, and reports `osArch` / `emulated`), would install x64 Python without the graphics, and the setup stops
  with `manual: { reason: 'native-node' }` instead. PyTorch: Windows on ARM with an NVIDIA card gets
  `torch==2.14.0+cu134` from NVIDIA's index (`https://pypi.nvidia.com/nvtorch_oot/`, passed as `--extra-index-url`
  so PyPI keeps serving the dependencies); when that install fails the processor build is installed and recorded as
  `torchFallback: 'cpu'` (kept on the next press; the page suggests the latest RTX Spark driver). Linux ARM64 with
  NVIDIA gets `cu130`; without NVIDIA both get the CPU build. `sphn` (a demucs dependency used only by
  `demucs/api.py`) has no ARM64 build, so on ARM64 demucs is installed with `--no-deps` plus its other dependencies;
  `pedalboard` has no Windows-on-ARM build, so studio effects are reduced there (`effects: 'reduced'` on the
  render result and the runtime state): the filters and the stereo width run as zero-phase numpy EQ, the compressor,
  the reverb / delay returns and the high-pass sweep are left out, and a tempo change fails with the error code
  `effects`. uv for Linux ARM64 is pinned like the others. On Linux the hardware profile finds NVIDIA cards in
  `/proc/driver/nvidia/gpus/*/information`, so DGX Spark reaches the `high` tier. Not yet run on real hardware.
- **NPU classes** (`server/hardware.js`): by PCI ID, never by name (Intel 37xx/40xx/50xx/60xx, AMD XDNA1 `1022:1502`,
  XDNA2 `1022:17F0`, Qualcomm Hexagon). XDNA1 is reported as unsupported; an Intel driver older than 32.0.100.4841, an
  AMD XDNA2 driver older than 32.0.203.280 and Windows older than 11 23H2 (build 22631) get hints. SONARA never
  installs drivers. On Linux the PCI ID comes from `/sys/class/accel/accel*/device/{vendor,device}` (no program is
  started).
- **Benchmark** (`npm run benchmark:ai`, `scripts/benchmark-ai.js`): times the separation self-test on NVIDIA CUDA,
  the integrated graphics, the NPU and the processor (speed, quality against the processor's stems, compile time) and
  the planner model on the same devices plus Ollama, and prints a table (`--json` for the raw numbers, `--only
  separation|llm`, `--devices cuda,igpu,npu,cpu`, `--seconds`). It loads the accelerators for minutes, so SONARA
  never runs it: run it yourself when no set is playing. It downloads nothing and skips what is not set up.
- **OpenVINO separation** (`worker.py`). PyTorch keeps the STFT, the normalisation, the mask and the inverse STFT on
  the processor; the HTDemucs core (both encoders/decoders and the cross-transformer) is one OpenVINO model with a
  static 7.8 s segment, converted once from the loaded weights and saved as IR (FP16 weights) under
  `<models dir>/openvino-demucs` (`%LOCALAPPDATA%\Sonara\models` on Windows), keyed by model, bag index, segment,
  split version, OpenVINO version and device; compiled blobs are cached there too. The integrated GPU is the OpenVINO
  `GPU.n` whose type is integrated (OpenVINO also lists an NVIDIA card as a GPU; it is never used this way).
- **Worker** (`server/remix/worker.py`). Long-lived (stopped after 60 s idle), started with `-u -X utf8`. No network
  port. Library output goes to stderr; stdout carries the protocol only. Before a separation on the GPU it checks that
  at least 1.5 GB of graphics memory is free. It separates on the device the setup tested and fails with `cuda`,
  `igpu` or `npu` instead of silently falling back to the processor. It refuses sources over 20 minutes (`too-long`) from the file
  header and again after decoding. Stems are written as 24-bit FLAC; the remix as 16-bit FLAC, matched in
  integrated loudness (ITU-R BS.1770: K-weighted, gated) to the sum of the stems (which equals the source) and limited
  at −1 dBFS. Output files are written to `.part`, flushed, then renamed.
- **Jobs** (`server/remix/jobs.js`). Stages `separate` (68 %), `render` (22 %), `analyse` (6 %), `register` (4 %).
  One job at a time, at most 20 waiting; persisted in `data/remix/jobs.json`. The saved queue is loaded before the
  server answers requests; jobs start after the first library scan. After a crash or restart, unfinished jobs are
  queued again (a finished render is not repeated). Cancel works at every stage: an analysis or asset stored while
  the cancel arrived is removed again. While a set runs, the worker runs at below-normal process
  priority; on the processor only, jobs wait for the set to end (`waiting: 'set-running'`) unless run now. Before a
  separation the server checks free memory (2 GB + 3.2 MB per second of audio) and refuses tracks over 20 minutes. A
  source file that changed since the request fails the job (`source-changed`).
- **Analysis** (`server/remix/analyse.js`, analysis v2). In the `analyse` stage the worker decodes the vocal stem
  with `pcm` (mono float32 little-endian at 22 050 Hz, written to `data/remix/pcm/<job>-vocals.f32` and deleted right
  after reading). `createAnalyser()` runs `detectVocalRegions` in a Node `worker_thread` (one per analysis, 120 s
  timeout, terminated on cancel), so the server never blocks. The regions are stored on the **source** track's analysis
  (`vocalRegions`) and inherited by the remix (empty for an edit without vocals, shifted for the extended intro), and
  listed on the asset (`vocalRegions`). A source nobody analysed yet is decoded too and analysed with `analyzeTrack`
  (with its vocal stem) in the same way; the remix then inherits that analysis (`asset.analysis: 'analysed'`). Regions
  measured on the same cached stems are reused. Analysis problems never fail the job: the remix is still made and its
  analysis stays `pending` (the browser analyses it later).
- **Stem cache** (`server/remix/stems.js`, `data/stems/<trackId>/<model>-<fingerprint>/`). The fingerprint is the
  source file's size and modification time. Stems in use by a job are never pruned.
- **Assets** (`server/remix/assets.js`, `data/remix/assets/`). A remix id is `rx-` + 16 hex of SHA-256 over the recipe
  (source fingerprints, preset, settings, model, recipe version), so the same recipe is made only once (the job says
  `existing: true`). Each ready remix is registered as a *virtual* library entry: `/api/library`, `/api/track/:id`,
  `/api/analysis/:id` and `/api/artwork/:id` (the source's cover) serve it like a scanned file. The analysis is
  inherited from the source (the extended intro shifts the beat grid and the sections by whole bars). A remix whose
  source changed is listed as `stale` (checked after every library scan). With Automatic remixes set to `auto`, the DJ may
  play a ready remix or mashup instead of its original (never a queued track, never twice, cooldown and cap apply);
  `off` and `suggest` never swap tracks, so there remixes play only when added to the set on purpose.

### Track.remix

Remixes appear in `/api/library` with `provider: 'local'` and:

```js
remix: { kind: 'stem-edit', preset: 'instrumental'|'acapella'|'rebalance'|'extended-intro', sources: [trackId], status: 'ready'|'stale' }
remix: { kind: 'vocal-remix', preset: null, style: 'house'|…, sources: [trackId], status: 'ready'|'stale' }
```

## 3. HTTP routes

All `/api/remix/*` routes need the host token and a loopback client (`401`/`403` otherwise) and answer `404` when
`remix.enabled` is `false`. Ready remixes are read through the normal track routes with any token.

| Route | Answer |
|---|---|
| `GET /api/remix/runtime` | `{ runtime: { installed, device: 'cuda'\|'mps'\|'igpu'\|'npu'\|'cpu', gpu, variant, speed, cpuSpeed, accel, torch, installedAt, download: { bytes, gpu }, model, worker, platform, setup } }` (no paths) |
| `POST /api/remix/runtime/setup` | `202 { setup }`; `409` while a job runs |
| `POST /api/remix/runtime/cancel` | `{ ok, setup }` |
| `POST /api/remix` `{ trackId, preset, quality?, gains?, introBars? }` | `202 { job }`. `400` for YouTube ids, remix ids, bad input, tracks over 20 min; `404` unknown track; `409` engine not set up, beat grid missing (extended intro), queue full |
| `POST /api/remix` `{ trackId, kind: 'vocal-remix', style, quality?, intensity?, vocalLevel?, beatIntensity?, effects?, energy?, length?, drums?, seed?, mix? }` | `202 { job }` (§6). `400` unknown `kind`/style or bad input; `409` with `code` `needs-analysis`, `drift`, `meter-uncertain`, `style-tempo` or `no-vocals` (known vocal regions) and a plain `error` |
| `GET /api/remix/jobs` | `{ jobs }` newest first |
| `GET /api/remix/jobs/:id` | `{ job }` (`job-` + 12 hex) |
| `POST /api/remix/jobs/:id/cancel` | `{ job }`; `409` when already finished |
| `POST /api/remix/jobs/:id/run-now` | `{ job }`; `409` when not waiting |
| `GET /api/remix/assets` | `{ assets, usage: { assetBytes, stems: { bytes, capBytes, entries } } }` |
| `DELETE /api/remix/assets/:id` | `{ ok: true }`; `409` while a job makes it or while a set runs (the set may be playing or have queued it) |
| `GET`/`POST /api/remix/settings` `{ stemCacheGB }` | `{ settings: { enabled, stemCacheGB } }`; saved in `data/config.json` under `remix` |

Job: `{ id, state: 'queued'|'running'|'done'|'error'|'cancelled', stage, percent, waiting?, title, spec, assetId,
existing?, error?: { code, message }, createdAt, startedAt?, finishedAt? }`. Error codes: `low-vram`, `low-memory`,
`decode`, `cuda`, `igpu`, `npu`, `openvino`, `worker-crashed`, `spawn`, `not-installed`, `source-missing`, `source-changed`, `needs-analysis`,
`too-long`, `model`, and for vocal remixes `drift`, `meter-uncertain`, `style-tempo`, `no-vocals`, `stretch` (the
installed worker cannot time-stretch: set the engine up again); anything else (`internal`) is shown as a generic message (the details stay in the server log).

## 4. Configuration (`data/config.json`, key `remix`)

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | `false` hides the tab and turns the routes off |
| `stemCacheGB` | `10` | stem cache cap, 1 to 1000 GB (also settable with `POST /api/remix/settings`) |
| `runtimeDir` | see §2 | where the Python runtime is installed |

## 5. Development

- `src/remix/recipes.js` is pure (presets, gains, recipe key, render plan, the remix's analysis): Node tests in
  `test/remix-recipes.test.js`.
- Analysis v2 (`src/analysis/vocals.js`, `sections.js`, meter/drift in `tempo.js`, `version.js`): synthetic-signal
  tests in `test/analysis-vocals.test.js` (tone-burst "vocals", F1 ≥ 0.85; measured 0.997), `analysis-meter.test.js`
  (3/4 and 4/4 click tracks, drift), `analysis-sections.test.js` (energy profiles) and `analysis-cache-v2.test.js`
  (schema versioning, merge). `test/server-remix-analyse.test.js` covers the worker_thread analyser (same result as
  in-process, timeout, cancel). The fake worker's `pcm` (`test/remix-fakes.js`) writes real PCM: tone-burst vocals at
  `FAKE_VOCAL_REGIONS` for a vocal stem, a 120 BPM beat otherwise.
- Worker protocol `pcm`: `{ input, output, sampleRate = 22050 (8000–48000), maxSeconds? }` → `{ sampleRate, samples,
  duration }`; the output is raw mono float32 little-endian, written to `.part`, fsynced, renamed.
- The server tests (`test/server-remix-*.test.js`) run without Python: `test/remix-fakes.js` provides a fake runtime
  and worker, and `test/server-remix-runtime.test.js` a fake computer (nvidia-smi, uv, tar, python).
- `test/web-remix.test.js` covers the page helpers and the view on a fake DOM.
- Manual smoke check of a real worker, after setup on your machine: start the worker with the runtime's Python
  (`<runtimeDir>/venv/Scripts/python.exe -u -X utf8 server/remix/worker.py` on Windows, `.../venv/bin/python`
  elsewhere), wait for the `ready` line, then send `{"id":1,"cmd":"selftest","args":{}}` and check the result's
  `device` and `speed`.

## 6. Vocal remix (phase 3)

The **Vocal remix** mode of the Remix tab keeps the track's vocals and builds a new song around them: a generated beat
in a club style, the track's own bass and instruments where they help, a beat-only DJ intro and outro, and a mix chain
that ends at a club loudness. Pick a style, set the sliders, press **Create remix**. **Advanced** has the drum mode and
an on/off switch per mix block. The track needs its beat grid (analyse it first) and vocals.

### Settings (`POST /api/remix` with `kind: 'vocal-remix'`)

| Field | Default | Meaning |
|---|---|---|
| `style` | `house` | `house` 118–130 BPM, `deep-house` 114–126, `tech-house` 122–130, `techno` 125–145, `melodic-techno` 118–128, `progressive-house` 120–130, `drum-and-bass` 160–180, `hip-hop` 70–105, `rnb` 60–105 |
| `quality` | `fast` | separation model, as for stem edits |
| `intensity` | `0.6` | 0–1: how busy the generated beat is (lanes, ghost notes, fills) |
| `beatIntensity` | `0.7` | 0–1: level of the generated beat against the stems |
| `vocalLevel` | `0` | −12 to +6 dB, 0.5 dB steps |
| `effects` | `0.5` | 0–1: reverb and delay sends, width |
| `energy` | `0.6` | 0–1: more drops, builds before later drops, fewer quiet sections |
| `length` | `standard` | `short` (16-bar intro/outro, body at most 64 bars), `standard` (32/32, at most 192), `extended` (32/32, the whole body plus an instrumental drop) |
| `drums` | `auto` | `keep`, `blend`, `enhance` (percussion on top of the original drums), `replace`; `auto` enhances a strong electronic beat (danceability and BPM confidence ≥ 0.6, 110–140 BPM, 4/4) and replaces otherwise (blends at low intensity) |
| `seed` | `1` | pattern variation (the page keeps it at 1) |
| `mix` | all on | `{ <block>: { on: false } }` bypasses a block: `gainStaging`, `vocalEq`, `musicEq`, `busComp`, `sidechain`, `reverb`, `delay`, `width`, `loudness`, `limiter` |

Values are normalised (`src/remix/vocalRemix.js` `normalizeVocalRemix`) before the remix id is computed, so the same
settings make the same remix once.

### Tempo, meter and refusals

A style fits when the track's tempo, its double or its half is inside the style's range after at most ±8 % time
stretch (half/double-time feel otherwise is kept as the "feel"; the page shows only fitting styles and the resulting
tempo). The remix tempo is exact: the stems are time-stretched (pedalboard `time_stretch`, pitch unchanged), the new
beat runs on the remix grid. One Rubber Band pass over a whole stem drifts (about 100 ms after two minutes at ±5 %),
so the worker stretches about 2 s of whole source bars at a time, with context around each piece, puts every piece at
its exact position (source time t → t / stretch), lines it up in phase with the previous one (±4 ms) and crossfades
20 ms at the seam: the groove stays within a few ms of the grid over the whole track. Refused before the job starts (`409`): no beat grid (`needs-analysis`), a drifting
tempo (`drift`), 3/4 with meter confidence below 0.5 (`meter-uncertain`: a new beat would not stay in time; the
same code, with its own message, when `replace` drums are asked for on a track whose meter is not sure enough), a style that does not fit (`style-tempo`),
known vocal regions that are empty (`no-vocals`). When the regions are measured during the job and are empty, the job
fails with `no-vocals`. The stored analysis is bounded by the real source before planning (its duration by the
length the separation decoded, or the library's, and by 20 minutes; vocal regions past that end are dropped or
clipped), and a plan longer than 45 minutes is refused (`too-long`; the worker refuses one too, before it allocates). With an uncertain 4/4 (BPM and meter confidence low) the original drums are never replaced
(`replace` becomes `blend`).

### The arrangement (`src/remix/arrange.js`)

The source grid comes from the analysis: bars from the first downbeat, phrases of 4, 8 or 16 bars from
`structure.phraseBeats`, with the phrase phase fitted to the section labels and vocal starts. The body runs from the
first to the last vocal phrase. A pickup or tail within one bar of a phrase boundary is kept whole and belongs to the
neighbouring phrase; the body is only trimmed at a phrase boundary that no vocal region crosses, so a vocal is never
cut. Every section starts and ends on a phrase boundary of the remix. Roles: `intro` (beat only), the first hook is a
`drop` with a `build` before it (the intro's last phrase when the vocals open with the hook), `main` for the other
vocal phrases, one `breakdown` (vocals carry, no kick, bass low) followed by a drop, `outro` (beat only). Builds get
a snare roll, a riser, a falling bass level and a high-pass sweep on the music bus; drops start with a crash. Fills
every 8 and 16 bars.

### The render graph (`server/remix/worker.py`)

The plan (`buildVocalRemixPlan`) lists stems, clips (source time → remix time), the drum kit (synth recipes from
`src/remix/kit.js`: sine/triangle/noise/metal oscillators, pitch and amplitude envelopes, filters), every drum hit,
gain and filter automation, the mix chain (`src/remix/mix.js`) and the master target. The worker:

1. loads the stems (FLAC, or WAV), time-stretches them when needed and places the clips (5 ms fades);
2. gain staging: each stem to −18 dB RMS (active parts) plus a per-stem trim;
3. synthesises the beat from the hits (deterministic: seeded patterns and noise);
4. applies the automation, then the buses: vocals (high-pass, presence EQ, air shelf, compressor; reverb and delay
   sends), bass (sidechained to the kick), music = drums + other (EQ, width, kick sidechain, a dip keyed by the
   vocals), beat (a light vocal-keyed duck); reverb and delay returns;
5. master: glue compressor, loudness to the target (the source's analysed integrated loudness clamped to −19…−9 LUFS,
   −12 when unknown; up to 6 passes). The target and the measure are in SONARA's analysis units: BS.1770 of the mono
   downmix, as `src/analysis/loudness.js` measures `loudness.lufs` (about 3 LU below the stereo figure of normal
   stereo; −12 ≈ −9 LUFS stereo), so the remix analyses at the source's loudness; true-peak limiter at −1 dBTP (4× oversampled measure), 16-bit FLAC.

A bypassed block is skipped. The result reports `peakDb`, `truePeakDb`, `loudnessDb` (mono downmix, the analysis's
unit), `stereoLoudnessDb` (stereo BS.1770), `gainDb`, `stemGainsDb`.

### Job

Stages `separate` (56 %), `arrange` (8 %: vocal regions measured on the vocal stem when the source has none, then the
plan), `render` (24 %), `analyse` (8 %: the rendered file is decoded and analysed in the worker_thread), `register`
(4 %). The asset's analysis uses the plan's exact grid (BPM, `beatOffset` 0, meter, sections from the arrangement,
vocal regions mapped to remix time, the source's key) and keeps the measured BPM and loudness in
`asset.render.verify`. A failing measure does not fail the job. The asset stores the settings and the arrangement;
the stems and vocal regions of the source are reused by later remixes and stem edits of the same track. The job's
`summary` lists BPM, source BPM, feel, drum mode, bars, duration and sections.

### Manual check with the real engine

`npm run remix:check` (`scripts/remix-sidecar-check.mjs`; options `-- --style techno`, `-- --bpm 114`, `-- --keep`)
needs the engine set up on this computer and never runs in `npm test`. It writes synthetic stems of a 124 BPM song
(or `--bpm`) with a vocal pickup to a temporary folder, builds a short vocal-remix plan, renders it with the real
worker, decodes it and runs `analyzeTrack`, and checks: tempo within ±0.1 BPM of the plan, integrated loudness as
`analyzeTrack` measures it (mono) within ±1 LU of the plan's target, true peak at or below −1 dBTP, and the groove: a
click on every source beat, rendered through the plan's stretch, lands within ±10 ms of the remix grid over the whole
track. A tempo outside the style's range exercises the stretch (`--bpm 114` → house at 118, `--bpm 134` → 130).
Exit code 0 when all pass. Example results (house, CUDA): 124 BPM, −11.7 LUFS for −11, −1.1 dBTP, rendered in about
20 s for 124 s of audio; `--bpm 114`: 118 BPM, groove median 4.2 ms / max 6.2 ms, rendered in about 75 s (the
grid-locked stretch of four stems).

### Tests

`test/remix-beats.test.js` (styles, tempo fit, patterns, fills, determinism), `remix-arrange.test.js` (phrase
boundaries, no cut vocals, roles, trimming, drum modes, stretch), `remix-vocal.test.js` (settings, plan, kit, mix chain,
snapshots in `test/fixtures/remix/`; `UPDATE_REMIX_SNAPSHOTS=1 npm test` rewrites them), `server-remix-vocal.test.js`
(the job with a fake worker, reuse, refusals, cancel, failure, the HTTP route) and `web-remix.test.js` (the mode, the
style picker, EN/HU).

## 7. Studio: Mashup and Automatic modes (phases 4–6, UI)

### Mashup mode (`web/ui/remixView.js`)
- Two pickers, **Vocals from** and **Music from**, list only your own analysed local tracks (search by words). Leaving
  one at *Any track* lets SONARA choose that side.
- **Suggest pairs** calls `GET /api/remix/mashup/candidates?vocal=&inst=&limit=8` (at most one side fixed) and lists
  ranked pairs: a compatibility meter (the `scorePair` score as %), the key shift (±semitones) and the tempo change of
  the vocal (rate as % and the target BPM), and the reasons by code in plain words (EN and HU, `msg.mashup.<code>`).
  **Choose** puts a pair into the pickers; **Create this mashup** starts it at once.
- A manual pair (both pickers set) is scored live with `GET /api/remix/mashup/score`. A refused pair shows the refusal
  in plain words and **Create mashup** stays off. Vocal level (−12…+6 dB) and effects (0–100 %) are sent with
  `POST /api/remix { kind: 'mashup', vocalTrackId, instTrackId, quality, vocalLevel?, effects? }`.
- A server refusal (409) whose text is the scorer's reason text is shown translated.
- The page says it honestly: even a well-scored pair can sound wrong, so listen before it goes into a set.

### Automatic mode
- **Off / Suggest / Automatic** (`remix.auto`, `GET/POST /api/remix/settings`, default *Suggest*), each with an
  explanation under the selector. Automatic remixes are made only from your own files and never delay the next track:
  if one is not ready in time, the original plays.
- *Suggest* only lists what the advisor would remix next (DJ state `remix.suggestions`); nothing is made or played.
  *Automatic* renders remixes (never mashups) of upcoming tracks, one at a time and only on a GPU engine (a CPU engine
  holds jobs until the set stops), and may play a ready remix or mashup instead of its original. A job the user
  cancels is not submitted again in the same set.
- **Prepared for the set** lists DJ state `remix.pending` (with progress), `remix.prepared` (assets the DJ made this
  set; `remix.ready` is every ready asset in the library) and the suggestions; the rows are patched in place on every
  state update.
- Guest phones cannot send `remix.create` or `remix.setAuto` (the hub tags each command with the sender's role); the
  host page and MCP agents can.

### Web services the view uses
`mashupCandidates({ vocal, inst, limit })`, `mashupScore(vocal, inst)`, `createMashup(body)` (= `POST /api/remix`),
`getSettings()`, `saveSettings(patch)`. Each is optional: without it the matching control is disabled or says the
feature is unavailable.

### Listening evaluation
The repeatable protocol and `npm run remix:eval` are described in [remix-eval.md](remix-eval.md).

### Tests
`test/web-remix.test.js`: the mashup, automatic-mode, asset-manager, arrangement and engine-device helpers; the view
in every mode in English and Hungarian on the fake DOM; suggestions with meter, key, tempo and reasons; a refused
manual pair; the automatic selector and the DJ-state list patched in place; the A/B preview (off while a set plays);
EN/HU key parity for the Remix Studio strings.
