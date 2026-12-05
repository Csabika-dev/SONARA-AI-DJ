# SONARA for YouTube Music: design

A standalone browser extension for Chrome 121+ and Firefox 140+. It turns `music.youtube.com` into an autonomous DJ
that mixes like a real one: two decks, tempo matching without pitch change, beatmatching with phase lock,
phrase-aligned transitions, EQ bass swaps, filter sweeps, echo out, harmonic mixing, energy journeys per mood,
and taste learned from the user's playlists, Liked songs, pasted playlist links, artists, skips and likes.

The extension needs no local server and no Claude backend. The DJ brain is the existing `src/engine/DJSession`
(read-only, bundled in), and the analysis is the existing `src/analysis/analyzeTrack` (read-only, bundled in).

Binding references: `docs/ARCHITECTURE.md` (Track shape, analysis output, transition styles) and
`docs/CONTRACTS.md` §1 (DJSession, Catalog, Performer) and §7 (visual identity).

---

## 1. What the research proved, and the decision

| Finding (Chromium, 2026-12-04) | Consequence |
|---|---|
| The music.youtube.com CSP has no `frame-src`/`child-src`/`default-src`. `youtube.com/embed/<id>` iframes created with `createElement` load and play inside the page (12/12 song ids, 3/3 OMV label videos, nocookie 4/4). No error 150/101/152/153. | Embed iframes inside YT Music are viable decks. |
| Inside the embed realm, `createMediaElementSource(video)` works on the MSE `<video>` and produces real signal. `playbackRate` with `preservesPitch=true` holds and the player does not undo it. `loadVideoById`/`cueVideoById` keep the same `<video>` element (the graph survives) but reset `playbackRate` to 1. | Full Web Audio per deck: EQ, filters, echo, limiter, tempo. Re-apply the rate after every load. |
| At 2x with `preservesPitch=false`, playback runs at 1.999x with no stalls. A ScriptProcessor tap records real audio. | Pre-listen analysis at 2x is valid: `analyzeTrack(samples, 2 * recordRate)`. |
| The YT Music main player (`#movie_player`) plays pre-roll ads in the same `<video>` and resets the rate to 1 on every media reload without a `ratechange` event. It auto-advances its own queue, and its UI does not follow `loadVideoById`. | Using the main player as Deck A means fighting ads, the queue and the UI. |
| Blob AudioWorklets fail (CSP `script-src` has no `blob:`). Both pages enforce `require-trusted-types-for 'script'`. | Use ScriptProcessor for taps. MAIN-world code never assigns strings to TT sinks (`innerHTML`, `script.src` from strings, etc.). |
| The IFrame API `setPlaybackRate` only supports discrete rates. | Tempo is set on `video.playbackRate` from a script injected into the embed frame. |
| Opening an embed as a top-level page gives error 153. | Decks are always iframes inside music.youtube.com. |

**Decision: both decks are embed iframes. The YT Music player is only the host.**
Deck A and Deck B are two `https://www.youtube.com/embed/<id>` iframes inside the SONARA panel on
music.youtube.com. One deck-agent script, injected into both frames, controls each frame's `<video>` and owns that
deck's audio graph. The two decks are identical, which means one code path, no ad or queue fights on Deck A, and the
same tempo and FX abilities on both decks. YT Music itself supplies the origin (so the embeds work), the
`youtubei` endpoints for search, playlists and library (same-origin, with the user's cookies), and the familiar page
around the panel. While SONARA runs, the host player is kept paused.

Why `www.youtube.com/embed` and not `youtube-nocookie`: `www.youtube.com` is same-site with
`music.youtube.com` (site = `youtube.com`). The embed therefore gets the user's first-party cookies (signed in,
Premium, fewer or no ads) in Chrome, and in Firefox it is not partitioned by Total Cookie Protection, which partitions
by top-level site. `youtube-nocookie.com` is the fallback host when an embed reports error 152/153 (setting
`useNocookie` in storage, toggled automatically after 2 such errors in a row).

Fallback if embeds stop working entirely (YouTube starts refusing to embed in this origin): the design keeps
the deck agent generic over "a `<video>` plus a player object". A future `hostDeck` could drive `#movie_player` with
the same protocol, but it is **not in v1**. In v1, embed errors 2/5/100/101/150 make the track `UNPLAYABLE` and the
session moves on (CONTRACTS §1 recovery).

---

## 2. Runtime topology

```
music.youtube.com tab
├── MAIN world: content/ytm-main.js  (bundle of src/app/*, src/ytm/*, src/taste/*, src/catalog/*, src/performer/*, src/ui/*)
│     DJSession (src/engine) ── catalog adapter ── YTM API client (fetch /youtubei/v1/*, SAPISIDHASH)
│                └──────────── performer adapter ── deck controller ── postMessage ──┐
│     UI panel (closed shadow root) with the two deck iframes and the analyzer frame  │
│     storage client ── window.postMessage ──┐                                         │
├── ISOLATED world: content/ytm-bridge.js     │  chrome.storage.local, runtime messages │
│                                             ▼                                         │
├── iframe https://www.youtube.com/embed/<id>#sonara=<secret>&deck=A  ◄─────────────────┤
│     MAIN world: content/deck-agent.js  (video control + per-deck AudioContext graph + recorder + heartbeat)
├── iframe https://www.youtube.com/embed/<id>#sonara=<secret>&deck=B  ◄─────────────────┘
│     MAIN world: content/deck-agent.js
└── iframe chrome-extension://<id>/analyzer.html#sonara=<secret>  (moz-extension:// in Firefox)
      analyzer-frame.js → Worker(analyzer-worker.js) → analyzeTrack
background.js (Chrome service worker / Firefox event page): toolbar click → toggle panel, onboarding, permission check
```

Why an analyzer frame: `analyzeTrack` on a full track takes seconds of CPU. The YT Music page and the same-site
embeds share one renderer main thread in Chrome, so running it there would stutter both decks. A page Worker cannot
be created from `blob:` (CSP) or from the extension origin (workers must be same-origin). A web-accessible extension
page in a hidden iframe runs in the extension process, can create a Worker from its own origin, and receives the
samples by `postMessage` with a transferable buffer. This works in Chrome and Firefox.

---

## 3. File layout (all owned by this workflow)

