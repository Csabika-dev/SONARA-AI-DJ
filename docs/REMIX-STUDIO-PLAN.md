# SONARA Remix Studio: implementation plan

## 1. What exists and what we reuse

I checked these claims against the code. `mergeAnalysis` drops `beatInterval` and `sections` (`src/providers/common.js:46`). `ANALYSIS_ID_RE` only accepts library ids and `yt-` ids (`server/analysis-store.js:12`). `streamTrack` resolves ids only through `library.getFile` (`server/api.js:229`).

| Need | Existing code we reuse |
|---|---|
| Playback | Two-deck engine `createDeck` (`src/audio/engine.js:95`). It loads `/api/track/:id` URLs through `localPerformer.load` (`src/providers/localPerformer.js:391`), which supports Range (`server/api.js` `sendFile`). The planner `planTransition` (`src/engine/transitions.js:272`), `beatSync`, the master chain and the safety limiter stay unchanged. |
| Recording / export | `mixRecorder.js` taps the post-limiter output, so remixes are recorded automatically. `src/export/setlist.js` produces the setlist. |
| Analysis | `analyzeTrack` (`src/analysis/index.js:42`) is pure JS and runs in Node: BPM/grid/downbeat, key and Camelot, energy, loudness (LUFS), breakdowns/drops/phrases, sections. The cache is `server/analysis-store.js`, the merge is `common.js:46`, and `isAnalysed` is at `transitions.js:34`. |
| Harmony / tempo math | `tempoScore`, `matchRate`, `semitonesForRate` (`src/engine/tempo.js`); `harmonicScore`, `transposeCamelot`, `toCamelot` (`src/engine/camelot.js`); `phraseGrid` / `placeOutStart` (`transitions.js`). |
| Selection | `scoreCandidate` / `pickNext` (`src/engine/selector.js:114,230`), `targetAt` (`src/engine/journey.js:175`), `DJSession.enqueue` and `#acquireQueued` (`src/engine/session.js:449,863`). |
| Jobs / install | `server/ollama-setup.js`: job shape (`idleSetup`), `STAGE_WEIGHTS`, stale-ctrl guard, resumable `downloadFile`, spawn with `windowsHide`, `manual` fallback. The HTTP 202+poll pattern is in `api.js:416-435`. |
| UI | `createFreeAiSetup` poll/re-attach (`web/ui/settingsPanel.js:640`). Pure-state + view split as in `web/captureSetup.js`. CSS variables in `web/styles.css`. i18n parity tests (`test/web-i18n*.test.js`). Fake DOM (`test/ytm-helpers.js`). |

**Missing:** stems, vocal-activity regions, section labels, meter, per-beat grid, pitch shift / independent time-stretch, pairwise mashability, an offline mix renderer, and any server-side audio decoding.

**Housekeeping:** the root files `hu.js` and `strings.js` are empty, stray and unused. Delete them in phase 1.

## 2. Key design decisions

**D1. Separation runtime: a managed Python sidecar, installed by a one-click job.**
- `uv.exe` is bundled (or downloaded with a pinned SHA-256). It creates `%LOCALAPPDATA%\Sonara\py` with Python 3.12, then installs torch:
  - cu128 if `nvidia-smi` reports a GPU. Blackwell sm_120 needs torch 2.7 or later.
  - CPU wheels otherwise.
- It then installs `demucs` and `pedalboard`, and runs a 5 s self-test that reports the device.
- Models:
  - Default: `htdemucs` (Fast).
  - "High quality": `htdemucs_ft`.
  - Weights are downloaded on first use from upstream URLs into `models/`, with SHA-256 checks. They are never bundled.
- The sidecar is one long-lived process, `server/remix/worker.py`, speaking line-delimited JSON over stdin/stdout. It has no network port.
  - It is spawned when the queue has work and exits after 60 s idle, which frees VRAM.
  - CPU-only mode gets an explicit "slow, ~5 min per track" estimate.
- Rejected:
  - onnxruntime-node with DirectML: no CUDA on Windows, Demucs DirectML caveats, and no DSP library alongside it. It can come back later as a no-Python fallback.
  - Bundled PyInstaller exe: more than 3 GB and fragile.

**D2. Render to file, not live stems.**
- Every remix or mashup becomes one finished stereo FLAC, played by the **existing** deck as an ordinary track.
- Live multi-stem decks would need:
  - a new deck source type;
  - a pitch-preserving time-stretch worklet, because `AudioBufferSourceNode.playbackRate` shifts pitch, which breaks `beatSync` nudges and ±8 % `inRate`;
  - about 340 MB of RAM per deck;
  - new health and transport paths.
