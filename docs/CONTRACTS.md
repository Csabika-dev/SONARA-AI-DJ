# SONARA — module contracts

Every module is plain JavaScript ES modules (`"type": "module"`), no build step. Browser code imports by relative
path (the server serves `/src/*` and `/web/*`). Tests: `node:test` + `node:assert/strict`, files `test/<area>-*.test.js`,
run with `npm test` (`node --test "test/**/*.test.js" "mobile/test/**/*.test.js"`). Only runtime dependencies allowed:
`@anthropic-ai/sdk`, `@modelcontextprotocol/sdk` (`server/mcp*.js` only) and `zod` (server only). Read `ARCHITECTURE.md` first: the Track shape (§3), analysis output (§3),
remote protocol and `DJState` (§4) and transition styles (§5) are defined there and are binding.

IDs used everywhere:

- Mood ids: `club, techno, hard-techno, house, deep-house, progressive-house, edm, rnb, hiphop, chill, late-night, summer, melancholic, high-energy, focus, custom`
- Sound profile ids: `club, hard-bass, subwoofer, techno, festival, studio, balanced, night` (+ custom ids `custom-<slug>`)
- Effect names: `reverb, delay, width, compressor, loudness, filter`
- Transition styles: `blend, bassSwap, filter, echoOut, cut, crossfade`
- Decks: physical `A`/`B`; in a transition plan, `out` = outgoing deck, `in` = incoming deck, `master` = master bus.

---

## 1. `src/engine/` — decisions (pure, Node-testable, no DOM, no fetch)

Existing: `camelot.js` (`toCamelot, fromCamelot, parseCamelot, keyNameToCamelot, transposeCamelot, harmonicScore, harmonicLabel, PITCH_NAMES, pitchClass`).

### `tempo.js`
- `foldBpm(bpm, reference)` → bpm doubled/halved to be nearest `reference`.
- `bpmDiff(a, b)` → fractional distance after folding (0.03 = 3 %). Unknown (falsy) → `null`.
- `tempoScore(a, b)` → 1 at ≤2 %, linear to 0 at 10 %; unknown → 0.5.
- `matchRate(currentBpm, incomingBpm)` → playbackRate for the incoming track (folded), clamped to [0.92, 1.08]; unknown → 1.
- `semitonesForRate(rate)` → `12*log2(rate)`.

### `moods.js`
- `MOODS`: array of `{ id, label, description, genres: [..], bpm: [lo, hi], energy: { start, peak, end }, shape: 'build'|'plateau'|'wave'|'steady'|'descend', familiarity: 0..1, styles: [preferred transition styles], queries: [YouTube search strings], color: '#hex' }` for all 16 mood ids (`custom` has generic values).
- `getMood(id)` → mood or `undefined`.
- `GENRE_PROFILES`: `{ [genre]: { bpm, energy, danceability } }` for ~40 common genres/sub-genres (techno, hard techno, melodic techno, house, deep house, progressive house, tech house, edm, big room, drum and bass, dubstep, trance, r&b, hip-hop, trap, lo-fi, ambient, synthwave, disco, funk, pop, indie, soul, jazz, reggaeton, afrobeats, garage, ...).
- `estimateFromGenres(genres)` → `{ bpm, energy, danceability }` (used for YouTube / unanalysed tracks).

### `journey.js`
- `JourneySpec` (also the JSON Claude returns): `{ label, segments: [{ share /*0..1, sum 1*/, genres: [..], energyStart, energyEnd /*0..1*/, bpmMin, bpmMax }], familiarity /*0..1*/, searchQueries: [..] }`.
- `journeyFromMood(moodId, { durationMin = 60 } = {})` → `Journey`.
- `parseMoodText(text)` → `JourneySpec` (deterministic fallback: keyword lexicon for genres/feelings, "start X … build/move into Y", "gradually", "never loses momentum", "late-night drive", intensity words).
- `journeyFromSpec(spec, { moodId = 'custom', text, durationMin = 60 })` → `Journey`; validates and clamps every field.
- `Journey` = `{ moodId, label, text?, durationMin, segments: [{ from, to /* fractions of durationMin */, genres, energy: [start, end], bpm: [lo, hi] }], familiarity, searchQueries }`.
- `targetAt(journey, elapsedMin, intensity = 0.5)` → `{ energy, bpm: [lo, hi], genres, segmentIndex, progress /*0..1*/ }`. Intensity 0.5 = as planned, 0 = −0.25 energy, 1 = +0.25 (clamped 0..1). After `durationMin`, keep a gentle wave around the final segment's energy (never stop).

### `selector.js`
- `scoreCandidate(track, ctx)` → `{ score /*0..1*/, parts: { tempo, harmonic, energy, genre, diversity, familiarity, danceability, flow }, reasons: [short strings] }`
  - `ctx = { current: Track|null, target, history: Track[] /*oldest→newest*/, playedIds: Set, capabilities: { tempo }, rng: () => number }`
  - Harmonic compatibility: SONARA tempo-matches with pitch-preserving stretch, so the key doesn't change; use `harmonicScore` directly.
  - Artist repeated within the last 3 tracks → strong penalty; same title/artist twice → excluded. Small rng jitter (≤0.03) avoids predictable sequences.