```
extension-ytm/
  DESIGN.md                      this file
  README.md                      install (Chrome, Firefox), Desktop folder update, troubleshooting      [B4]
  build.mjs                      esbuild → dist/chrome + dist/firefox                                    [B4]
  scripts/export-desktop.mjs     copies dist + zips to %USERPROFILE%\Desktop\SONARA for YouTube Music    [B4]
  manifest/base.json             shared manifest fields                                                  [B4]
  manifest/chrome.json           Chrome overrides (background.service_worker, minimum_chrome_version)    [B4]
  manifest/firefox.json          Firefox overrides (background.scripts, browser_specific_settings)      [B4]
  icons/icon-16.png, icon-32.png, icon-48.png, icon-128.png, icon.svg                                     [B4]
  fixtures/                      trimmed youtubei responses for tests (playlist.json, playlist-cont.json,
                                 next.json, next-cont.json, search.json, library.json, home.json)        [B2]
  src/
    shared/
      protocol.js                message types, envelope build/validate, secret generation               [B1]
      clock.js                   epoch ⇄ AudioContext time mapping                                       [B1]
      env.js                     `ext` = globalThis.browser ?? globalThis.chrome; feature checks         [B4]
    deck/                        runs INSIDE the embed iframe
      agent.js                   deck agent entry: handshake, command dispatch, reports, heartbeat       [B1]
      graph.js                   per-deck AudioContext graph                                             [B1]
      recorder.js                ScriptProcessor tap + 2x pre-listen capture + decimation                [B1]
      video.js                   find/watch the <video>, rate enforcement, ad detection, player calls   [B1]
      overlay.js                 "Tap to connect" overlay when the AudioContext is blocked               [B1]
    performer/                   runs in the YT Music MAIN world
      deckController.js          owns both iframes, request/response, position extrapolation           [B1]
      beatSync.js                pure phase/rate math                                                    [B1]
      planSplit.js               pure: TransitionPlan → per-deck absolute event lists                   [B1]
      performer.js               Performer adapter (CONTRACTS §1)                                        [B1]
      prelisten.js               pre-listen orchestration on the idle deck; partial-pass merge          [B1]
      hostPlayer.js              keep the YT Music player paused while SONARA runs                       [B1]
    analyzer/
      analyzer.html              web-accessible page (no inline script)                                  [B1]
      analyzer-frame.js          receives samples, runs the worker, replies                              [B1]
      analyzer-worker.js         classic worker: imports src/analysis (bundled), calls analyzeTrack     [B1]
    ytm/
      innertube.js               request builder: context, headers, SAPISIDHASH auth                    [B2]
      parsers.js                 pure parsers for search/browse/next/continuations/library              [B2]
      api.js                     YTM API client                                                          [B2]
      urls.js                    pure: parse pasted playlist/album/watch URLs                           [B2]
    taste/
      taste.js                   taste model (pure core + persistence hooks)                            [B2]
    catalog/
      catalog.js                 Catalog adapter                                                         [B2]
      pool.js                    pure: build, filter and rank the candidate pool                        [B2]
      analysisCache.js           analysis cache over the storage client                                  [B2]
    storage/
      client.js                  MAIN-world storage client (sync mirror + async get/set)                [B2]
      bridge.js                  ISOLATED-world bridge (window.postMessage ⇄ chrome.storage.local)      [B2]
    ui/
      h.js                       Trusted-Types-safe DOM builder                                          [B3]
      styles.js                  CSS string for the shadow root (§7 tokens)                              [B3]
      launcher.js                floating launcher button                                                [B3]
      panel.js                   panel shell, tabs, status line, deck dock                              [B3]
      mixTab.js, musicTab.js, soundTab.js                                                                [B3]
      format.js                  pure: plain-language strings, tempo %, time                           [B3]
    app/
      main.js                    MAIN-world entry (bundled to content/ytm-main.js): wiring + dispatch   [B3]
      controller.js              createApp(): builds everything, one dispatch(cmd,args), state merge    [B3]
      settings.js                pure: defaults + clamp for source, sound, UI settings                 [B3]
    background.js                toolbar toggle, onboarding page, permission check                      [B4]
    pages/welcome.html, welcome.js   first-run page with "Grant access" (Firefox host permissions)     [B4]
  dist/                          build output (git-ignored): dist/chrome, dist/firefox, *.zip
test/
  ytm-protocol.test.js, ytm-beatsync.test.js, ytm-plansplit.test.js, ytm-prelisten.test.js,
  ytm-performer.test.js                                                                                [B1]
  ytm-parsers.test.js, ytm-auth.test.js, ytm-urls.test.js, ytm-taste.test.js, ytm-pool.test.js,
  ytm-catalog.test.js, ytm-storage.test.js                                                             [B2]
  ytm-ui-format.test.js, ytm-controller.test.js, ytm-settings.test.js                                  [B3]
  ytm-build.test.js, ytm-manifest.test.js                                                              [B4]
```

Bundle entry points (`build.mjs`, esbuild, `format: 'iife'`, `target: ['chrome121','firefox128']`, no minify in dev,
`--prod` minifies, sourcemaps `linked` in dev):

| Entry | Output in each dist | World / context |
|---|---|---|
| `src/app/main.js` | `content/ytm-main.js` | MAIN, `https://music.youtube.com/*`, `document_idle` |
| `src/storage/bridge.js` | `content/ytm-bridge.js` | ISOLATED, `https://music.youtube.com/*`, `document_start` |
| `src/deck/agent.js` | `content/deck-agent.js` | MAIN, `all_frames`, `https://www.youtube.com/embed/*`, `https://www.youtube-nocookie.com/embed/*`, `document_start` |
| `src/analyzer/analyzer-frame.js` | `analyzer/analyzer-frame.js` | extension page |
| `src/analyzer/analyzer-worker.js` | `analyzer/analyzer-worker.js` | worker (classic) |
| `src/background.js` | `background.js` | SW (Chrome) / event page (Firefox) |
| `src/pages/welcome.js` | `pages/welcome.js` | extension page |

Copied as-is: `analyzer/analyzer.html`, `pages/welcome.html`, `icons/*`. The manifest is `base.json` deep-merged with
`chrome.json` or `firefox.json`, with `version` from `base.json` (release builds override it with `--version=`,
see docs/FIREFOX-SIGNING.md).

Imports from the main project (read-only; esbuild follows relative paths such as `../../../src/engine/session.js`):
- `src/engine/session.js` (`DJSession`), `moods.js` (`MOODS`, `getMood`, `estimateFromGenres`), `tempo.js`
  (`matchRate`, `foldBpm`, `bpmDiff`), `transitions.js` (`describeTransition`, `beatLength`), `camelot.js`.
- `src/analysis/index.js` (`analyzeTrack`): only in `analyzer-worker.js`.
- `src/audio/automation.js` (`scheduleEvents`, `equalPowerGains`), `src/audio/profiles.js` (`defaultSound`,
  `clampSettings`, `headroomDb`): pure helpers, used in the deck agent.
- `src/providers/common.js` (`mergeAnalysis`, `unplayable`, `normalizeGenres`, `withTimeout`, `createListeners`)
  and `src/providers/youtubeCatalog.js` (`buildQueries`, `genresInText`).
Nothing under `src/`, `web/`, `server/`, `extension/` or `site/` is modified.

### Manifest (merged result)

```jsonc
// base.json
{ "manifest_version": 3, "name": "SONARA for YouTube Music", "version": "0.2.0",
  "description": "An autonomous DJ for YouTube Music: beatmatched, tempo-matched, phrase-aligned mixes.",
  "icons": { "16": "icons/icon-16.png", "32": "icons/icon-32.png", "48": "icons/icon-48.png", "128": "icons/icon-128.png" },
  "permissions": ["storage", "unlimitedStorage"],
  "host_permissions": ["https://music.youtube.com/*", "https://www.youtube.com/embed/*", "https://www.youtube-nocookie.com/embed/*"],
  "action": { "default_title": "SONARA", "default_icon": { "16": "icons/icon-16.png", "32": "icons/icon-32.png" } },
  "content_scripts": [
    { "matches": ["https://music.youtube.com/*"], "js": ["content/ytm-bridge.js"], "run_at": "document_start" },
    { "matches": ["https://music.youtube.com/*"], "js": ["content/ytm-main.js"], "world": "MAIN", "run_at": "document_idle" },
    { "matches": ["https://www.youtube.com/embed/*", "https://www.youtube-nocookie.com/embed/*"],
      "js": ["content/deck-agent.js"], "world": "MAIN", "all_frames": true, "run_at": "document_start" } ],
  "web_accessible_resources": [{ "resources": ["analyzer/*"], "matches": ["https://music.youtube.com/*"] }] }
// chrome.json
{ "minimum_chrome_version": "121", "background": { "service_worker": "background.js" } }
// firefox.json
{ "background": { "scripts": ["background.js"] },
  "browser_specific_settings": { "gecko": { "id": "sonara-ytm@sonara-ai-dj", "strict_min_version": "140.0",
    "data_collection_permissions": { "required": ["none"] } } } }
```

`strict_min_version` 140 (current ESR) covers MAIN-world scripts (128+) and silences the `data_collection_permissions`
lint warnings. The gecko id is stable so every AMO-signed (unlisted) version updates the same add-on and keeps its
storage; `data_collection_permissions` is required by AMO for new add-ons. The deck agent only acts when the frame's `location.hash` carries `sonara=` **and** `window.top !== window`;
in every other embed (on other sites) it does nothing.

---

## 4. Messaging protocol (`src/shared/protocol.js`)

Envelope, every direction: `{ sonara: 1, secret, kind: 'cmd'|'res'|'evt', id?, type, deck?, payload }`.

```js
export const PROTOCOL = 1;
export const YTM_ORIGIN = 'https://music.youtube.com';
export const EMBED_ORIGINS = ['https://www.youtube.com', 'https://www.youtube-nocookie.com'];
export function makeSecret() → string                        // 32 hex chars from crypto.getRandomValues
export function envelope(secret, kind, type, payload, { id, deck } = {}) → object
export function validate(data, { secret, kinds, types }) → object | null   // shape + secret + known type, else null
export function readHashParams(hash) → { secret, deck } | null             // '#sonara=<32hex>&deck=A|B'
export function isAllowedOrigin(origin, allowed) → boolean
export const CMD = { HELLO, LOAD, CUE, PLAY, PAUSE, STOP, SEEK, RATE, AUTOMATE, CANCEL_AUTOMATION, SET_PARAM,
                     SET_SOUND, SET_VOLUME, BEATSYNC_NUDGE, PRELISTEN, PRELISTEN_ABORT, RESUME_AUDIO };
export const EVT = { READY, STATE, HEARTBEAT, ENDED, ERROR, AD, AUDIO_BLOCKED, AUDIO_OK, GRAPH_SILENT, PRELISTEN_PROGRESS };
```