- That is high risk to set continuity for little audible gain. Stems are still cached so re-renders with new settings skip separation.

**D3. DSP runs offline in the sidecar (pedalboard + Rubber Band), not in a browser `OfflineAudioContext`.**
- Reasons:
  - A browser render would decode ~700 MB of stem buffers in the page that runs a live set. Main-thread stalls delay `scheduleAt` play/stop and the 50 ms `beatSync`.
  - `createAudioEngine` with an offline context is untested.
  - There is no pitch shifter in Web Audio.
- Pedalboard (GPL-3.0, compatible with our GPL-3.0) provides EQ, compressor, reverb, delay, gain, limiter, and Rubber Band time-stretch / pitch-shift. Rubber Band is what makes mashups possible at all.
- **Decisions stay in JS. The sidecar only executes a declarative render graph.** Arrangement, drum patterns and mix parameters are computed by pure, unit-tested JS in `src/remix/`. That JS emits a `RenderPlan` JSON (clips on a sample timeline, per-bus FX chains, automation points). Python is a thin, dumb executor.
- Loudness: the sidecar normalises to the source track's stored LUFS. Node then runs the existing `analyzeTrack` on a 22.05 kHz mono downmix that the sidecar emits, as verification, and stores that analysis.

**D4. Drums: a deterministic pattern sequencer with synthesised one-shots. No neural generation.**
- MusicGen weights are non-commercial. Stable Audio's license is not GPL-compatible, and both drift off the grid.
- `src/remix/beats.js` builds bar-length patterns as 16 or 12 steps × lanes, with velocity, swing, probability, ghost notes and fills every 8/16 bars. Patterns are seeded, so the same input gives the same output.
- Kicks, claps, hats, shakers and rides are synthesised from code (`src/remix/kit.js` holds the synthesis recipes, which the sidecar renders), so there is nothing to license. An optional CC0 kit pack comes later.
- Nine styles: house, deep house, tech house, techno, melodic techno, progressive, drum & bass, hip-hop, R&B. Each has a native BPM range plus half-time / double-time folding to fit the source tempo.
- Time signature: patterns support 4/4 and 3/4 (12-step). **Analysis hard-codes 4/4 today** (`tempo.js:179`, `structure.js:235`), so 3/4 is used only after the phase-2 meter detector reports it with confidence. Otherwise we refuse "beat replace" for that track.

**D5. Data model.**
- Remix assets use the id namespace `rx-<16hex>`, a hash of the recipe plus source fingerprints.
- Files:
  - `data/remix/assets/<id>.flac`
  - `data/remix/assets/<id>.json`
  - the analysis, via the existing store, at `data/analysis/<id>.json`
```js
RemixAsset = {
  id: 'rx-…', kind: 'stem-edit'|'vocal-remix'|'mashup', status: 'queued'|'rendering'|'ready'|'failed'|'stale',
  title, createdAt, duration, bpm, key /*Camelot*/, lufs,
  sources: [{ trackId, fingerprint /*size+mtime*/, role:'vocals'|'instrumental'|'full', bpm, key, rate, semitones }],
  stems: [{ trackId, model, stem, path /*relative*/ }],
  settings: { style, intensity, vocalLevel, targetBpm, keyShift, length, quality, mix:{ eq, comp, sidechain, reverb, delay, width, limiter /*each {on, …}*/ } },
  arrangement: [{ section:'intro'|'build'|'breakdown'|'drop'|'outro', startBar, bars, layers:{vocals,drums,bass,other,beat} }],
  engine: { sonaraVersion, recipeVersion, model, device }, license: 'personal-use'
}
```
- The asset is surfaced in `/api/library` as a Track with `provider:'local'` and a `remix:{kind, sources, status}` field. `/api/track/rx-…` serves it through a virtual-file registry: `library.registerVirtual`. The user's music folder is never written.
- Stems are cached at `data/stems/<trackId>/<model>-<fingerprint>/{vocals,drums,bass,other}.flac` plus `meta.json`, with an LRU size cap. Originals are never touched. An edited file changes the fingerprint, which marks dependent assets `stale`.

## 3. Phases

Each phase ships behind `config.remix.enabled`. It also ships with tests that run under `npm test` without the Python sidecar: the worker is injected and faked, the same way `spawnImpl` is injected today.

### Phase 1: Stems engine and "Stem edits" (instrumental / acapella / rebalanced versions)
This delivers value end to end with minimal risk. Pick a local track and get, for example, "Instrumental", "Acapella", "Vocals up / drums down" or "Extended intro (drums only for 32 bars)". The edit plays in sets like any track. The timing is identical to the source (Demucs output is sample-aligned), so the asset **inherits the source's grid** with no new analysis.

