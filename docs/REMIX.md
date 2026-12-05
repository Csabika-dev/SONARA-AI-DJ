# SONARA Remix Studio

Remix Studio makes new versions of **your own music files**: an instrumental, an acapella, a rebalanced mix (each part
louder or quieter) or an extended intro (drums only for the first 8 to 64 bars, on the track's own beat grid, then the
whole track). A finished remix is a normal track of your library: it streams, has its beat grid, and the DJ can play it
in any set.

Everything runs on your computer. Nothing is uploaded. YouTube tracks can't be remixed.

This page is the phase 1 guide (stems engine and stem edits). The full plan for later phases is in
[REMIX-STUDIO-PLAN.md](REMIX-STUDIO-PLAN.md).

## 1. Using it

1. Open the **Remix** tab on the desktop page.
2. Press **Set up remix engine** once. The page shows the download size before you start: about 3.9 GB with an NVIDIA
   graphics card (PyTorch with CUDA), about 1 GB on the processor only. Setup can be cancelled; **Continue setup** picks
   up where it stopped (finished steps are not repeated).
3. Pick a track, an edit and a quality (Fast = `htdemucs`, High = `htdemucs_ft`, about 4× slower), then **Create remix**.
4. Follow the progress in the list. **Listen** plays the remix on the page's own audio element (never on the DJ decks,
   and not while a set plays). **Add to set** queues it as the next track of the running set.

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
  `soundfile`, `pedalboard`, `numpy`. The last step is a self-test that reports the device and the speed (× real time).
  The runtime lives in `%LOCALAPPDATA%\Sonara\remix` on Windows and `data/remix-runtime` elsewhere (override:
  `remix.runtimeDir`). Setup steps: `check`, `gpu`, `download-uv` (only when uv is not found), `python`, `venv`,
  `torch`, `packages`, `model`, `selftest`; each is skipped when its probe already passes.
- **Worker** (`server/remix/worker.py`). Long-lived (stopped after 60 s idle), started with `-u -X utf8`. No network
  port. Library output goes to stderr; stdout carries the protocol only. Before a separation on the GPU it checks that
  at least 1.5 GB of graphics memory is free. It separates on the device the setup tested and fails with `cuda`
  instead of silently falling back to the processor. It refuses sources over 20 minutes (`too-long`) from the file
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
  source changed is listed as `stale` (checked after every library scan). The auto-DJ never picks a remix on its own:
  remixes play only when added to the set on purpose.

### Track.remix

Remixes appear in `/api/library` with `provider: 'local'` and:

```js
remix: { kind: 'stem-edit', preset: 'instrumental'|'acapella'|'rebalance'|'extended-intro', sources: [trackId], status: 'ready'|'stale' }
```

## 3. HTTP routes

All `/api/remix/*` routes need the host token and a loopback client (`401`/`403` otherwise) and answer `404` when
`remix.enabled` is `false`. Ready remixes are read through the normal track routes with any token.

| Route | Answer |
|---|---|
| `GET /api/remix/runtime` | `{ runtime: { installed, device, gpu, variant, speed, torch, installedAt, download: { bytes, gpu }, model, worker, platform, setup } }` (no paths) |
| `POST /api/remix/runtime/setup` | `202 { setup }`; `409` while a job runs |
| `POST /api/remix/runtime/cancel` | `{ ok, setup }` |
| `POST /api/remix` `{ trackId, preset, quality?, gains?, introBars? }` | `202 { job }`. `400` for YouTube ids, remix ids, bad input, tracks over 20 min; `404` unknown track; `409` engine not set up, beat grid missing (extended intro), queue full |
| `GET /api/remix/jobs` | `{ jobs }` newest first |
| `GET /api/remix/jobs/:id` | `{ job }` (`job-` + 12 hex) |
| `POST /api/remix/jobs/:id/cancel` | `{ job }`; `409` when already finished |
| `POST /api/remix/jobs/:id/run-now` | `{ job }`; `409` when not waiting |
| `GET /api/remix/assets` | `{ assets, usage: { assetBytes, stems: { bytes, capBytes, entries } } }` |
| `DELETE /api/remix/assets/:id` | `{ ok: true }`; `409` while a job makes it or while a set runs (the set may be playing or have queued it) |
| `GET`/`POST /api/remix/settings` `{ stemCacheGB }` | `{ settings: { enabled, stemCacheGB } }`; saved in `data/config.json` under `remix` |

Job: `{ id, state: 'queued'|'running'|'done'|'error'|'cancelled', stage, percent, waiting?, title, spec, assetId,
existing?, error?: { code, message }, createdAt, startedAt?, finishedAt? }`. Error codes: `low-vram`, `low-memory`,
`decode`, `cuda`, `worker-crashed`, `spawn`, `not-installed`, `source-missing`, `source-changed`, `needs-analysis`,
`too-long`, `model`; anything else (`internal`) is shown as a generic message (the details stay in the server log).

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