Rules:
1. **Controller → deck frame:** `iframe.contentWindow.postMessage(env, iframeOrigin)`. The iframe origin is
   `new URL(iframe.src).origin`, never `'*'`.
2. **Deck frame → controller:** `parent.postMessage(env, 'https://music.youtube.com')`. The agent accepts only
   `e.source === window.parent && e.origin === YTM_ORIGIN && validate(...)`.
3. The controller accepts only `e.source === iframe.contentWindow && EMBED_ORIGINS.includes(e.origin) && validate(...)`
   and maps the source window to the deck. It never trusts `payload.deck`.
4. **Session secret:** `makeSecret()` at app start, placed in each iframe URL hash (`#sonara=<secret>&deck=A`).
   The agent reads the hash at `document_start`, before YouTube scripts run, stores it in a closure, and ignores
   envelopes without it. A new secret per page load.
5. **MAIN ⇄ ISOLATED (same window):** `window.postMessage(env, location.origin)`. Both sides check
   `e.source === window` and `data.sonara === 1`. The bridge creates the bridge secret and sends it in its first
   `bridge-hello` event. MAIN accepts that one hello (first wins), then requires the secret on all later
   messages. The bridge answers only requests carrying it.
6. **Analyzer frame:** URL `ext.runtime.getURL('analyzer/analyzer.html') + '#sonara=<secret>'` (the bridge passes the
   base URL in `bridge-hello`). Accepts only `e.origin === YTM_ORIGIN`. The controller accepts only
   `e.origin === new URL(analyzerUrl).origin`.
7. Requests (`kind:'cmd'` with `id`) get exactly one `res` `{ id, ok, error?, payload? }`. The controller times out
   after 15 s (`load`), 5 s (others) or `durationSec/2 + 30 s` (`prelisten`).

Deck agent events (`kind:'evt'`):
- `ready { videoId, hasVideo, audio: 'running'|'suspended'|'none', rate, preservesPitch }`
- `state { videoId, pos, dur, playing, rate, ad, epochMs, buffering }`, sent at 10 Hz while playing and on every
  media event. `pos` is `video.currentTime` sampled at `epochMs` (`performance.timeOrigin + performance.now()`).
- `heartbeat { epochMs }` from the deck's ScriptProcessor callback (~each 4096 frames ≈ 85 ms at 48 kHz, sent at most
  every 200 ms). This runs while the tab is hidden, when timers are throttled to 1 Hz.
- `ended {}`, `error { code /* YT code or 'MEDIA' | 'STALLED' */, message }`, `ad { showing }`,
  `audio-blocked {}` / `audio-ok {}`, `graph-silent {}`, `prelisten-progress { fraction }`.

---

## 5. Deck agent (inside each embed iframe), files `src/deck/*`

### `video.js`
```js
export function findVideo(doc = document) → HTMLVideoElement | null       // '#movie_player video' or 'video'
export function watchVideo(onVideo, doc = document) → () => void          // MutationObserver; calls onVideo(el) for every NEW element (WeakSet guard)
export function player(doc = document) → object | null                    // #movie_player (has loadVideoById, cueVideoById, playVideo, pauseVideo, seekTo, unMute, setVolume, getPlayerState)
export function createRateKeeper(video, { getRate, getPreserve }) → { apply(), dispose() }
   // sets preservesPitch, defaultPlaybackRate and playbackRate; re-applies on loadstart, loadedmetadata, playing, ratechange and a 250 ms check (reads video.playbackRate, never player.getPlaybackRate())
export function isAdShowing(doc = document) → boolean                     // #movie_player.ad-showing | .ad-interrupting
export function ensureAudible(video, p) → void                            // muted=false, volume=1, p.unMute(), p.setVolume(100)
```
Tempo: `preservesPitch = true` always, except during pre-listen (`false`). Rates are clamped to
[0.5, 2.0] in the agent. Musical clamping to ±8 % is the engine's job (`matchRate`).

### `graph.js`
One AudioContext per deck (in the frame), created on the first `RESUME_AUDIO` or `LOAD` command (which follows the
user's Start click). `createMediaElementSource` runs exactly once per `<video>` (WeakMap video → graph).

```
video ─► source ─► trim ─► eqLow (lowshelf 200 Hz) ─► eqMid (peaking 1 kHz, Q 0.7) ─► eqHigh (highshelf 3.5 kHz)
      ─► hpf (highpass, 20 Hz idle) ─► lpf (lowpass, 20 kHz idle) ─► fader ─┬─► toneBass (lowshelf 120 Hz)
                                                                       │    ─► toneMid (peaking 1 kHz) ─► toneTreble (highshelf 6 kHz)
                                     echoSend ◄── (post-filter, pre-fader)   ─► bassBoost (parallel: LP 120 Hz → tanh shaper → gain; + sub lowshelf 50 Hz)
                                     └► delay (3/4 beat, feedback 0.45, LP 3 kHz in loop) ─► echoReturn ─► (joins at fader input)
                                                                            ─► fxFilter (user "filter" effect) ─► reverb (short generated IR, wet/dry)
                                                                            ─► headroom (profiles.headroomDb) ─► volume
                                                                            ─► limiter (DynamicsCompressor thr −7 dB, ratio 20, attack 1 ms, release 120 ms)
                                                                            ─► clipper (tanh WaveShaper scaled to ±0.5 = −6 dBFS) ─► analyser ─► destination
source ─► tapGain (pre-fader, post-trim) ─► recorder ScriptProcessor(4096,1,1) ─► zeroGain ─► destination
```
Gain staging: each deck's output is hard-limited at −6 dBFS, so the two decks summed by the OS mixer cannot exceed
0 dBFS. `bassPunch` (master events) maps to `bassBoost` sub gain (dB) on the deck it is sent to. Mix EQ (eqLow/Mid/High,
hpf, lpf, echo, gain) is per deck and automated by plans. The user's Sound settings (tone, bass boost, effects,
volume) are applied identically to both decks.

```js
export function createDeckGraph(video, { context } = {}) → DeckGraph
DeckGraph = {
  context, analyser,
  param(name) → AudioParam,      // 'gain'|'eqLow'|'eqMid'|'eqHigh'|'hpf'|'lpf'|'echo'|'bassPunch'|'trim'
  setEchoBeat(seconds),          // delay time = 0.75 * beat
  applySound(SoundSettings),     // uses clampSettings + headroomDb from src/audio/profiles.js
  setVolume(v),
  resetMix(),                    // gain 0, eq 0 dB, hpf 20, lpf 20000, echo 0, bassPunch 0
  rms() → number,                // from analyser, for the silent-graph check
  onAudioProcess(fn) → () => void, // recorder + heartbeat hook
  resume() → Promise<'running'|'suspended'>,
  dispose() }
export function silentGraphCheck(graph, video, { windowMs = 2500 }) → Promise<boolean> // true = output is all zeros while currentTime advances unmuted
```
The silent-graph check runs once after the first audible play. If it is silent (taint, or a Firefox difference),
the agent sends `graph-silent`. The controller then reloads that iframe with `&nofx=1` in the hash. With `nofx=1` the
agent never creates a MediaElementSource and implements `gain` with `video.volume`. The performer then reports
`capabilities { tempo: true, eq: false, fx: false }` and the engine falls back to `crossfade`.

### `clock.js` (shared)
```js
export function epochNow() → number                           // performance.timeOrigin + performance.now()
export function ctxTimeForEpoch(ctx, epochMs) → number         // via ctx.getOutputTimestamp() when available, else ctx.currentTime + (epochMs - epochNow())/1000; never < ctx.currentTime
```
Plans are scheduled in epoch milliseconds, so two AudioContexts in two frames line up to the millisecond.

### `recorder.js`
```js
export function decimateInto(input /*Float32Array*/, factor, state) → Float32Array   // pure: boxcar average + carry-over, used per callback
export function createRecorder(graph, { factor = 2 } = {}) → { start(), stop() → { samples: Float32Array, rate /* ctx.sampleRate / factor */ }, frames() }
export async function prelisten({ video, player, graph, videoId, mode /*'full'|'partial'*/, head = 45, tail = 75, onProgress, signal })
   → { segments: [{ start /*track s*/, samples, sampleRate /* already ×2 */ }], duration }
```
Pre-listen on this (idle) deck: `resetMix()` (fader 0, so it is silent), `loadVideoById(videoId)`, wait for
`playing` without an ad (if an ad shows, wait it out muted, up to 60 s), `preservesPitch = false`, `playbackRate = 2`.
Record from the tap (pre-fader). In `full` mode, play from 0 to the end. In `partial` mode, record `[0, head]`, seek
to `duration - tail` and record to the end. Each segment's `sampleRate = 2 * recordRate`. Afterwards restore
`preservesPitch = true`, `playbackRate = 1`, pause. Samples are sent to the controller as transferable buffers.