- **New files:**
  - `server/remix/runtime.js`: `createRemixRuntime({dataDir, spawnImpl, fetchImpl})` exposes `setup()`, `cancelSetup()`, `state()`, `ensureWorker()`, `stop()`. It mirrors `ollama-setup.js`. Export and reuse `downloadFile` and `spawnErrorText` instead of copying them.
  - `server/remix/worker.py`: commands `separate`, `render`, `selftest`. Progress is reported as JSON lines.
  - `server/remix/jobs.js`: `createRemixJobs({dataDir, library, runtime, hub, log, now})` exposes `submit(spec)`, `cancel(id)`, `list()`, `get(id)`, `recover()`. It runs a FIFO queue with concurrency 1, persisted in `data/remix/jobs.json`. Stages are `separate → render → analyse → register`, weighted. On restart, a job that was running goes back to queued, and its finished stages are skipped because the cache makes them idempotent.
  - `server/remix/assets.js`: asset store and virtual registry.
  - `server/remix/stems.js`: cache, fingerprint and LRU.
  - `src/remix/recipes.js`: pure stem-edit `RenderPlan` builder.
  - `web/remixStudio.js` and `web/ui/remixView.js`: a minimal tab with source picker, preset, Create, progress/cancel, and "Add to set".
- **Changed files:**
  - `server/api.js`
    - Routes: `POST /api/remix` (202), `GET /api/remix/jobs[/:id]`, `POST /api/remix/jobs/:id/cancel`, `GET/POST /api/remix/runtime[/setup|/cancel]` (all host-only); `DELETE /api/remix/assets/:id`.
    - `streamTrack` and `putAnalysis` accept `rx-`.
    - `yt-*` sources are refused.
  - `server/analysis-store.js`: `rx-` in `ANALYSIS_ID_RE`.
  - `server/library.js`: `registerVirtual`, and rx assets in the listing.
  - `server/index.js`: wiring.
  - `web/index.html`, `web/app.js`, `web/styles.css`, `web/i18n/{en,hu}.js`, `web/i18n/index.js` (`MESSAGE_PATTERNS`).
  - `docs/CONTRACTS.md`: the `Track.remix` field.
  - Delete the root `hu.js` and `strings.js`.
- **Never interrupting a set:**
  - The job manager reads `hub` host state.
  - While `running`, the worker runs at `os.setPriority(BELOW_NORMAL)`.
  - In CPU mode, new separations wait unless the user clicks "Run now".
  - Assets register only after the file is complete and fsynced, so a deck never loads a partial file.
  - The Studio preview uses its own `<audio>` element, never decks A/B, and is disabled while a set plays.
- **Memory:** Demucs runs with `--segment`. Before starting, the job checks free RAM/VRAM against an estimate and refuses with a clear error. Time estimates come from the measured self-test speed (seconds of audio per second).
- **Tests:**
  - Job lifecycle with a fake worker: cancel, a stale ctrl that cannot overwrite, recovery after a simulated crash, busy → 409.
  - Fingerprint invalidation and LRU eviction.
  - Route auth: rx readable with a token; jobs host-only; `yt-` refused.
  - The `rx-` regex.
  - `recipes.js` snapshots.
  - UI pure-state and Hungarian view render.
  - A Python `selftest` smoke script, run manually.
- **Acceptance:**
  - On a clean machine, one click installs the runtime and passes the self-test.
  - A 4-minute track yields an instrumental in about 30 s on the GPU (measure and record).
  - It appears in the library with an analysis identical to the source's.
  - It plays and blends in a live set with beatSync.
  - Cancel works at any stage.
  - Killing the server mid-job and restarting resumes the job.
  - The source file is byte-identical afterwards.

### Phase 2: Analysis extensions (shared by remixes and the whole app)
- **New files:**
  - `src/analysis/vocals.js`: `detectVocalRegions(vocalStemSamples, sr, {features})` returns `[{start,end,confidence}]`. It uses gated RMS plus harmonicity on the vocal stem and reuses `computeFeatures`.
  - `src/analysis/sections.js`: `labelSections(structure, {vocalRegions, bars})` returns intro/verse/chorus/build/breakdown/drop/outro. It is built on `detectStructure`'s per-bar E/L arrays and is heuristic by design.