- `pickNext(candidates, ctx, { lookahead = 2, beam = 4 } = {})` → `{ track, score, reasons, plan: [Track, ...] } | null`. Excludes `ctx.playedIds` and tracks with `track.unplayable`. Look-ahead: evaluate the best `beam` first picks by the best follow-up score (so we don't paint ourselves into a corner).
- Taste (optional `ctx.taste`: `(track) → −1..1` or an object with `score(track)`, e.g. the taste model): `score += TASTE_WEIGHT (0.08) × value`, where a positive value is first multiplied by `min(parts.tempo, parts.harmonic)` (taste never wins a clashing mix); added before the artist-repeat penalty, so variety rules still apply. `scoreCandidate` also returns `taste` (the term added); reason `"You liked this kind of track"`. A throwing/non-finite taste function counts as 0.

### `taste.js` (taste learning, persisted across sessions)
- `createTasteModel(doc?, { clock })` → model: `like(track)`, `dislike(track)`, `clearRating(track)`, `ban(track)`, `unban(track)`, `skipped(track)` (−0.1 implicit), `playedThrough(track)` (+0.05 implicit; implicit capped at ±0.3), `liked(id)` → `true|false|null`, `isBanned(id)`, `isDisliked(id)` (disliked or banned), `bannedIds()`, `dislikedIds()`, `score(track)` → −1..1 (0.6 × track value + 0.25 × artist score + 0.15 × genre score; track value = banned ? −1 : rating × 0.7 + implicit), `artistScore(name)`, `genreScore(genres)`, `entry(id)`, `toJSON({ maxBytes? })`, `load(doc)`, `merge(doc)`, `onChange(fn)` (`fn(kind)`, `kind` = `'explicit'` for Like / Dislike / Ban and their undo, else `'implicit'`). Artist/genre scores are derived from the track entries (undo is exact). ≤ 5000 track entries (unrated, unbanned, oldest go first), and `toJSON()` also prunes in that order until its JSON is ≤ `TASTE_BYTES_BUDGET` (90 % of `MAX_TASTE_BYTES`, UTF-8), so a save is never refused for size.
- `createTasteStore({ load, save, timers, debounceMs = 1500, explicitDebounceMs = 150, log })` → the model plus `ready`, `loaded`, `flush()`, `flushNow()`, `dispose()`: loads once (signals given before the load finished win), saves (`save(doc, opts)`) debounced after each change (`explicitDebounceMs` after Like / Dislike / Ban, `debounceMs` after implicit signals), never saves while the file could not be read (retries the load first). `flushNow()` starts the save synchronously with `opts.keepalive = true` (page hidden / closed). The host wires it to `GET`/`PUT /api/taste` (`web/tasteSave.js`: `fetch` with `keepalive` when the body is ≤ 60 KB, else an ordinary PUT) and calls `flushNow()` on `visibilitychange` → hidden and on `pagehide`.
- `sanitizeTaste(raw)` → clean document (used by the server for every write), `emptyTaste()`, `SKIP_EARLY_S = 30`, `MAX_TASTE_TRACKS = 5000`, `MAX_TASTE_BYTES` (2 MB), `TASTE_BYTES_BUDGET`, `utf8Length(s)`.
- Document (`data/taste.json`): `{ version: 1, updatedAt: ms, tracks: { [trackId]: { rating: 1|0|-1, banned: bool, implicit: −0.3..0.3, plays, skips, title, artist, genres: [≤ 6 lower-case], at: ms } }, artists: { [normalised artist]: −1..1 }, genres: { [genre]: −0.5..0.5 } }` (`artists`/`genres` are derived and recomputed on every load/write).

### `transitions.js`
- `chooseStyle(a, b, { capabilities, intensity, energyDelta })` → `{ style, reason }` following ARCHITECTURE §5 (`crossfade` whenever `capabilities.eq` is false).
- `planTransition(a, b, { style?, capabilities, intensity = 0.5 })` → `TransitionPlan`:
  ```js
  {
    style, label /* plain language, e.g. "Smooth blend" */, reason,
    outStart,   // seconds into track A (outgoing) where the transition begins; phrase-aligned when A.structure exists
    inCue,      // seconds into track B where B starts playing (B's first downbeat or intro start)
    duration,   // real-time seconds the overlap lasts
    inRate,     // playbackRate B starts at (tempo matched to A), 1 when tempo off
    settle: { rate: 1, after: seconds, over: seconds },  // glide B back to its own tempo after A is gone
    events: [ { t /* s from transition start */, deck: 'out'|'in'|'master', param, value, ramp: 'set'|'linear'|'exp' } ]
  }
  ```
  params: `gain` (0..1 linear), `eqLow`, `eqMid`, `eqHigh` (dB, −40..+6), `hpf`, `lpf` (Hz 20..20000), `echo` (send 0..1), `play` (value ignored), `stop` (value ignored), `bassPunch` (master, dB 0..3). Events sorted by `t`; plan must start the `in` deck with a `play` event and end with a `stop` on `out`.
  - Invariant (tested): at no time are both decks' `eqLow` above −10 dB while both `gain` > 0.3 (no low-frequency clash) for `blend` and `bassSwap`.
  - Without structure info: outStart = `duration_A − overlap − 8` (estimate); YouTube `crossfade` uses an equal-power gain curve over 8–14 s.
- Option `perform: { memory, seed, moment?, liking? }` improvises the plan (`performance.js`, ARCHITECTURE §5). Same shape, plus `moves`
  (one per slot; the session passes the last six back as `memory`), `handover` and `beat` (s), `echoTime` (s),
  `hold: { from } | null` (the outgoing track is looped and may end underneath) and `bailout: { at, maxError, events } |
  null` (replaces the rest of the plan when the beats are not locked at `at`). Extra deck params: `reverb` 0..1, `loop`
  in seconds (0 = off; only ever *set*, never ramped). Performer capabilities: `loops`, `reverb`, `aligned`,
  `lead` (seconds before `outStart` at which an aligned performer wants the plan; default 0.4).
- `describeTransition(plan, b)` → plain sentence for the UI ("Smooth blend into Strobe").

### `fxAutomation.js`
- `planDropBuild(track, position, { intensity })` → `null` or `{ at /* track seconds when build starts */, events: [...] }` using the same event shape (deck `'current'`, times relative to `at`): 4 bars before the next drop, gently thin the lows (eqLow −6 dB, slight hpf to 120 Hz), restore on the drop with a short `bassPunch` (+1.5..+3 dB decaying over 1 bar). Only when intensity ≥ 0.4, the track is analysed, and the drop is ≥ 6 s ahead. Must be selective (returns `null` for tracks with no drops).
- `hasLowClash(events)` → boolean (used by tests and as a runtime guard).

### `session.js`
`export class DJSession` — the autonomous brain. Constructor `{ catalog, performer, planner, clock = { now: () => ms }, storage, rng, log }`.

- `catalog` (Catalog interface below), `performer` (Performer interface below), `planner` = `{ planJourney({ moodId, text }) → Promise<JourneySpec|null> }`, `storage` = `{ get(key), set(key, value) }` (localStorage-like; may be null).
- Methods: `start({ moodId, text, intensity, spec? })`, `stop()`, `pause()`, `resume()`, `skip()` (performs a quick musical transition to the next track — not a hard cut unless the style is cut), `setMood({ moodId, text, spec? })` (replans the journey without stopping; current track keeps playing; with `spec`, a JourneySpec designed elsewhere such as by the Claude app, the journey is `journeyFromSpec(spec)` and the planner is not called; `start` with `spec` also ignores a restored saved journey), `enqueue(refs, { replace = false })` → `Promise<{ queued, skipped: [{ id, reason }] }>` (play specific tracks next, see 8.), `setTaste(model|null)` (constructor option `taste` too), `like({ trackId?, undo? })`, `dislike({ trackId?, undo? })`, `ban({ trackId?, undo? })` (see 9.), `setIntensity(v)`, `tick()` (host calls every 250 ms), `getState()` → the session-owned subset of DJState: `running, paused, provider, capabilities, mood, intensity, energy, track, upcoming, transition, session, status, journey, queue, current`.
- `on(event, fn)` / `off`; events: `'state'` (whenever state changes), `'log'` (`{ level, message }`).
- Behaviour:
  1. On start: planner → JourneySpec (fallback `parseMoodText`/`journeyFromMood`), discover candidates for the current target, pick + `prepare` + `performer.load('A', track, { cue })` + `play('A')`.
  2. As soon as a track is playing, choose the next one (`pickNext`), `prepare` it in the background, compute the `TransitionPlan`, and `load` it on the idle deck (cued, paused). Re-plan if the mood/intensity changes.
  3. In `tick`, when `performer.position(current) ≥ plan.outStart`, call `performer.runTransition(plan, { from, to })`; when it resolves, swap decks, update history/memory, plan the next.
  4. Schedule `planDropBuild` events through `performer.automate(deck, events, atTrackTime)` when appropriate.
  5. Keep the candidate pool topped up (discover again when < 8 unplayed candidates or the journey segment changes). Discovery failure → retry with backoff (2 s, 5 s, 15 s…), meanwhile fall back to a pool of earlier candidates or replays older than 20 tracks.
  6. Recovery: `prepare`/`load` failure → mark `unplayable`, pick another (up to 5 attempts) without interrupting playback. `performer.onError(deck)` for the playing deck → try to resume at the same position once; if that fails, transition (quick `echoOut`/`crossfade`) to the prepared next track; if nothing is prepared, load the best candidate immediately. `performer.onEnded(deck)` before a planned transition (e.g. a short track) → start next immediately.
  7. Memory: played ids, last 50 tracks (id, artist, energy), journey and elapsed time saved via `storage` under `sonara.session`; `start` with an unexpired saved session (< 2 h) continues its journey timeline and avoids its played ids.
  8. Queue (`enqueue`): refs `{ id, title?, artist? }` are resolved with the optional `catalog.lookup(refs)` (missing → Error `Queueing specific tracks isn't supported with this music source`); needs a running set. Max 50 queued, de-duplicated by id; the playing track and unknown ids are skipped with a reason. The next track is taken from the queue head first (a queued track that fails `prepare`/`load` is dropped and the next queued one is tried, then the pool). A track leaves the queue when it starts playing. Changing the queue head invalidates a prepared next track unless a transition is running. `stop()` clears the queue; mood/journey changes keep it.
  9. Taste (with a taste model): `like`/`dislike`/`ban` rate the playing track (default) or a track of this set by id (current, prepared next, queue, pool, history; else Error `That track is not part of this set`; nothing playing → `Nothing is playing`; no model → `Taste learning is not available`) and resolve `{ trackId, title, artist, liked, skipped }` (+ `banned` for `ban`). `dislike`/`ban` of the playing track call `skip()`; of the prepared next track invalidate it and plan another. `ban` also drops the track from the queue; `enqueue` skips banned ids (`reason: 'banned'`). Candidates: banned tracks never; disliked tracks only when no other candidate (not even a replay) is left; discovery's `exclude` also carries disliked + banned ids (banned only for the replay call). Implicit signals when a track leaves through a transition: skipped (via `skip()`) after < 30 s of listening (wall clock, pauses excluded) → `taste.skipped`, played to its transition → `taste.playedThrough`; a later skip, a rated track or a playback failure (`#rescue`) gives none. `getState().current = { trackId, liked } | null`.
- Must never throw out of `tick`; every async failure is logged and handled.

### Catalog interface (implemented in `src/providers/`)
```js
{ id: 'local'|'youtube'|'youtube-capture', capabilities: { tempo, eq, fx },
  discover(target, { journey, exclude: Set, limit = 40 }) → Promise<Track[]>,
  prepare(track) → Promise<Track>,  // attaches analysis (local) or estimates (youtube); throws Error with .code = 'UNPLAYABLE'
  lookup?(refs: [{ id, title?, artist? }]) → Promise<Track[]> }  // optional: tracks for specific ids (DJSession.enqueue);
  // local: library ids from the cached /api/library list; youtube / youtube-capture: 11-char video ids → Tracks with
  // discovery's genre estimates (genres named in the title). Unknown ids are left out.
  // onProgress?(fn({ videoId, phase, fraction })) → unsubscribe   // optional (youtube-capture): pre-listen progress,
  // phase 'queued'|'loading'|'recording'|'analysing'|'done', fraction 0..1; only on a phase or whole-percent change.
```
The host observes `prepare` (web/analysisTracker.js wraps the catalog; the session sees the same interface) to fill
DJState.next ("listening ahead", ARCHITECTURE §4): the result's `estimated` / `bpm` / `analysisPartial` decide
`ready` vs `estimated`; a rejected prepare is `failed`, cancelled work (`ABORTED`, `SUPERSEDED*`, `DISPOSED`) clears it
and a setup error (`isSetupError`) returns it to `pending`.
### Performer interface
```js
{ capabilities: { tempo, eq, fx },
  load(deck, track, { cue = 0, rate = 1 }) → Promise<void>,      // throws .code='UNPLAYABLE' when it can't play
  play(deck), pause(), resume(), stop(deck),
  position(deck) → seconds, duration(deck) → seconds, isPlaying(deck) → bool,
  runTransition(plan, { from, to }) → Promise<void>,              // resolves after the `stop` event
  automate(deck, events, atTrackTime) → void,                     // fxAutomation events
  onError(fn(deck, err)), onEnded(fn(deck)) }
```

---

## 2. `src/audio/` — Web Audio engine (browser) + pure helpers (Node-testable)

### Pure: `profiles.js`
- `GRAPHIC_BANDS = [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]`
- `PROFILES`: the 8 built-in profiles `{ id, name, description, graphic: [10 dB values], bass: { amount 0..1, sub 0..1 }, width /*0..2, 1 = normal*/, compressor: { threshold, ratio, attack, release, knee }, reverb /*0..1*/, loudness: bool, ceilingDb }`. Night = gentle (reduced sub, strong compression, ceiling −3 dB).
- `defaultSound()` → `SoundSettings = { profile: 'balanced', volume: 0.8, eq: { bass: 0, mid: 0, treble: 0 }, bassBoost: { enabled: false, amount: 0.5 }, graphic: [...], parametric: [{ freq, gain, q } x2], fx: { reverb: {enabled, amount}, delay, width, compressor, loudness, filter } }`.
- `applyProfile(settings, profile)` → new settings; `clampSettings(settings)` (eq ±12 dB, graphic ±12, parametric gain ±12, q 0.3..10, freq 20..20000, amounts 0..1).
- `headroomDb(settings)` → negative pre-gain (dB) compensating the summed positive boost in the low end + bass boost so automatic bass enhancement can't push the chain into the limiter hard (gain staging). Tested: more boost ⇒ more negative headroom; never positive.
- `saveCustomProfile(name, settings)` → profile object with id `custom-<slug>`.

### Pure: `safety.js`
- `peakDb(float32Array)`, `rmsDb(float32Array)`, `clippedRatio(float32Array, threshold = 0.999)`.
- `createSafetyMonitor({ ceilingDb = -1 })` → `{ update({ peak, rms, clippedRatio, dt }) → { trimDb /*≤0, extra attenuation to apply*/, clipping, distortion } }`: sustained clipping or crest factor < 3 dB (distortion) ⇒ trim down in 1 dB steps (to −12 dB min); recovers slowly (0.5 dB / 5 s) when clean.

### Pure: `automation.js`
- `scheduleEvents(events, resolveParam, startTime)` — for each event resolve `(deck, param)` to an AudioParam-like object (`setValueAtTime, linearRampToValueAtTime, exponentialRampToValueAtTime, cancelScheduledValues, value`) and schedule it; `exp` ramps clamp to > 0; `play`/`stop` events are returned (not scheduled) as `[{ at, deck, action }]` for the caller to execute. Tests use fake params.
- `equalPowerCurve(steps)` helpers for crossfades.

### Browser: `engine.js`
`createAudioEngine({ context } = {})` → `AudioEngine`:
- Graph per deck: `<audio crossOrigin="anonymous" preservesPitch=true>` → MediaElementSource → trim gain → 3 EQ filters (lowshelf 200 Hz, peaking 1 kHz Q 0.7, highshelf 3.5 kHz; gain dB = eqLow/eqMid/eqHigh; −40 dB acts as a kill) → HPF → LPF → fader gain → mix bus; plus fader → echo send → shared feedback delay → mix bus.
- Performers with `capabilities.restyle` have `restyle(deck, { track, style, fit, rate, intensity, over })` and `drumming()` (techno style, ARCHITECTURE §5).
- Performers with `capabilities.loops` may have `rewind(deck, { at, to, bar })`: jump the playing song back from track time `at` to `to` (downbeats, a whole number of bars apart) without a gap, resolving `{ offMs, bars }` once it plays on from `to`; rejected (`LATE`, `NO_LOOP`, `ABORTED`, …) when it can't (ARCHITECTURE §5, "Playing on").
- Master: mix bus → headroom pre-gain → graphic EQ (10 peaking) → 2 parametric peaking → tone (bass lowshelf 120 Hz / mid peaking 1 kHz / treble highshelf 6 kHz) → bass enhancer (parallel path: LP 120 Hz → soft-saturation waveshaper → gain, plus sub lowshelf 50 Hz) → filter FX (LPF/HPF) → stereo width (M/S matrix) → compressor → reverb (generated impulse response, wet/dry) & delay sends → loudness normaliser (slow auto-gain toward −14 LUFS-ish from RMS) → master volume → limiter (DynamicsCompressor threshold = ceiling, ratio 20, attack 1 ms) → safety trim → soft clipper (tanh, never exceeds 0 dBFS) → analyser → destination.
- `decks: { A, B }`, each `Deck = { load(url, { cue, rate }) → Promise, play(), pause(), stop(), position(), duration(), setRate(r), isPlaying(), param(name) /* gain|eqLow|eqMid|eqHigh|hpf|lpf|echo → AudioParam */, element }`.
- `master`: `setVolume(v)`, `setEq({bass,mid,treble})`, `setGraphic([10])`, `setParametric([...])`, `setBassBoost({enabled, amount})`, `setFx(name, {enabled, amount})`, `applySettings(SoundSettings)`, `param('bassPunch')`.
- `meters()` → `{ peakDb, rmsDb, clipping, limiterReductionDb }` (uses `safety.js`; runs the safety monitor ~10×/s and applies its trim).
- `songBus()` → `{ drums: GainNode, carve: [AudioParam, AudioParam] /* low cut, Hz */, level: AudioParam, pump: AudioParam }`: where the drum machine joins and what both decks do under it (before the master, so volume, limiter, recording and casting cover it).
- `resume()` (unlock AudioContext on a user gesture), `beatSync(outDeck, inDeck, outBeat: {bpm, offset}, inBeat: {bpm, offset})` → starts a phase-lock loop nudging the incoming deck's playbackRate (±0.5 %) so beats stay aligned during the overlap; returns `stop()`.

---

## 3. `src/providers/` — discovery + playback adapters (browser)

- `api.js` — `createApi({ base = '', token })` → `{ get(path), put(path, body), post(path, body) }` adding `Authorization: Bearer <token>`.
- `localCatalog.js` — `createLocalCatalog({ api, analyzer })`: `discover` uses `GET /api/library` (cached 60 s), maps tags → genres, scores nothing (selection is the engine's job) but pre-filters by target bpm range ± 15 % and genre overlap when enough tracks exist; tracks without analysis get `estimateFromGenres` + `estimated: true`. `prepare` runs `analyzer.analyze(track)` if not analysed (then `PUT /api/analysis/:id`) and merges bpm/key/energy/structure (with `beatInterval` and `sections`) plus `meter`, `sectionLabels`, `vocalRegions`, `analysisVersion` (`mergeAnalysis`). `needsAnalysis(track)` (common.js): never analysed, or analysed by an older `ANALYSIS_VERSION`.
- `analyzerClient.js` — `createAnalyzer({ api })`: fetches `/api/track/:id`, `decodeAudioData`, downmix + resample to 22050 Hz mono (OfflineAudioContext), posts to module worker `/web/analysis-worker.js` (which imports `/src/analysis/index.js` and calls `analyzeTrack`); one job at a time + a background queue `analyzeLibrary(tracks, { prioritize })` (never-analysed tracks first, then those with an older analysis version).
- `youtubeCatalog.js` — `createYouTubeCatalog({ api })`: `discover` builds queries from `journey.searchQueries` and target genres, calls `GET /api/yt/search?q=&limit=`, tags genres from the query, estimates bpm/energy via `estimateFromGenres`, popularity from server; `prepare` returns the track with estimates.
- `localPerformer.js` — `createLocalPerformer({ engine, api })` implements Performer on the audio engine: track URL `/api/track/:id?token=`; `runTransition` maps `out`/`in` to physical decks, schedules events via `automation.scheduleEvents` at `ctx.currentTime + 0.05`, starts the in-deck at `inCue` with `inRate`, runs `beatSync` during overlap when both tracks are analysed, resets deck params after stop, applies `settle` rate glide. Errors from `<audio>` (`error`, `stalled` > 8 s) → `onError`.
- `youtubePerformer.js` — `createYouTubePerformer({ container })`: loads the IFrame API (`https://www.youtube.com/iframe_api`) once, two players in `container` (the `#yt-players` element inside the YouTube dock, `web/ui/ytDock.js`, which keeps them visible and at least 200×200 while a set plays); `load` = `cueVideoById` + wait for cued state (timeout 15 s); errors 2/5/100/101/150 → reject `UNPLAYABLE`; `runTransition` executes only `gain` events (volume 0..100 at 20 Hz), `play`, `stop`; other params ignored. `capabilities = { tempo: false, eq: false, fx: false }`.

---

## 4. `server/` — Node HTTP + WebSocket (no frameworks)

`server/index.js` (`npm start`): `PORT` (default 4870), binds `0.0.0.0`, prints local + LAN URLs and the pairing code. Data in `data/` (git-ignored): `config.json { musicDir }`, `tokens.json`, `analysis/<id>.json`, `taste.json` (taste profile).

| Route | Auth | Notes |
|---|---|---|
| `GET /` , `/web/*`, `/src/*` | none | static files (correct MIME, no directory traversal) |
| `GET /api/health` | none | `{ ok, version, claude: bool, youtubeApi: bool, tracks, ai: { provider, active, backend?, model? } }` (`ai` from the cached planner status, FREE-AI §2.3; `backend`/`model` only for loopback requests or a valid token); `musicDir` is added only for loopback requests (the path usually contains the OS account name) |
| `GET /api/host-token` | loopback only | `{ token, pairingCode, lanUrls, musicDir }` |
| `POST /api/pair` `{ code }` | none, rate-limited (5 tries / min / IP) | `{ token }` or 401. 20 wrong codes (any address) within 15 min replace the code: that 401 says so, the terminal prints the new code and the host page gets `{ type: 'pairingCode' }` (ARCHITECTURE §4) |
| `POST /api/pairing/regenerate`, `POST /api/tokens/revoke-all` | host token | |
| `GET /api/library` | token | `{ tracks: [Track (with cached analysis merged)], musicDir }`; ready Remix Studio remixes are listed too (`rx-` ids, `Track.remix`, ARCHITECTURE §3) |
| `POST /api/library/path` `{ path }` | host token, loopback | sets music folder, rescans |
| `GET /api/track/:id` | token (header or `?token=`) | file stream with HTTP Range support; `:id` is a library id or an `rx-` remix id (`yt-` ids are 404) |
| `GET /api/artwork/:id` | token or `?token=` | embedded cover art (ID3 APIC / folder.jpg / cover.jpg), 404 otherwise |
| `GET`/`PUT /api/analysis/:id` | token | analysis cache JSON (validated, ≤ 256 KB); ids: 16 hex, `yt-` + 11, `rx-` + 16 hex (PUT only for ids that exist) |
| `/api/remix/*` (runtime, setup, jobs, assets, settings) | host token, loopback | Remix Studio: see [REMIX.md §3](REMIX.md#3-http-routes). 404 when `remix.enabled` is `false` |
| `GET /api/yt/search?q=&limit=` | token | `[{ id, title, artist, album, duration, artwork, popularity }]` — Data API v3 when `YOUTUBE_API_KEY` set, otherwise YouTube Music web search (`WEB_REMIX` client, songs filter `EgWKAQIIAWoMEA4QChADEAQQCRAF`); 1 h in-memory cache |
| `POST /api/plan` `{ moodId, text }` | token | `{ spec: JourneySpec, source: 'local'|'claude' }` from the planner the AI settings select, or `{ spec: null, source: null }` when no AI is available or it failed (the caller then uses the built-in parser) |
| `GET /api/ai` (`?refresh=1` re-probes) | host token, loopback | `{ settings: AiSettings, status: AiStatus, lastPlan: LastPlan|null }` (shapes: FREE-AI §2) |
| `POST /api/ai/settings` `{ provider?, local?: { backend?, model?, ollamaUrl?, lmstudioUrl? } }` | host token, loopback | `{ settings, status }`; 400 `{ error }` on invalid input (URLs must be loopback); saved in `data/config.json` under `ai` |
| `POST /api/ai/test` `{ text? ≤ 1000 }` | host token, loopback | `{ ok, provider, backend?, model?, ms, spec: JourneySpec|null, error? }`; 409 while another test runs |
| `GET /api/taste` | host token, loopback | the taste document (`src/engine/taste.js`, §1) from `data/taste.json`; the empty document when there is none. A file that exists but can't be read (locked, permissions) is a `503` (with `Retry-After`), so the page keeps retrying instead of saving over it; a file that is not valid JSON is renamed to `taste.json.corrupt-<ms>` (kept for the listener) and the empty document is returned |
| `PUT /api/taste` (the whole document, ≤ 2 MB) | host token, loopback | sanitised with `sanitizeTaste` (unknown fields dropped, artist/genre scores recomputed) and written atomically (`server/taste.js`); `{ ok: true, tracks: n, updatedAt }`; 400 when the body is not an object or `tracks` is not an object |
| `GET /ws?role=host|remote|agent&token=` | token (host and agent roles require the host token and a loopback client: 403 otherwise) | WebSocket hub per ARCHITECTURE §4. A bad host token is refused at the upgrade (HTTP 401/403); a missing or invalid remote token completes the handshake and is closed at once with code 4401 (close codes: ARCHITECTURE §4) |

- `server/ws.js` — minimal RFC 6455: handshake, masked client frames, text/close/ping/pong, fragmentation, 64-bit lengths, 1 MB max message.
- `server/hub.js` — routing: remote/agent `command` → host with the id rewritten to `"<connection seq>:<id>"` (client ids are only unique per connection; the `ack` goes back to that client with its own id, with an optional `result` object ≤ 4 KB); host `state` → cache + broadcast to remotes and agents; `hostStatus` on host connect/disconnect; new remote/agent gets `hello`, `hostStatus` and the cached state immediately. Agents (≤ 4) are a separate set: `disconnectRemotes()` leaves them, `closeAll()` closes them, the host gets `{ type: 'agentStatus', count }`.
- `server/mcp.js` (`npm run mcp`) — MCP server over stdio for Claude Desktop / Claude Code (official `@modelcontextprotocol/sdk`): 15 tools, the `sonara://guide/journey-planning` resource and the `dj_set` prompt (FREE-AI §3.5). `server/mcp-link.js` connects lazily to SONARA at `SONARA_URL` (default `http://127.0.0.1:4870`, loopback only, else exit 2): host token from `/api/host-token` (never logged or returned), WebSocket `role=agent`, ack timeout 10 s, reconnect on the next call. `server/mcp-tools.js` — the pure tool table. Logs go to stderr (stdout is JSON-RPC).
- `server/library.js` — recursive scan of `.mp3 .flac .wav .ogg .m4a .aac .opus`; id = first 16 hex of sha1(relative path); ID3v2.3/2.4 parsing (TIT2, TPE1, TALB, TCON, TBPM, TKEY, APIC) for mp3; FLAC Vorbis comments optional; fallback "Artist - Title" from filename; genres from TCON + parent folder name; duration estimate optional (client measures).
- `server/ai.js` — Claude planner using the official SDK: `new Anthropic()`, `client.messages.parse({ model: 'claude-opus-5-5', max_tokens: 16000, output_config: { effort: 'low', format: zodOutputFormat(JourneySpecSchema) }, system, messages })`; check `stop_reason` (refusal → null); clamp/validate; any error or missing credentials → `null`. `claudeAvailable()` → whether `ANTHROPIC_API_KEY` / an `ant auth login` profile exists (best effort: try SDK construction, catch).
- `server/youtube.js` — search + parsing as above.
- `server/remix/` — Remix Studio (docs/REMIX.md): `index.js` `createRemix({ dataDir, library, hub, log, version, config, runtime?, runtimeOptions?, jobOptions? })` → `{ enabled, config, runtime, stems, assets, jobs, init(), start(), setStemCacheGB(gb), close() }`; `runtime.js` `createRemixRuntime(...)` (uv-managed Python, GPU detection, setup with progress/cancel/resume, `createWorkerClient` for `worker.py`); `jobs.js` `createRemixJobs(...)` (persisted FIFO, concurrency 1, stages separate → render → analyse → register, or for `kind: 'vocal-remix'` separate → arrange → render → analyse → register (`VOCAL_REMIX_STAGES`, `VOCAL_REMIX_WEIGHTS`, `JOB_KINDS`), crash recovery); `analyse.js` `createAnalyser(...)` (src/analysis in a worker_thread on PCM from `worker.py pcm`); `stems.js` `createStemCache({ dataDir, capBytes })` (LRU cap); `assets.js` `createRemixAssets(...)` and `rxId(recipeKey)`. Every dependency (spawn, fetch, platform, clock, free memory) is injected, so the tests run without Python. `src/remix/recipes.js` is the pure part (presets, `normalizeStemEdit`, `recipeKey`, `buildStemEditPlan`, `editAnalysis`). Vocal remix (pure, REMIX.md §6): `beats.js` (`STYLES`, `STYLE_IDS`, `fitStyleTempo(style, bpm)`, `styleFits(bpm)`, `beatSupport(analysis)`, `generatePattern({ style, bpm, meter, bars, intensity, seed, section, startBar, lanes })`, `hitTime`), `kit.js` (`kitFor(style)`, `checkRecipe`), `arrange.js` (`sourceGrid`, `hasStrongBeat`, `resolveDrums`, `arrange({ analysis, style, intensity, energy, beatIntensity, length, drums, replaceAllowed })`, `DRUM_MODES`, `LENGTH_IDS`), `mix.js` (`MIX_BLOCKS`, `defaultMix`, `mixSettings`, `mixChain`, `mixFlags`), `vocalRemix.js` (`normalizeVocalRemix`, `vocalRemixKey`, `vocalRemixTitle`, `checkVocalRemix(spec, analysis)`, `targetLoudness`, `buildVocalRemixPlan(spec, analysis)` → RenderPlan for `worker.py render`, `vocalRemixAnalysis`, `VOCAL_REMIX_DEFAULTS`, `VOCAL_REMIX_ERRORS`, `MAX_PLAN_SECONDS`; `server/remix/jobs.js` `boundedAnalysis(analysis, seconds)` bounds a stored analysis by the real source before planning). `POST /api/remix` takes `kind: 'vocal-remix'` (REMIX.md §3).
- `server/library.js` virtual entries: `registerVirtual(id, { file, mime, track, artworkOf })`, `unregisterVirtual(id)`, `isScanned(id)`: remixes are listed and streamed like scanned files without living in the music folder. `server/analysis-store.js` exports `RX_ID_RE` and `remove(id)`.
- Analysis v2: `server/analysis-store.js` `AnalysisSchema` accepts the optional `meter`, `drift`, `sectionLabels` (≤ 512),
  `vocalRegions` (≤ 2000) and `version`; `trackFieldsFromAnalysis` adds `structure.beatInterval`, `structure.sections`,
  `meter`, `meterConfidence`, `sectionLabels`, `vocalRegions`, `analysisVersion`; `mergeStoredAnalysis(previous, next)`
  keeps stored `vocalRegions` on a re-analysis PUT. `server/remix/analyse.js` `createAnalyser({ timeoutMs, createWorker })`
  → `{ analyse(samples, sampleRate, { vocals?, signal? }), vocalRegions(samples, sampleRate, { signal? }), running }`
  (worker_thread; errors carry `code` `timeout` | `aborted` | `analysis`; the sample buffers are transferred) and
  `readPcm(file, { remove })`. `createRemixJobs` takes an injectable `analyser`.
- `server/auth.js` — host token (random, regenerated each start), pairing code (6 digits), remote tokens persisted, constant-time compare, rate limiter.

---

## 6. YouTube capture mode (added after the first build)

Goal: full DJ mixing (beatmatching, EQ, effects, analysis) on YouTube Music by **capturing two YouTube Music tabs live**
as Deck A and Deck B. Nothing is downloaded or saved; audio is processed in real time for the listener only.
Provider id `youtube-capture`, capabilities `{ tempo: true, eq: true, fx: true }`. Requires Chrome + the SONARA
Capture extension; YouTube Premium recommended (ads inside a deck are detected and handled, but break the flow).

### `extension/` — "SONARA Capture" Chrome extension (MV3). Replaces the old auto-DJ extension (move that to `extension/legacy/`).
- **Deck agent** (content script, MAIN world, `https://music.youtube.com/*`): controls the page's player (`#movie_player` API: `loadVideoById`, `pauseVideo`, `playVideo`, `seekTo`, `getVideoData`; and the `<video>` element for `playbackRate` with `preservesPitch`), reports `{ deck, videoId, position, duration, playing, ad, rate }` ~10×/s and on events, reports errors (unavailable video, ad started/ended). Communicates with an isolated-world content script via `window.postMessage`, which talks to the service worker via `chrome.runtime`.
- **Service worker**: opens/finds the two deck tabs (pinned, titled "SONARA Deck A/B"), keeps a registry `deck → tabId`, relays commands/reports between the SONARA page and deck tabs, and provides capture stream ids via `chrome.tabCapture.getMediaStreamId({ targetTabId, consumerTabId })`. If Chrome requires a user gesture/invocation for capture, the SONARA page shows a "Connect decks" button that triggers it through the extension (document the exact flow you verified against Chrome's docs).
- **Page bridge** (content script on `http://localhost/*` and `http://127.0.0.1/*`, any port): relays `window.postMessage({ source: 'sonara-page', ... })` ⇄ service worker, and announces `{ source: 'sonara-ext', type: 'ready', version }` so the page can detect the extension.
- Message API (page → extension): `openDecks`, `captureDeck { deck }` → `{ streamId }`, `deck { deck, cmd: 'load'|'play'|'pause'|'seek'|'rate'|'mute', args }`; extension → page: `deckState`, `deckError`, `decksClosed`.
- **As built** (the authoritative client is `src/providers/captureBridge.js`; extension details in `extension/README.md`):
  - Envelope: page → extension `{ source: 'sonara-page', id, type, ... }`; extension → page `{ source: 'sonara-ext', type, ... }`, requests answered by `{ type: 'response', id, ok, result | error: { code, message } }`.
  - Extra requests: `hello` (detection; answered by `ready { version }`), `status` → `{ version, paired, decks: { A|B: { open, tabId, ready, invoked, captured, waitingForGesture } } }` (an unpaired page gets `paired: false` and no deck details), `focusDeck { deck }`, `closeDecks`.
  - **Capture needs one user invocation per deck tab** (Chrome's tabCapture rule): toolbar icon click, **Alt+Shift+S** or the "Connect as SONARA deck" context-menu item *while that deck tab is in front*. `captureDeck { deck, focus }` brings the tab forward, emits `captureNeeded { deck, tabId, message }` and stays pending (up to 180 s; page timeout 185 s) until the user invokes it (`deckInvoked { deck }`), then resolves `{ streamId, deck, via }`. Stream ids are single-use and short-lived; the bridge's `getDeckStream(deck)` turns one into a `MediaStream` (`getUserMedia({ audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId } } })`, one retry with a fresh id) and shares concurrent calls.
  - **Pairing**: the first local page origin that sends `openDecks` owns the decks for the browser session. Every deck request from another origin fails with `NOT_PAIRED` (and gets no deck events); invoking the extension while another SONARA page is in front re-pairs it and emits `paired { origin }` to that page.
  - Events: `ready { version, reconnected }`, `gone` (extension reloaded/removed; the bridge emits `disconnected` and fails pending requests with `EXTENSION_UNAVAILABLE`), `deckState { deck, videoId, position, duration, playing, ad, rate, ended, loading, ... }` (~10/s), `deckReady { deck }`, `decksClosed { decks, reason }`, `paired`, and `deckError { deck, code, message, fatal }` with codes `unavailable`, `playback_error`, `load_timeout`, `unexpected_video`, `paused_externally`, `autoplay_blocked`, `rate_reset`, `agent_error`, `navigated_away`, `deck_disconnected` (deck tab stopped answering) and `deck_lost` (it did not come back; the tab is reloaded after ~10 s). The bridge adds `streamEnded { deck, reason? }` when a captured track ends (tab closed, capture stopped) or with `reason: 'navigated_away'` (it stops a capture whose tab left YouTube Music).
  - Request error codes: `BAD_REQUEST`, `UNKNOWN_DECK`, `DECK_NOT_OPEN`, `DECK_NOT_READY`, `DECK_CLOSED`, `DECK_DISCONNECTED`, `NEEDS_GESTURE`, `ALREADY_CAPTURED`, `CAPTURE_FAILED`, `CAPTURE_TIMEOUT`, `SUPERSEDED`, `TIMEOUT`, `EXTENSION_RESTARTED`, `EXTENSION_UNAVAILABLE`, `NOT_PAIRED`, `INTERNAL`; bridge-side `EXTENSION_NOT_FOUND`, `NO_MEDIA_DEVICES`, `GET_USER_MEDIA_FAILED`, `DISPOSED`. `load`/`play` failures from the deck agent: `UNAVAILABLE`, `LOAD_TIMEOUT`, `AUTOPLAY_BLOCKED`, `PLAYER_NOT_FOUND`, `PLAY_FAILED`, `PLAYBACK_ERROR`, `UNEXPECTED_VIDEO`, `PAUSED_EXTERNALLY`, `ENDED`, `SUPERSEDED`. `load` takes `{ videoId, startSeconds, autoplay, timeoutMs? }` and may wait through an ad; `rate` takes `{ rate, preservesPitch }`.

### SONARA side
- `src/providers/captureBridge.js` — page-side client for the message API above (request/response with ids + timeouts, events).
- `src/providers/capturePerformer.js` — Performer: each deck's audio = `getUserMedia({ audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId } } })` → `MediaStreamAudioSourceNode` attached to the audio engine deck (`deck.attachStream(stream)`; the engine's deck chain must accept a stream source as well as `<audio>`). Transport/rate/seek via the bridge; `position()` from deck reports extrapolated with the local clock. Tempo matching via `playbackRate` (+ `preservesPitch`) on the deck tab's video. Ads: when a deck shows an ad, never transition into it; if the live deck hits an ad, duck it and start the prepared next deck.
- `src/providers/captureCatalog.js` — discovery = the YouTube search (reuse `youtubeCatalog`); `prepare(track)` = **pre-listen analysis**: on the idle deck, load the track muted (its captured audio is routed only to a recorder, never to the mix), play it at **2× with preservesPitch = false**, record the captured mono audio. **Correction (as built):** at 2× without pitch correction, recorded sample *n* holds the track at time 2*n* / recordRate, i.e. the recording is the track sampled at **half** the record rate: call `analyzeTrack(samples, recordRate / 2)` (`2 * recordRate` would report 4× the BPM and a quarter of the duration; covered by a real-analysis test). Full pass when time allows (track ≤ 130 s, or the live track has ≥ duration/2 + 20 s left); otherwise a partial pass (first 60 s + last 60 s) with `structure.partial = true`, `structure.windows`, `analysisPartial = true` (kept for the session only; full results cached via `PUT /api/analysis/yt-<videoId>`). Restart if an ad interrupts (≤ 3 times). Silence, repeated ads or analyser failure → genre estimates (track stays playable). The deck is left paused on that video at rate 1, so `performer.load` only seeks (no second load, no second ad). Progress (as built): `catalog.onProgress(fn)` emits `queued` when a pre-listen is requested, `loading` (0.02), `recording` (0.05..0.9, following the deck's track position through the windows, at 2× speed), `analysing` (0.9..1) and `done` (also after a failure or cancel); `catalog.progress()` still returns the current step.
- Audio engine (as built): `deck.attachStream(stream, { transport? })` / `deck.detachStream()` (the bridge owns and stops the tracks), `deck.onStreamEnded(fn)`, `deck.sourceType()`, `deck.setMuted(bool)` / `isMuted()` (a mute gate after the recorder tap that `reset()`/automation never reopen; the pre-listen mutes the idle deck with it), recorder tap `deck.record({ seconds, signal, timeoutMs }) → Promise<Float32Array>` (`.sampleRate` set; taps before mute/EQ/fader; AudioWorklet `/src/audio/recorder-worklet.js` preferred, ScriptProcessor fallback; rejects `ABORTED`/`STREAM_ENDED`/`RECORD_TIMEOUT`/`RECORDER_UNAVAILABLE`/`DISPOSED` with `err.partial`).
- Performer extras: `connect({ decks })`, `ensureStream(deck)`, `onStatus(fn)`/`status()` (`{ A, B, extension, connected: { A, B }, message }`), `idleDeck()`, `liveDeck()`, `timeLeft()`, `claimPrelisten(deck)`. A `load()` or `stop()` on a deck that is pre-listening cancels the pre-listen (`ABORTED`), pauses the 2× tab and only then unmutes the deck. Ads: a transition into a deck showing an ad waits up to 90 s, then rejects `AD`; an ad starting on the incoming deck mid-transition aborts it with `AD` (outgoing deck stays live). Stream ended → `onError(deck, { code: 'STREAM_ENDED' })` for an audible deck and an automatic re-capture request.
- `DJSession` (as built): prepare/load failures whose code is a *setup* problem (`SETUP_ERROR_CODES`: `NOT_PAIRED`, `EXTENSION_NOT_FOUND`, `EXTENSION_UNAVAILABLE`, `STREAM_ENDED`, `DECK_LOST`, `CAPTURE_TIMEOUT`, …) never mark the track unplayable: the session shows the message as its status and retries after 3 s. Cancelled work (`ABORTED`, `SUPERSEDED*`) is ignored. A transition rejected with `AD` while the outgoing track still plays is postponed (next bar line ≥ 8 s later) instead of hard-switching into the ad.
- Server: the analysis cache accepts `yt-<11-char videoId>` ids as well as library track ids.
- Source switch in the Start view gets a third option "YouTube Music (full mixing)" with a setup panel: extension detected? decks open? capture connected? Clear steps when something is missing. As built (`web/captureSetup.js` + `web/ui/captureSetupPanel.js`): steps extension → pair → decks → connect → ready; "Connect decks" captures A then B one at a time; START (desktop and phone) is refused with the blocking reason until both decks are connected.

### Output device picker
- Audio engine `setOutputDevice(deviceId)` using `AudioContext.setSinkId` (fallback: route the master through a `MediaStreamAudioDestinationNode` into an `<audio>` element with `setSinkId`); `listOutputDevices()` via `enumerateDevices()` (offer a "Show device names" button that asks for microphone permission once, then stops the track, when labels are empty).
- Settings view: output picker, remembered in `localStorage` (`sonara.output`), re-applied on start; falls back to default with a notice if the device is gone.
- DJState gains `output: { deviceId, label }`. Protocol gains `setOutput { deviceId }` (desktop-only is fine; the phone may ignore it).
- As built: `engine.setOutputDevice(id) → { deviceId, label, path: 'context'|'element'|'default' }` (calls serialised; on failure rejects `OutputDeviceError` with `DEVICE_NOT_FOUND`/`PERMISSION_DENIED`/`SINK_UNSUPPORTED`/`SINK_FAILED`/`PLAYBACK_BLOCKED`/`DISPOSED` and keeps the previous routing), `listOutputDevices()` (system default first with id `''`), `requestDeviceLabels()`, `outputDevice()`, `outputCapabilities()`. The fallback-to-default-with-notice and the `devicechange` follow-up live in `web/output.js` (`createOutputManager`), not in the engine.

## 5. `web/` — desktop app (the host)

`web/index.html`, `web/styles/*.css` (design system: see docs/DESIGN.md), `web/app.js` (bootstrap + host controller), `web/ui/*.js` (views), `web/analysis-worker.js`.

Host controller: gets the host token, opens `ws ?role=host`, builds `engine` + catalogs + performers + `DJSession`, persists `SoundSettings` and custom profiles in `localStorage` (`sonara.sound`, `sonara.profiles`), handles every protocol command from phones and from its own UI through **one** `dispatch(cmd, args)` function, broadcasts DJState (session state + sound state + meters) on change and ≥ 1×/s while playing.

Views (premium, minimal, dark): **Start** (16 mood tiles, "Describe a vibe" box, source switch Your music / YouTube Music, intensity, big START); **Live** (large artwork, track/artist, mood, session time, energy meter + journey curve, upcoming-transition card in plain words with a compact purple "listening ahead" progress line from DJState.next: "Analysing next track… 45%" / "Estimated from genre" / "Ready: 126 BPM · 8A", upcoming tracks, big Stop, Pause, Skip, Like / Dislike / Never play (pressed state from DJState.current.liked; keyboard L = like, D = dislike + skip; a second press undoes), volume); **Sound** drawer (profiles + save custom, bass/mid/treble, bass boost + intensity, 10-band graphic, 2 parametric bands, effects with amounts, output meter with clipping/limiter indicator) — disabled with a one-line explanation in YouTube mode; **Settings** (music folder, library/analysis progress, Claude status, phone pairing code + "Forget paired phones"). No control without a working implementation.

## 7. Visual identity (applies to web/, mobile/, extension/ and site/)

Black and purple. Background `#000000` / surfaces `#0b0b10`, `#12121a`; borders `#1f1f2b`; text `#f5f3ff`, muted `#a1a1b5`.
Purple accent scale: `#c4b5fd` (light), `#a78bfa`, `#8b5cf6` (primary), `#7c3aed`, `#6d28d9` (deep). Accent gradient
`linear-gradient(135deg, #a855f7, #6d28d9)`. Glow: `0 0 40px rgba(139, 92, 246, .35)`. No magenta/pink accents. Mood
tiles may keep their own hue but rendered dark with a purple-leaning tint. Wordmark: "SONARA" in wide-tracked caps.