### `agent.js`
```js
export function startAgent({ win = window, doc = document } = {}) → void   // no-op unless readHashParams(location.hash) && win.top !== win
```
It handles every `CMD`:
- `HELLO` → `ready`.
- `LOAD { videoId, cue, rate }` → `player.cueVideoById({ videoId, startSeconds: cue })`. Wait for state 5 (cued) or
  `loadedmetadata` (timeout 15 s). Re-apply the rate. YT error 2/5/100/101/150 → `res ok:false, code:'UNPLAYABLE'`.
- `PLAY { atEpochMs? }` → play at that epoch time (setTimeout to 30 ms before, then spin on rAF/`performance.now`).
  `PAUSE`, `STOP` (pause + `resetMix`), `SEEK { pos }`.
- `RATE { rate, glide? { to, overSec } }` → set the rate now, then glide in ≤ 0.1 % steps every 100 ms.
- `AUTOMATE { events: [{ atEpochMs, param, value, ramp }] }` → `scheduleEvents` from `src/audio/automation.js`,
  with the time already converted by `ctxTimeForEpoch`. `play`/`stop` actions are run at their epoch time.
  `CANCEL_AUTOMATION` → `cancelScheduledValues` on all params, keeping the current values.
- `SET_PARAM { param, value }`, `SET_SOUND { settings }`, `SET_VOLUME { v }`.
- `BEATSYNC_NUDGE { rate }` → a temporary rate (±0.5 % around the base), and `{ seekBy }` while the deck is inaudible.
- `PRELISTEN { videoId, mode }` / `PRELISTEN_ABORT`. `RESUME_AUDIO` → `ctx.resume()`.
- `ENDED` when `currentTime ≥ duration − 0.3` or on `ended`, never during an ad. The agent pauses at `duration − 0.25`
  so the embed never shows its end screen or autoplays related videos.
- If `ctx.state` stays `suspended` after resume, show `overlay.js` (a full-frame "Tap to connect Deck A" button built
  with `createElement`) and send `audio-blocked`. A click inside the frame calls `ctx.resume()` and sends `audio-ok`.

---

## 6. Performer side (YT Music MAIN world), files `src/performer/*`

### `deckController.js`
```js
export function createDeckController({ mount /* Element in the panel's deck dock */, secret, win = window,
   embedHost = 'https://www.youtube.com', placeholderId = 'jfKfPfyJRdk' /* any embeddable id for initial load */ })
 → DeckController = {
   init() → Promise<void>,                      // create two iframes (A, B), 200×200 px min each, allow="autoplay; encrypted-media", wait for 'ready' (20 s)
   send(deck, type, payload, { timeoutMs }) → Promise<payload>,
   on(event, fn) → off,                         // 'state', 'heartbeat', 'ended', 'error', 'ad', 'audio-blocked', 'audio-ok', 'graph-silent', 'prelisten-progress'
   state(deck) → { videoId, pos, dur, playing, rate, ad, epochMs, nofx },
   position(deck) → seconds,                    // pos + (epochNow() - epochMs)/1000 * rate when playing
   reload(deck, { nofx }) → Promise<void>,      // recreate the iframe (new <video>, new graph)
   resumeAudio() → Promise<{ A, B }>,           // called from the Start click
   dispose() }
```
Iframe src: `${embedHost}/embed/${placeholderId}?enablejsapi=1&playsinline=1&controls=0&disablekb=1&rel=0&iv_load_policy=3&origin=https%3A%2F%2Fmusic.youtube.com#sonara=${secret}&deck=A`.
Iframes are made with `document.createElement('iframe')`, and `iframe.src` is set to a string. That is not a TT
sink for iframes, as verified. The deck dock is never `display:none` while running (YouTube player-size and
visibility policies, and some browsers throttle invisible iframes).