- **Extended files:**
  - `detectTempo` gains `meter` (3 or 4, plus confidence) and `downbeats[]`. The constant grid stays; drift is flagged when the residual is above a threshold.
  - `AnalysisSchema` gets the new optional fields and starts writing `version`. A higher version invalidates old entries lazily.
  - `mergeAnalysis` and `trackFieldsFromAnalysis` restore `beatInterval` and `sections` and add `vocalRegions`, `meter`, `sectionLabels`.
  - `server/remix/analyse.js` runs `analyzeTrack` in a Node `worker_thread` on PCM from the sidecar.
- **Tests:** synthetic signals (click tracks in 3/4 and 4/4, tone bursts as "vocals"), and golden fixtures from 5 CC-licensed songs stored as features rather than audio.
- **Acceptance:**
  - Meter is correct on synthetic signals.
  - Vocal-region F1 is at least 0.85 against hand labels on the evaluation set.
  - The existing analysis tests are unchanged.
  - Transitions now read the real `beatInterval`.

### Phase 3: Single-track vocal remix (beats, arrangement, mix chain)
- **New files:**
  - `src/remix/beats.js`: `STYLES` (9), `generatePattern({style, bpm, meter, bars, intensity, seed, section})`, `fitStyleTempo(style, bpm)`.
  - `src/remix/kit.js`: synthesised kit recipes.
  - `src/remix/arrange.js`: `arrange({source, vocalRegions, sections, length, style})`. It returns phrase-aligned (`phraseGrid`) sections with layer gains: a 16–32-bar intro, a build ahead of the first vocal phrase, a breakdown placed where the vocals carry, the drop on a phrase boundary, and an outro designed to mix out cleanly.
  - `src/remix/mix.js`: `defaultMix(style)` and `mixChain(settings)`. The chain covers gain staging (stems pre-gained to −18 dBFS RMS), vocal EQ (HPF 120 Hz, presence), instrumental EQ (a 1–4 kHz dip under the vocal), bus compression, sidechain ducking (kick → bass/other and vocal → beat), reverb/delay sends on the vocal, stereo width, loudness match and a true-peak limiter. Every block has `{on}`.
- **Changed files:** `worker.py` gains the `render` graph executor (clips, buses, sidechain via an envelope follower, automation). The UI adds a style picker, sliders (intensity, energy, vocal level, length) and per-block bypass toggles.
- **Tests:**
  - Pattern determinism and step counts per meter, and kick-on-grid at the target BPM.
  - Every arrangement boundary is a multiple of `phraseBeats`.
  - No vocal clip is cut mid-region.
  - Mix-chain JSON snapshots.
  - Rendered-output checks (run when the sidecar is available): analysed BPM within ±0.1 of the target, LUFS within ±1 LU, peak ≤ −1 dBTP.
- **Acceptance:** the listening protocol (§3, phase 6) scores at least 3.5/5 on "groove locked" and "vocal intelligibility" for 8 of 10 test tracks.

### Phase 4: Cross-track mashup
- **New file:** `src/engine/mashup.js`.
  - `scorePair(vocalTrack, instTrack)` returns `{score, rate, semitones, reasons[]}`.
  - The score is built from `tempoScore` / `matchRate` (half/double folding), `harmonicScore` after the best `transposeCamelot` within ±2 semitones (penalised per semitone), meter equality (hard requirement), vocal coverage, instrumental sections long enough, and energy fit.
  - `alignVocals(vocal, inst)` maps vocal phrases (from `vocalRegions` and `sectionLabels`) onto instrumental phrase slots.
- **The hard part, stated honestly:**
  - Songs have different structures: verse lengths, pickups, half-bar anacruses, tempo drift in live-played tracks.
  - We do **not** warp the vocal continuously. We cut it into whole phrases at downbeats and place each one on an instrumental phrase.
  - Anacrusis is handled by starting the clip at the region onset minus the pickup offset.
  - Tracks flagged as drifting are rejected for mashup.
  - Pitch shift beyond ±2 semitones and stretch beyond ±12 % are refused, because artefacts become audible.
  - Expect some pairs to sound wrong even with a good score. That is why the user previews before anything goes into a set, and why automatic mode (phase 5) uses a stricter threshold.
- **Tests:**
  - Scoring monotonicity.
  - Refusal cases.
  - Alignment output always on downbeats, with no overlapping vocal clips.
  - Stretch and shift factors that round-trip with `semitonesForRate`.
- **Acceptance:** for the evaluation pairs, at least 70 % of the mashups the scorer accepts are rated "usable in a set" by the listener. Pairs below the threshold are never offered.