### `beatSync.js` (pure)
```js
export function beatPhase(pos, { beatInterval, beatOffset }) → number   // [0,1)
export function phaseError(outPos, outBeat, inPos, inBeat) → number     // in beats, wrapped to [-0.5, 0.5); out = reference
export function correction(err, baseRate, { kP = 0.04, maxNudge = 0.005, deadband = 0.01 }) → number  // rate to apply on the in-deck
export function needsHardAlign(err, { threshold = 0.12 }) → boolean     // seek allowed only while in-deck gain < 0.05
export function bpmToBeat(track) → { beatInterval, beatOffset } | null  // from Track.bpm + structure.beatOffset
```
Loop: on every `heartbeat`/`state` during a transition overlap (at most 20 Hz), compute the error from the extrapolated
positions (media seconds, so the in-deck's own beat grid is used while it plays at `inRate`) and send
`BEATSYNC_NUDGE`. It stops when the `stop` event on `out` fires, and the in-deck goes back to its base rate.

**Pre-roll phase lock:** when a plan's `in` deck `play` event is at `t_play`, the performer starts the in-deck
3 s earlier at `inCue − 3 × inRate` (≥ 0) with gain forced to 0, locks the phase (hard align allowed while silent),
then the plan's own gain events bring it in. When `inCue < 3 s`, it pre-rolls what is available.

### `planSplit.js` (pure)
```js
export function splitPlan(plan, { from, to, startEpochMs }) → { [deck]: [{ atEpochMs, param, value, ramp }], actions: [{ atEpochMs, deck, action: 'play'|'stop' }], settle: { deck, atEpochMs, rate, overSec } | null }
   // out→from, in→to, master→both decks (bassPunch); sorted; times = startEpochMs + t*1000
export function lateStart(plan, outTrack, lateBySec) → number   // seconds to postpone so the transition starts on the next bar line (beatLength*4) after the late tick; 0 when not late
```

### `performer.js`: Performer adapter (CONTRACTS §1)
```js
export function createYtmPerformer({ decks /* DeckController */, now = Date.now, log }) → Performer & {
  setSound(SoundSettings), setVolume(v), deckInfo(deck) → { videoId, rate, playing, ad, nofx } }
```
- `capabilities` getter: `{ tempo: true, eq: !anyNofx, fx: !anyNofx }`.
- `load(deck, track, { cue = 0, rate = 1 })` → `send(deck, LOAD, { videoId: track.videoId, cue, rate })`. Failure →
  `unplayable(...)` (code `'UNPLAYABLE'`). Stores the track per deck (for beat grids). Sets the echo beat.
- `play(deck)` → `PLAY`, then (first time) runs `silentGraphCheck` through the agent. `pause()`/`resume()` → both decks
  that are playing. `stop(deck)` → `STOP`.
- `position(deck)`, `duration(deck)` (from state `dur`, ignoring ad durations), `isPlaying(deck)`.
- `runTransition(plan, { from, to })`: compute `lateBy = position(from) − plan.outStart`. Postpone by
  `lateStart(...)` when late, and set `startEpochMs = epochNow() + 120 ms + postpone`. Split the plan. Send
  `AUTOMATE` to both decks. Start the pre-roll on `to`. Run the beat-sync loop when both tracks have beat grids
  (`!track.estimated`). Resolve after the `stop` action on `out` has run, plus 50 ms. Then `resetMix` on `from`,
  apply `settle` as a `RATE` glide on `to`. Reject only on deck error. During the overlap, if the `to` deck reports
  an ad, cancel automation, keep `from` playing, and reject with `code:'AD'`.
- `automate(deck, events, atTrackTime)`: convert track time to epoch using the deck's current position and rate, then
  `AUTOMATE`. Events with deck `'current'` go to that deck.
- `onError(fn)`: deck `error` events, `ad` during the playing deck (only when an ad starts **on the live deck**),
  stalls longer than 8 s while playing. `onEnded(fn)`: deck `ended`.

### `prelisten.js`
```js
export function choosePrelistenMode({ trackDuration, timeLeftSec, margin = 20 }) → 'full' | 'partial' | 'none'  // pure: full needs duration/2 + 10 s ≤ timeLeft − margin; partial needs 70 s
export function mergePartial(headResult, tailResult, { tailStart, duration }) → Analysis  // pure: bpm/key/beatOffset/energy from head; outroStart, late drops from tail (+tailStart); structure.partial = true
export function createPrelistener({ decks, analyzer /* { analyze(samples, sampleRate) → Promise<Analysis> } */, getIdleDeck, getLiveTimeLeft, log })
  → { analyze(track, { signal }) → Promise<Analysis | null> }   // null when no idle deck or mode 'none'
```
`analyzer` = `createAnalyzerClient({ frameUrl, secret })` in `src/analyzer/analyzer-frame.js` (exported from a small
client module in the same file pair: `src/analyzer/client.js`, owned by B1). It creates the hidden frame (1×1,
`aria-hidden`) and sends `{ samples, sampleRate }` transferred. The frame runs a `Worker('analyzer-worker.js')` and
replies with the analysis or an error. One job at a time, 90 s timeout.

### `hostPlayer.js`
```js
export function createHostGuard({ doc = document }) → { engage(), release(), isEngaged() }
```
`engage()` (on Start): pause `#movie_player` (`pauseVideo()`), set its `<video>.muted = true`, and on its `play`
event while engaged, pause it again and emit status "SONARA is playing. Press Stop in SONARA to use the normal player."
It does not touch the YT Music queue. `release()` (on Stop) unmutes it and does not auto-play.

---

## 7. YT Music API, taste, catalog, storage: files `src/ytm/*`, `src/taste/*`, `src/catalog/*`, `src/storage/*`

### `innertube.js`
```js
export function readConfig(win = window) → { context, clientName /*67*/, clientVersion, visitorData, loggedIn, sessionIndex, userSessionId, delegatedSessionId }  // from win.ytcfg.get / ytcfg.data_
export async function sapisidHeader({ cookies /* string */, origin = 'https://music.youtube.com', userSessionId, nowSec, sha1 /* async (string) → hex */ }) → string | null
   // 'SAPISIDHASH <ts>_<h>[_u] SAPISID1PHASH ... SAPISID3PHASH ...', one entry per cookie present (SAPISID or __Secure-3PAPISID fallback; __Secure-1PAPISID; __Secure-3PAPISID); h = sha1(`${userSessionId ? userSessionId + ':' : ''}${ts} ${sid} ${origin}`)
export async function buildHeaders(cfg, { cookies, sha1, nowSec }) → Record<string,string>
   // Content-Type, X-Youtube-Client-Name, X-Youtube-Client-Version, X-Goog-Visitor-Id?, and when signed in: Authorization, X-Origin, X-Goog-AuthUser, X-Goog-PageId?, X-Youtube-Bootstrap-Logged-In
export function createInnertube({ win = window, fetchImpl = win.fetch.bind(win), sha1 = subtleSha1 }) → { call(endpoint /*'search'|'browse'|'next'*/, body) → Promise<object> }
   // POST /youtubei/v1/<ep>?prettyPrint=false, credentials 'include', 15 s timeout, 1 retry on 5xx/network, error.code = 'AUTH' on 401/403
export async function subtleSha1(text) → hex
```

### `parsers.js` (pure, all with recursive fallbacks)
```js
export function findFirst(obj, key) → any                                  // depth-first search for a renderer key
export function findAll(obj, key) → any[]
export function textOf(runsHolder) → string
export function parseSongItem(musicResponsiveListItemRenderer) → YtmItem | null
export function parsePanelItem(playlistPanelVideoRenderer) → YtmItem | null
export function parseSearch(json) → YtmItem[]                              // songs-filtered search
export function parsePlaylistPage(json) → { title, count, items: YtmItem[], continuation: string | null }  // browse VL…; header in musicResponsiveHeaderRenderer or musicEditablePlaylistDetailHeaderRenderer.header
export function parsePlaylistContinuation(json) → { items, continuation }  // onResponseReceivedActions[0].appendContinuationItemsAction.continuationItems (+ legacy continuationContents.musicPlaylistShelfContinuation)
export function parseNext(json) → { items, continuation }                  // playlistPanelRenderer + nextRadioContinuationData
export function parseNextContinuation(json) → { items, continuation }      // continuationContents.playlistPanelContinuation
export function parseLibraryPlaylists(json) → [{ id /* without VL */, title, count?, thumbnail }]  // musicTwoRowItemRenderer whose browseId starts with 'VL'
export function parseDuration(text /* '4:01' | '1:02:03' */) → seconds | null
YtmItem = { videoId, title, artists: [{ name, id }], album?, duration, thumbnail, videoType /* 'ATV'|'OMV'|'UGC'|null */, setVideoId? }
```

### `urls.js` (pure)
```js
export function parseSourceUrl(text) → { kind: 'playlist', id } | { kind: 'video', id } | { kind: 'liked' } | null
   // accepts music.youtube.com / www.youtube.com / youtu.be links with list=, /playlist?list=, /browse/VL…, bare PL…/OLAK5uy_…/RDCLAK5uy_… ids, 'LM'
```

### `api.js`
```js
export function createYtmApi({ innertube, log }) → {
  search(query, { limit = 20 }) → Promise<YtmItem[]>,                      // params 'EgWKAQIIAWoMEA4QChADEAQQCRAF'
  playlist(id, { max = 500 }) → Promise<{ title, items }>,                  // browse 'VL'+id, follows continuations; when a page yields no continuation but count > items, falls back to next {playlistId} + radio continuations
  liked({ max = 1000 }) → Promise<{ title, items }>,                        // playlist('LM'); code 'AUTH' when signed out
  libraryPlaylists() → Promise<[{ id, title, count }]>,                     // browse 'FEmusic_liked_playlists'
  radio(videoId, { max = 50 }) → Promise<YtmItem[]>,                        // next { videoId, playlistId: 'RDAMVM'+videoId, isAudioOnly: true } + continuations
  artistSongs(name, { limit = 20 }) → Promise<YtmItem[]>,                   // search songs filtered to that artist name (case-insensitive artist match)
  signedIn() → boolean }
```

### `taste.js`
```js
export const TASTE_KEY = 'sonara.ytm.taste';
export function emptyTaste() → Taste
Taste = { v: 1, tracks: { [videoId]: { w, plays, skips, likes, last, disliked?, banned?, title?, artist?, artists? } }, artists: { [artistKey]: { name, w } },
          artistGenres: { [artistKey]: { [genre]: count } }, seeds: { artists: [name], playlists: [id] }, updatedAt }
export function artistKey(name) → string                                   // lower-case, trimmed, diacritics stripped
export function applyFeedback(taste, { type /* 'skip'|'like'|'dislike'|'ban'|'unban'|'complete'|'play' */, track, playedSec }, now) → Taste  // pure, returns new object
   // implicit: skip < 30 s: track −0.5, artist −0.15 · skip ≥ 30 s: track −0.3 · complete (≥ 80 % played): track +0.2, artist +0.1
   //   implicit signals alone stay within ±1.5 (track) and ±1 (artist), so skips never exclude a track or an artist
   // explicit: like: track +1.0 (at least +1, clears dislike/ban), artist +0.5 · dislike: track ≤ −2 + disliked flag, artist −0.6
   //   ban ("Never play"): track −3 + banned flag, artist −0.3 · unban: clears the flag (track back to 0 unless disliked), artist +0.3
   //   a repeated dislike/ban of a track that already has it leaves artist weights alone (the artist delta counts once per track)
   //   unban gives +0.3 back to the artist names stored at ban time (`artists`), never to fragments of the joined label
   // weights clamped to [−3, 3]; disliked/banned entries keep title/artist/artists for the panel's list and are pruned last
export function decay(taste, factor = 0.98) → Taste                       // applied once per session start; bans don't fade, flags survive
export function learnGenres(taste, track, genres) → Taste                  // from mood-search hits: artist → genre counts
export function genresFor(taste, artists) → string[]                       // top genres learned for these artists
export function trackWeight(taste, item) → number                          // track w + mean artist w, in [−3, 3]
export function isExcluded(taste, item) → boolean                          // banned or disliked flag, track w ≤ −2, or artist w ≤ −1.5
export function opinionOf(taste, item | id) → 'banned' | 'disliked' | 'liked' | null
export function bannedList(taste, limit = 50) → [{ id, title, artist, at }]   // newest first (Music tab "Never play" list)
export function tasteCounts(taste) → { liked, disliked, banned }
export function importLiked(taste, items) → Taste                          // +0.3 per liked track's artist (capped at +1.5), run once per day
export function createTasteStore({ storage /* storage client */, now = Date.now }) → { get() → Taste, feedback(evt), setSeeds(seeds), learnGenres(track, genres), flush() → Promise }  // debounced 2 s writes, 250 ms after explicit feedback (like/dislike/ban/unban/reset)
```

### `pool.js` (pure)
```js
export function toTrack(item, { taste, cachedAnalysis, queryGenres = [] }) → Track
   // id = item.videoId, provider 'youtube', videoId, title, artist (joined names), artists, duration, artwork, genres = queryGenres ∪ genresFor(artists),
   // cachedAnalysis → mergeAnalysis(track, a) (measured, estimated: false) else estimateFromGenres(genres) with estimated: true; popularity 0.5; taste = trackWeight
export function fitScore(track, target) → number                          // 0..1: folded bpm distance to target.bpm, |energy − target.energy|, genre overlap
export function rankPool(tracks, target, { taste, exclude, mode /* 'stick'|'similar' */, limit = 40, rng }) → Track[]
   // drop excluded/disliked; score = 0.45*norm(taste) + 0.35*fit + 0.20*novelty (never played in the last 7 days); 'stick' keeps only source tracks; 'similar' allows up to 40 % radio tracks
export function sourceKey(source) → string
```

### `analysisCache.js`
```js
export function createAnalysisCache({ storage, max = 3000 }) → { get(videoId) → Promise<Analysis|null>, put(videoId, analysis) → Promise, has(videoId) → boolean /* from the index */ }
   // key 'sonara.ytm.a.<videoId>', index 'sonara.ytm.a.index' (LRU by last use); waveform kept; validated shape
```

### `catalog.js`: Catalog adapter (CONTRACTS §1)
```js
export function createYtmCatalog({ api, taste /* TasteStore */, cache /* AnalysisCache */, prelistener, getSource /* () → Source */, log })
 → { id: 'youtube-music', capabilities: { tempo: true, eq: true, fx: true },
     discover(target, { journey, exclude, limit = 40 }) → Promise<Track[]>,
     prepare(track) → Promise<Track>,
     refreshSource() → Promise<void>,   // re-fetch the source pool (on source change or after 30 min)
     sourceInfo() → { kind, title, count, loading, error } }
Source = { kind: 'mood' | 'playlist' | 'liked' | 'link' | 'artists', playlistId?, link?, artists?: [name], mode: 'stick' | 'similar' }
```
- **Pool building** (cached in memory per `sourceKey`, refreshed after 30 min):
  - `mood`: `buildQueries(target, journey)` → `api.search` per query (≤ 4 per discover call, rotating offset).
    Genres from `genresInText(query)` and `taste.learnGenres`. The mode is ignored (mood search is "similar" by nature).
  - `playlist` / `link` / `liked`: `api.playlist(id)` or `api.liked()`. In `similar` mode, add `api.radio` of the
    5 best-weighted source tracks (≤ 40 % of the pool).
  - `artists`: `api.artistSongs(name)` for each artist. In `similar` mode, add the radio of each artist's top song.
- `discover` = `rankPool(pool.map(toTrack), target, ...)`. If fewer than 8 survive, widen (ignore bpm), then fall back
  to a mood search for the target genres, labelled in the log.
- `prepare(track)`: cached analysis → merged. Otherwise `prelistener.analyze(track)` (full or partial based on time left
  on the live deck). If nothing is playing yet (the first track) or no idle deck exists, return estimates immediately
  (`estimated: true`) so music starts at once. The result is cached. An embed error during pre-listen → throw
  `unplayable(...)`. The analysis duration replaces the item duration.

### Storage bridge
`src/storage/bridge.js` (ISOLATED world): on load, posts `bridge-hello { secret, extBase: ext.runtime.getURL(''), version }`.
It answers `storage-get { keys | prefix }`, `storage-set { items }`, `storage-remove { keys }` against
`ext.storage.local`. It forwards `ext.runtime.onMessage` `{ type: 'toggle-panel' }` from the background to MAIN as
`evt toggle-panel`. Values are JSON-serializable only. It refuses keys that do not start with `sonara.`.

`src/storage/client.js` (MAIN world):
```js
export function createStorageClient({ win = window, timeoutMs = 5000 }) → {
  ready() → Promise<{ extBase, version }>,             // waits for bridge-hello, then preloads the sync mirror (keys under 'sonara.' excluding 'sonara.ytm.a.')
  get(key) → string | null, set(key, value) → void,    // SYNC, localStorage-like, backed by the mirror + async write-through (what DJSession needs)
  getAsync(key) → Promise<any>, setAsync(key, value) → Promise, remove(keys) → Promise }
```
Keys: `sonara.session` (DJSession memory), `sonara.ytm.taste`, `sonara.ytm.settings` (source, sound, intensity,
last mood, UI), `sonara.ytm.a.<videoId>` and `sonara.ytm.a.index` (analysis cache).

---

## 8. App bootstrap and UI: files `src/app/*`, `src/ui/*`

### `controller.js`
```js
export function createApp({ win = window, doc = document, deps = {} /* injectable for tests */ }) → App
App = { init() → Promise<void>, dispatch(cmd, args) → Promise<{ ok, error? }>, getState() → AppState, on('state', fn) → off }
```
`init`: storage `ready()` → settings → `makeSecret()` → mount the UI (launcher + panel, closed) → wait for the first
open of the panel to create the `DeckController` (iframes in the dock) and the analyzer client. Builds
`innertube → api → taste store → analysis cache → prelistener → catalog`, `performer`, and
`new DJSession({ catalog, performer, planner: null, storage: storageClient, log })`.

Ticking: `setInterval(() => session.tick(), 250)` plus `session.tick()` on deck `heartbeat` when more than 200 ms have
passed since the last tick (heartbeats keep the mix on time in hidden tabs). The state is re-broadcast at most 10×/s.

`dispatch` commands (UI only; the same names as ARCHITECTURE §4 where they overlap):
`start { mood, text }` (user gesture: `decks.resumeAudio()` first, `hostGuard.engage()`, `taste.decay()`), `stop`,
`pause`, `resume`, `skip` (records `skip` feedback with the played seconds, then `session.skip()`), `like`, `dislike`
(feedback, and dislike also skips; `like` also calls `api.likeSong(videoId)` only when the user turned on
`settings.taste.likeOnYtm`), `ban` ("Never play": `ban` feedback + skip, remembered for Undo), `unban { id? }`,
`setTasteOptions { likeOnYtm }`, `setMood { mood, text }`, `setIntensity { value }`,
`setSource { source }` (`catalog.refreshSource()`), `loadLibrary` (lists playlists for the dropdown),
`setEq { bass, mid, treble }`, `setBassBoost { enabled, amount }`, `setFx { name, enabled, amount }`,
`setVolume { value }`, `togglePanel`. Track-end `complete` feedback comes from a session `'state'` diff (track changed and
the previous one played ≥ 80 %).

`AppState` = session `getState()` + `{ decks: { A: { title, artist, bpm, key, tempoPct, playing, live, ad, analysing, progress }, B: {...} }, source: sourceInfo, signedIn, sound, panelOpen, status }`.

### UI (`src/ui/*`), visual identity per CONTRACTS §7
- Everything is in a **closed shadow root** on a host `<div id="sonara-ytm-root">` appended to `document.documentElement`
  (outside YT Music's app tree). It is built only with `h(tag, props, ...children)` (`createElement`, `textContent`,
  `setAttribute`, listeners), never `innerHTML`. CSS is a `<style>` with `textContent`.
- Tokens: the SONARA web design system (`web/styles/tokens.css`, `docs/DESIGN.md`). `src/ui/styles.js` repeats the raw
  colour tokens with the same names and values (`--bg-0` … `--bg-4`, `--text-1` … `--text-4`, the violet ramp, `--next`,
  state colours; a test checks they match the web file) and the semantic, type, spacing, radius, light and motion tokens
  in **px**, because YouTube Music sets its own root font size. One violet accent; no pink, magenta or glass. Selected
  states are violet (`aria-pressed` / `aria-selected` / `.selected`), never white. Buttons: `.btn` (secondary),
  `.btn.primary` (one per area), `.btn.ghost`, `.btn.danger` (ghost style, red text), `.btn.sm`, `.btn.big` (Start mix only; while a mix runs the
  same button is a normal-height Stop); one-of-few choices use
  `.segmented` > `.seg[aria-pressed]`; every checkbox is drawn as a switch (`role="switch"`, label left, switch right); range inputs show their fill through `--fill`
  (`syncRange()` in `h.js`). The "SONARA" wordmark is in wide-tracked caps. Mood tiles are neutral (`--bg-2`) with
  only a faint corner wash of their mood colour (`--mood`, from `moodTint` in `format.js`, on the indigo-violet arc,
  the same idea as the web app's), so the violet border and wash mark the one selected tile. Keyboard focus on violet
  selectable controls (mood tiles, `.seg`, source radios) is a light ring, so focus never looks selected. Live regions
  (`role="status"`) stay rendered while empty so later text is announced.
- **Launcher:** a 52 px round gradient button with a waveform glyph, bottom-right, 96 px above the bottom (clear of the
  YT Music player bar), with a glow and a pulsing ring while mixing. The toolbar icon also toggles the panel.
- **Panel:** 440 px wide, right side, full height minus the player bar, `z-index 2147483000`. Header: logo ring and
  wordmark, an "AI DJ" badge, then (pushed right) the status dot and the close button. Tabs: **Mix · Music · Sound**. A status line at the bottom (plain words: "Analysing next track
  (62 %)", "Sign in to YouTube Music to use your playlists", errors).
- **Deck dock** (always visible while running, inside the panel, or as a floating mini dock when the panel is closed):
  two 208×208 deck iframes side by side, each with a caption (A/B, LIVE or NEXT or "Analysing ×2", title, BPM, key,
  tempo % such as "+2.4 %").
- **Mix tab:** a mood grid (16 tiles from `MOODS`, the custom tile opens "Describe a vibe" text input), a big
  Start mix (a normal-height Stop while running), a **Now playing** card (artwork, title, artist, progress,
  elapsed/duration, energy bar, and the Pause / Skip transport; violet accent surface only while a mix runs, bars hidden
  when idle), a separate **Up next** card with the transition sentence from `describeTransition` plus the countdown ("Smooth blend into
  Strobe in 0:42") and **Listening ahead** (`AppState.ahead`: `{ phase: 'idle'|'choosing'|'listening'|'analysing'|'ready'|'estimated'|'live',
  fraction?, title?, bpm?, key? }` → "Listening ahead to "Opus" · 42 %", "Ready: 126 BPM · 8A", "Estimated: ~126 BPM · 8A"),
  **Your taste** (Like / Dislike / Never play, Undo after a ban, the opt-in "Also like it on YouTube
  Music" toggle, panel-focused keys L / D / X / N), a two-deck row (BPM, key, tempo %), an intensity slider (Chill ↔ Peak), *Save this set*, and the
  *AI planner* as a collapsible block with its status in the heading. The Music tab lists what SONARA learned and
  the *Never play* list with *Play again*. `AppState.taste` = `{ likeOnYtm, lastBanned, banned: [{ id, title, artist, at }],
  counts: { liked, disliked, banned } }`. The controller also drops excluded tracks from `catalog.discover` results.
- **Music tab:** a source picker as radio cards: *Mood search* · *My playlist* (dropdown from `libraryPlaylists`,
  disabled with a sign-in hint when signed out) · *Liked songs* · *Paste playlist link* (input + validation via
  `parseSourceUrl`) · *Artists I like* (chip input). Then the option "Stick to the source" vs "Source + similar", the
  source summary ("Running Mix, 87 songs, 31 analysed"), and "Reset what SONARA learned".
- **Sound tab:** EQ bass/mid/treble (±12 dB), bass boost on/off + amount, effects (reverb, delay, width,
  compressor, loudness, filter) on/off + amount, volume. Disabled with a one-line reason when the performer
  reports `eq:false` (no-FX mode).
- `format.js` (pure): `tempoPct(rate)` → "+2.4 %", `clock(sec)` → "3:07", `transitionLine(transition, nextTrack)`,
  `deckCaption(deckState)`, `sourceSummary(info)`.

---

## 9. Background, onboarding, install

`src/background.js` (no service-worker-only globals, works as a Chrome SW and a Firefox event page):
- `action.onClicked(tab)`: on music.youtube.com, send `toggle-panel` to the tab. Otherwise
  `tabs.create({ url: 'https://music.youtube.com/' })`.
- `runtime.onInstalled`: `permissions.contains({ origins: host_permissions })`. If missing (Firefox can withhold host
  permissions), open `pages/welcome.html`. The welcome page explains what SONARA does and has a "Grant access" button
  that calls `permissions.request` (in a user gesture) and an "Open YouTube Music" button.
- The action click also checks the permissions and opens the welcome page when they are missing.

README (B4): Chrome (`npm run build:ytm`, chrome://extensions → Developer mode → Load unpacked →
`extension-ytm/dist/chrome`), Firefox temporary (about:debugging → This Firefox → Load Temporary Add-on →
`extension-ytm/dist/firefox/manifest.json`, lost on restart), Firefox permanent (AMO unlisted signing with
`npx web-ext sign -s extension-ytm/dist/firefox --channel=unlisted --api-key ... --api-secret ...`, then install the
`.xpi`. Or use Developer Edition/Nightly with `xpinstall.signatures.required=false`), and the Desktop folder update:
`npm run export:ytm` copies `dist/chrome`, `dist/firefox` and `sonara-ytm-firefox.zip` to
`%USERPROFILE%\Desktop\SONARA for YouTube Music\`. In Chrome, press the reload icon on the extension card. In Firefox,
press Reload in about:debugging. Troubleshooting: "Tap to connect" on a deck (autoplay blocked), a track skipped
for "can't be embedded", ads in decks when signed out, the hidden-tab note.

Root `package.json` (add only):
```json
"scripts": {
  "build:ytm": "node extension-ytm/build.mjs",
  "lint:ytm": "web-ext lint -s extension-ytm/dist/firefox",
  "test:ytm": "node --test \"test/ytm-*.test.js\"",
  "run:ytm:firefox": "web-ext run -s extension-ytm/dist/firefox --start-url https://music.youtube.com",
  "package:ytm": "node extension-ytm/build.mjs --prod --zip",
  "export:ytm": "node extension-ytm/scripts/export-desktop.mjs"
},
"devDependencies": { "esbuild": "^<current>", "web-ext": "^10.9.0" }
```
(B4 sets the esbuild range from `npm view esbuild version`.) `.gitignore` gets no edit. Builders must not touch the
root `.gitignore`. `extension-ytm/.gitignore` with `dist/` is owned by B4.

---

## 9a. Free local AI planner (docs/FREE-AI.md section 4)

The extension has no server, so "Describe a vibe" used only the built-in parser (`planner: null`). It can now use a
model running on the user's own PC (Ollama or LM Studio): no API key, nothing leaves the computer. There is no Claude
API path in the extension.

```
MAIN world (ytm-main)              ISOLATED (ytm-bridge)            background (SW / event page)       this PC
DJSession.#planJourney
  → ai/planner.js planJourney
  → storage client .llm(msg) ──postMessage (bridge secret)──▶ relayLlm: cleanLlmRequest
                                       └──runtime.sendMessage({ type: 'sonara-llm', op, … })──▶ ai/llmService.js
                                                                     sender check, permission check,
                                                                     src/ai/localLlm.js with its own fetch ──▶ 127.0.0.1:11434 / :1234
  ◀── { ok, raw, backend, model, ms } | { ok: false, code, error } ─────────────────────────────┘
  acceptSpec(raw) = matchesSpecShape(raw) → normalizeSpec(raw)  (else null → built-in parser)
```

- **Why the background.** The MAIN world is a music.youtube.com page: it cannot fetch `http://127.0.0.1` (CORS,
  private-network rules). The background holds the optional host permission, so its `fetch` is not subject to CORS.
  The MAIN-world bundle never contains the local client (the build test checks that `/api/chat` is absent).
- **Permissions.** `manifest/base.json` declares `optional_host_permissions: ["http://127.0.0.1/*",
  "http://localhost/*"]` (no port in a match pattern means any port, in Chrome and Firefox). Content scripts cannot
  call `permissions.request`, so the panel's **Use free AI** sends `op: 'open-setup'` (only when the permission is
  missing) and the background opens `pages/welcome.html#local-ai`, whose **Allow free AI** button calls
  `permissions.request` inside the click (Firefox requires the user gesture). Opened at `#local-ai`, the page goes back
  to the YouTube Music tab after a granted request. `hasHostPermissions` still checks only the required YouTube origins.
- **Ollama and the Origin header.** Requests from an extension carry `Origin: chrome-extension://<id>` or
  `moz-extension://<uuid>`. Ollama's built-in allow-list (`envconfig.AllowedOrigins`: localhost / 127.0.0.1 / 0.0.0.0
  on http(s), `app://`, `file://`, `tauri://`, `vscode-webview://`, `vscode-file://`) does not include extension
  schemes, so Ollama answers 403 until the user sets `OLLAMA_ORIGINS=chrome-extension://*,moz-extension://*`. A 403
  becomes `code: 'forbidden'`; the panel and the welcome page lead with the manual variable and the restart, and
  name the desktop app's *Settings → Set up free AI* only as "quit Ollama, then press it": the desktop setup sets
  `OLLAMA_ORIGINS` only on an Ollama it starts itself, so it cannot fix an Ollama that is already running. The "not
  set up yet" text depends on the OS (`hostOs`, `installKey` in `ai/freeAi.js`): the desktop app installs Ollama by
  itself only on Windows; on macOS / Linux it shows the one-line install. The welcome page decides whether to go back
  to YouTube Music at the moment of the "Allow free AI" click (`#local-ai` in the URL then), because the background
  reuses an open welcome tab and only changes its fragment. LM Studio does not check the Origin.
- **Runtime message** (`ai/messages.js`, validated by `cleanLlmRequest` in both the bridge and the background):
  `{ type: 'sonara-llm', op: 'detect', refresh? }` → `{ ok: true, status: { ollama, lmstudio }, selected, sonara:
  { running } }` (`sonara`: whether the SONARA desktop app answers on `http://127.0.0.1:4870/`, any HTTP status,
  credentials omitted, 1.5 s timeout, cached like the status; only probed with the permission);
  `{ op: 'plan', backend: 'auto'|'ollama'|'lmstudio', model: string|null, moodId, text ≤ 1000 }` →
  `{ ok: true, raw, backend, model, ms }` | `{ ok: false, code, error }`; `{ op: 'open-setup' }` → `{ ok: true }`.
  Codes: `no-permission`, `not-running`, `forbidden`, `unreachable`, `timeout`, `http`, `bad-json` (plus
  `forbidden-sender`, `bad-request`). The listener answers with `sendResponse` and `return true` (works in both
  browsers) and ignores other message types.
- **Guards.** `sender.id === runtime.id`, `sender.tab` present and the sender URL on music.youtube.com; only
  `DEFAULT_ENDPOINTS` (loopback) are passed to `planWithLocal`, which itself refuses non-loopback URLs. Detection is
  cached 30 s; an `unreachable` plan clears the cache.