### Phase 5: Selector, journey and automatic mode
- **New file:** `src/engine/remixAdvisor.js`.
  - `shouldRemix(ctx)` is pure. Inputs: journey segment and progress (`targetAt`), energy gap, the time since the last remix (cooldown, default at least 20 min), available cached assets and stems, runtime speed, and the user's `remix.auto` level (off / suggest / auto).
  - `candidateMashups(current, pool)` uses `scorePair` and adds pairs to `pickNext` as **ordinary candidates**, scored by `scoreCandidate` plus a small novelty bonus. They are never forced: if no asset is ready by the time it is needed, the original track plays.
- **Changed files:**
  - `session.js`: a lookahead hook that asks the job queue to pre-build at least 2 tracks ahead. Only ready assets are eligible in `#acquireQueued`, so the 20 s deck-load timeout never sees a render.
  - `web/controller.js` `COMMANDS`: `remix.create`, `remix.enqueue`. DJState gets `remix:{queue, ready}` so phones and MCP can see it.
  - Setlist and cue sheet list the remix sources.
- **Tests:**
  - Advisor decision table.
  - A session test with a fake catalog showing a mashup is chosen only when ready, and fallback when it is not.
  - Cooldown behaviour.
  - Repeats are excluded across originals and their remixes.
- **Acceptance:** in a 2-hour simulated set, there is zero playback gap attributable to remix jobs, and remixes stay within the configured frequency.

### Phase 6: Studio completion, quality modes and evaluation
- **UI:**
  - Full Remix Studio: Vocal / Mashup / Automatic segmented control, A/B pickers with compatibility meter and plain-language reasons, stem-status deck rows, CPU/GPU indicators from job telemetry, Original/Remix A/B preview, arrangement strip.
  - Shared `web/ui/controls.js`, factored out of `soundDrawer.js`.
  - Asset manager with disk usage and delete.
  - An optional "Studio vocals" model (anvuew BS-RoFormer, GPL-3.0 weights), downloaded on demand.
- **Listening-evaluation protocol** (`docs/remix-eval.md` plus `test/fixtures/remix-eval.json`):
  - A fixed set: 10 user-owned tracks across genres, and 10 pairs.
  - Fixed settings and seeds, rendered by `npm run remix:eval`.
  - Blind A/B order, rated 1–5 on: separation artefacts, groove lock, vocal intelligibility, harmonic clash, transition smoothness, loudness consistency against neighbours.
  - Objective companions in the same report: BPM/key re-analysis error, LUFS, true peak, vocal-region bleed energy.
  - The protocol is rerun on every recipe or model version change, and results are kept in `data/remix/eval/`.
- **Acceptance:** the protocol is documented and reproducible (same seeds give byte-identical renders), and there is no regression against the previous run beyond 0.3 points.

## 4. Risks and open questions for you

1. **Disk and download size.**
   - The GPU runtime is about 3.5–4.5 GB (torch cu128); CPU-only is about 1 GB. Models are 80 MB (htdemucs), about 320 MB (ft) and up to 650 MB (RoFormer).
   - Stems are about 100 MB per track as FLAC; a remix is about 25 MB.
   - **Decision needed:** the default stem-cache cap (proposal: 10 GB, LRU), and whether to install to `%LOCALAPPDATA%` or a drive you choose.
2. **Model weight licensing.**
   - The Demucs weights' license is "unclear" per their author (trained partly on research-only data).
   - **Decision needed:** whether you accept downloading them for personal use with a visible notice, never bundled. The alternative is GPL-3.0 RoFormer only, which means slower vocals and no clean 4-stem default.
3. **Python dependency.** Is a managed embedded Python acceptable? It is the only practical way to get CUDA on Windows plus Rubber Band.
4. **Automatic mode default.** Proposal: "suggest" (prepare in the background, ask before playing), not fully automatic.
5. **Technical risks you should know about, not decide on:**
   - Mashup vocal alignment will fail on rubato or live-tempo songs, which are rejected.
   - Separation artefacts ("watery" hats in acapellas) are audible on dense mixes.
   - GPU timings for your 5070 Ti are extrapolated until the phase 1 self-test measures them.
   - Running CPU separation during a set competes with the audio thread, which is why it is deferred.

## 5. Legal note

Remix Studio works only on audio files you own in your local library (`provider:'local'`). YouTube and capture-mode tracks (`yt-*`) are refused at the API and hidden in the UI. Nothing is downloaded, ripped or separated from YouTube, YouTube Music or tab capture, consistent with CONTRACTS §6. Stems and remixes stay on your machine for personal use: there is no upload or share feature, and the UI says redistribution needs the rights holder's permission. Model weights are downloaded from their original sources with attribution, shown with their license status, and kept separate from SONARA's GPL-3.0 code.