- **Lifetime.** A first request may load the model (10-60 s). While a plan runs the background calls
  `runtime.getPlatformInfo()` every 20 s so the Chrome service worker / Firefox event page is not suspended as idle.
  If the reply is lost anyway, the MAIN world times out (130 s) and the built-in parser runs.
- **Planner routing** (`settings.ai.provider`): `builtin` → null; `local` → always; `auto` (default) → only when the
  vibe is described in words (presets stay instant). While planning, the status line says "Asking your local AI to
  plan the set…".
- **Settings** (`app/settings.js`): `ai: { provider: 'auto'|'local'|'builtin', backend: 'auto'|'ollama'|'lmstudio',
  model: string ≤ 200 | null }`, clamped like the rest; `SETTINGS_VERSION` stays 1.
- **UI** (`ui/aiSection.js`, in the Mix tab under the moods): provider select and, until a chat model is there, ONE
  button **Use free AI** with one sentence (`setupMessage`) and, for "install" / 403, a link to the desktop app
  (`http://localhost:4870/` when it answered) or the site docs. Once a model is there: one status line per backend,
  model select (`Automatic` + detected models, value `backend|id`) and **Test** (plans the default text and shows
  "Planned "<label>" in 8.4 s with qwen3:8b (Ollama)" or the reason). Controller commands: `setAi`, `useFreeAi`,
  `detectAi`, `testAi`, `openAiSetup`; state `ai` (+ `setup` phase, `sonara`, `openFailed`). The panel detects once
  when opened (at most every 30 s).
- **Use free AI** (`ai/freeAi.js` + `useFreeAi` in `app/controller.js`): Built-in → Auto; detect (refresh); no
  permission → open the permission page once, phase `permission`; a chat model → keep the saved model if it is still
  there, else *Automatic*, run one test plan, phase `ready` / `failed`; 403 → `forbidden`; nothing usable → `install`.
  The waiting phases (`permission`, `install`, `forbidden`, `error`) re-check every `AI_SETUP_POLL_MS` (4 s) while the
  panel is open (timer stopped when it closes, resumed with an immediate check when it opens, cancelled by choosing
  Built-in or by dispose). The extension never installs anything itself: installing Ollama and a model is the
  desktop app's job.

---

## 10. Known limits (shown in README and UI where relevant)

- The first track of a session starts on estimates (no wait). Every later track is pre-listened at 2x on the idle deck
  while the live track plays, and cached, so replays and later tracks are fully analysed.
- Hidden tabs: transitions are driven by deck heartbeats and AudioContext time. If a transition tick still arrives
  late, the transition starts on the next bar line (bar-aligned instead of phrase-aligned).
- Embeds that refuse playback (errors 101/150) are skipped automatically. Signed-out users may see ads in decks.
  An ad on the live deck triggers a quick transition to the prepared next track.
- Firefox: unverified at runtime by research. The silent-graph check plus no-FX fallback and the "Tap to connect"
  overlay cover the two plausible failures. Release Firefox needs a signed add-on for a permanent install.
- Liked songs and library playlists require being signed in to YouTube Music.
- Tempo matching sounds clean to about ±8 % (browser time-stretch), the same as the main app.

---

## 11. Work split for 4 parallel builders (no file overlap)

Shared interfaces are the signatures above. Each builder codes against them and stubs the others in its tests.

| Builder | Owns exactly | Depends on (interfaces only) |
|---|---|---|
| **B1 decks + audio + performer** | `extension-ytm/src/shared/protocol.js`, `src/shared/clock.js`, `src/deck/agent.js`, `src/deck/graph.js`, `src/deck/recorder.js`, `src/deck/video.js`, `src/deck/overlay.js`, `src/performer/deckController.js`, `src/performer/beatSync.js`, `src/performer/planSplit.js`, `src/performer/performer.js`, `src/performer/prelisten.js`, `src/performer/hostPlayer.js`, `src/analyzer/analyzer.html`, `src/analyzer/analyzer-frame.js`, `src/analyzer/analyzer-worker.js`, `src/analyzer/client.js`; tests `test/ytm-protocol.test.js`, `test/ytm-beatsync.test.js`, `test/ytm-plansplit.test.js`, `test/ytm-prelisten.test.js`, `test/ytm-performer.test.js` (fake DeckController) | src/engine, src/analysis, src/audio/automation.js + profiles.js, src/providers/common.js |
| **B2 YTM API + taste + catalog + storage** | `extension-ytm/src/ytm/innertube.js`, `src/ytm/parsers.js`, `src/ytm/api.js`, `src/ytm/urls.js`, `src/taste/taste.js`, `src/catalog/catalog.js`, `src/catalog/pool.js`, `src/catalog/analysisCache.js`, `src/storage/client.js`, `src/storage/bridge.js`, `extension-ytm/fixtures/*.json` (trimmed from `captured responses {pl,pl2,pl3,next,next2,next3,search,home}.json`, each ≤ 60 KB); tests `test/ytm-parsers.test.js`, `test/ytm-auth.test.js`, `test/ytm-urls.test.js`, `test/ytm-taste.test.js`, `test/ytm-pool.test.js`, `test/ytm-catalog.test.js` (fake api/prelistener), `test/ytm-storage.test.js` (fake window + fake ext.storage) | B1 `createPrelistener().analyze` signature; src/engine moods/tempo; src/providers/common.js + youtubeCatalog.js |
| **B3 UI + app bootstrap** | `extension-ytm/src/ui/h.js`, `src/ui/styles.js`, `src/ui/launcher.js`, `src/ui/panel.js`, `src/ui/mixTab.js`, `src/ui/musicTab.js`, `src/ui/soundTab.js`, `src/ui/format.js`, `src/app/main.js`, `src/app/controller.js`, `src/app/settings.js`; tests `test/ytm-ui-format.test.js`, `test/ytm-controller.test.js` (all deps injected as fakes), `test/ytm-settings.test.js` | every factory signature in §5–§7, DJSession API |
| **B4 packaging + build + docs** | `extension-ytm/build.mjs`, `extension-ytm/scripts/export-desktop.mjs`, `extension-ytm/manifest/base.json`, `manifest/chrome.json`, `manifest/firefox.json`, `extension-ytm/icons/*`, `extension-ytm/README.md`, `extension-ytm/.gitignore`, `src/shared/env.js`, `src/background.js`, `src/pages/welcome.html`, `src/pages/welcome.js`; root `package.json` (add scripts + devDependencies only); tests `test/ytm-build.test.js` (runs the build into a temp dir, checks outputs exist, are IIFE, have no `import` statements or `innerHTML =`), `test/ytm-manifest.test.js` (merged manifests valid per browser) | entry file paths in §3 (build tolerates missing entries with a clear error) |

Integration order after the builders finish: `npm run build:ytm` → `npm run lint:ytm` (0 errors) → `npm test` →
load `dist/chrome` in the browser pane, open music.youtube.com, Start "House", and check that both decks play, that a
transition overlaps with tempo % shown, and that the analysis cache fills.
