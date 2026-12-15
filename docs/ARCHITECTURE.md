# SONARA — Architecture

> One button. One mood. An entire DJ performance.

## 1. Research findings that shape the design

| Question | Finding | Consequence |
|---|---|---|
| Official YouTube Music API? | None. Google publishes no YouTube Music API. The **YouTube IFrame Player API** (official) plays YouTube videos, including YouTube Music "song" uploads, in an embedded player. The **YouTube Data API v3** (official, needs an API key, 10,000 quota units/day, a search costs 100) can search for them. | YouTube mode plays through the official IFrame player. Discovery uses the Data API when `YOUTUBE_API_KEY` is set. Otherwise it uses YouTube Music's own web search endpoint, which is unofficial and may break. |
| Raw audio access? | The YouTube Terms of Service forbid separating, downloading or modifying the audio/video stream outside the player. The IFrame player is cross-origin, so its audio can't be routed into Web Audio. | **In YouTube mode the DJ can only control each player's volume and timing.** Beatmatching, tempo change, EQ, effects and audio analysis are impossible there, and the UI says so instead of showing dead controls. |
| Full DJ mixing? | Needs decoded audio that the app may legally process. | **Local mode**: the user's own music files (MP3/FLAC/WAV/OGG/M4A), served by the local server and played through Web Audio. Every feature works here. |
| Full mixing on YouTube Music? | Chrome's `chrome.tabCapture` lets an extension hand a tab's live audio to a page as a `MediaStream`, but only after the user **invokes the extension on that tab** (toolbar icon, keyboard shortcut or context menu; a click on the SONARA page doesn't count). The tab keeps playing YouTube Music's own player; nothing is downloaded or stored. | **YouTube capture mode** (`youtube-capture`, CONTRACTS §6): the SONARA Capture extension opens two YouTube Music tabs as Deck A/B, controls their players and passes their captured audio into the Web Audio decks, so beatmatching, EQ, effects and analysis (a 2× "pre-listen" on the idle deck) work. Costs: Chrome only, one click per deck per session, and ads in the tabs (Premium recommended). |
| Choose the output device? | `AudioContext.setSinkId` (Chrome 110+); otherwise `HTMLMediaElement.setSinkId` on an `<audio>` fed by a `MediaStreamAudioDestinationNode`. Device names need a one-time microphone permission. | Settings → Audio output (`setOutputDevice`), remembered in `sonara.output`, also a protocol command (`setOutput`). |
| BPM/key metadata from a service? | Spotify's audio-features endpoint is closed to new apps (since Nov 2024). | BPM, key, energy and structure are computed **locally** by our own signal-processing code (`src/analysis`) and cached on disk. YouTube tracks get *estimated* attributes from their genre and are flagged `estimated: true`. |
| Mobile (Android) | User chose a native Android app. | Expo / React Native app in `mobile/`, talking to the server over a WebSocket on the local network. |

## 2. Components

```
            ┌───────────────────────── desktop browser (the "host") ─────────────────────────┐
 phone ──WS──► server ──WS──► Host controller ──► DJSession (src/engine)                       │
 (mobile/)  (server/)         (web/app.js)         │  decides: journey, next track, transition │
                │                                  ▼                                           │
                │                            Performer (adapter)                               │
                │                    ┌─────────────┴──────────────┐                            │
                │             LocalPerformer                YouTubePerformer                   │
                │             (src/audio: 2 decks,          (2 IFrame players,                 │
                │              EQ, FX, limiter)              volume automation only)           │
                │             CapturePerformer ──captureBridge──► SONARA Capture extension      │
                │             (src/audio decks fed by        (2 YouTube Music tabs, tabCapture)│
                │              captured tab audio)                                             │
                │                                                                              │
                ├── /api/library, /api/track/:id (range streaming), /api/artwork/:id           │
                ├── /api/analysis/:id  (analysis cache, computed in the browser by src/analysis)│
                ├── /api/yt/search     (discovery for YouTube mode)                            │
                ├── /api/plan          (local AI or Claude: vibe → journey, with a fallback)   │
                ├── /api/ai            (planner settings and status, host only)                │
                └── /api/remix/*       (Remix Studio, host only: server/remix → Python worker)  │
            └──────────────────────────────────────────────────────────────────────────────┘

 Claude Desktop / Claude Code ──stdio──► server/mcp.js ──WS role=agent──► server ──► host controller
 (the person's own Claude plan,          (MCP tools: status, moods, search, start/stop, vibe,
  no API key)                             plan_journey, queue_tracks, intensity, volume, sound)
```

Separation required by the brief:

- **Discovery** = `Catalog` objects (`src/providers/*Catalog`): return candidate `Track`s.
- **Playback** = `Performer` objects: load/play decks and execute a transition plan.
- **Audio processing** = `src/audio` (Web Audio graph) and `src/analysis` (offline signal analysis).
- **Decisions** = `src/engine` — pure JavaScript with no DOM or network, so it can be tested in Node.
- **Casting** = `src/cast` (live WebM encoder and relay), `server/cast.js` (computer) and `mobile/modules/sonara-cast` (phone): the live mix on a Chromecast. See `docs/CAST.md`.

### Who decides what

| Decision | Made by | Why |
|---|---|---|
| Interpret "start melodic, build into techno" | A local model (Ollama / LM Studio, `src/ai/localLlm.js`) or Claude (`server/ai.js`), chosen in Settings; a deterministic keyword parser is the fallback (`engine/journey.js`). Or the Claude app designs the whole journey itself and hands it over over MCP (`plan_journey` → `setJourney`) | Natural language understanding is what an LLM is good at. Runs once per session (and when the mood changes). See `docs/FREE-AI.md`. |
| Which track next | `engine/selector.js` — weighted scoring + 2-step look-ahead, plus a bounded taste term from `engine/taste.js` (Like / Dislike / Ban and skips, remembered in `data/taste.json`) | Must be fast, explainable and testable. |
| How to transition | `engine/transitions.js` — rules on BPM, key, energy, structure | Time-sensitive and deterministic. |
| BPM, key, structure | `src/analysis` — onset autocorrelation, chroma + key profiles, energy envelopes | Signal processing, not an LLM job. |

## 3. Shared data model

```js
Track = {
  id, provider: 'local' | 'youtube' /* also in capture mode; videoId = id */, title, artist, album, duration /* s */, artwork /* URL */,
  genres: [string],            // lower-case tags: 'techno', 'deep house'...
  bpm, key /* Camelot "8A" */, energy /* 0..1 */, danceability /* 0..1 */, popularity /* 0..1 */,
  estimated: bool,             // true = attributes guessed from genre, not measured
  structure: { beatOffset, beatInterval? /* measured s per beat */, introEnd, outroStart, drops: [s], breakdowns: [{start,end}],
               phraseBeats, sections: [{start,end,energy}] } | null,
  // analysis v2 (all optional; local tracks): beats per bar, labelled sections, vocal activity, the analysis version
  meter?: 3 | 4, meterConfidence?, sectionLabels?: [{start,end,label,confidence}], vocalRegions?: [{start,end,confidence}] | null,
  analysisVersion?: 1 | 2,
  remix?: { kind: 'stem-edit' | 'vocal-remix', preset /* null for a vocal remix */, style? /* vocal remix only */,
            sources: [trackId], status: 'ready' | 'stale' }, // only Remix Studio remixes (id 'rx-' + 16 hex), docs/REMIX.md
}
```

### Analysis interface (`src/analysis/index.js`)

```js
analyzeTrack(samples /* Float32Array, mono */, sampleRate, opts?) => {
  duration, bpm, bpmConfidence, beatInterval, beatOffset /* first downbeat, s */,
  key: { tonic: 'A', mode: 'minor', camelot: '8A', confidence },
  energy /* 0..1 */, danceability /* 0..1 */,
  loudness: { rmsDb, peakDb, lufs /* approx. integrated */ },
  structure: { introEnd, outroStart, drops: [s], breakdowns: [{start,end}], phraseBeats, sections: [{start,end,energy}] },
  waveform: [0..1 x 200],  // energy overview for the UI
  // version 2 (ANALYSIS_VERSION, src/analysis/version.js):
  meter: { beats: 3 | 4, confidence },          // 3 only when the accents clearly repeat every 3 beats
  drift: { detected, ms },                       // the music leaves the constant grid by more than 60 ms somewhere
  sectionLabels: [{ start, end, label: 'intro'|'verse'|'chorus'|'build'|'breakdown'|'drop'|'outro', confidence }],
  vocalRegions?: [{ start, end, confidence }],   // only with opts.vocals = { samples, sampleRate } (a vocal stem)
  version: 2
}
```

- **Meter and downbeats.** `detectTempo` autocorrelates the accent of every beat (kick + onset strength) at 3/6 and
  4/8 beats; 3/4 needs a clear win, anything else stays 4/4 (so existing 4/4 results are unchanged). It also returns
  `downbeats[]` (bar starts of the constant grid; not stored, since `beatOffset + k · meter · beatInterval` gives them)
  and the drift check. In 3/4, bars are 3 beats and phrases 24 beats (8 bars) instead of 32.
- **Section labels** (`src/analysis/sections.js`, `labelSections(structure, { duration, bars, vocalRegions })`): a
  heuristic on detectStructure's boundaries and its per-bar energy (`computeBarEnergy`), with an honest confidence
  (verse/chorus without vocal information ≤ 0.4). Repeated choruses are not recognised as repeats.
- **Vocal regions** (`src/analysis/vocals.js`, `detectVocalRegions(vocalStem, sampleRate)`): gated voice-band level plus
  spectral flatness (harmonic = voice) on a separated vocal stem, from Remix Studio (docs/REMIX.md §2).
- **Versioning.** Cached analyses without `version` are version 1 and stay valid. The library lists
  `analysisVersion`; the browser's background queue re-analyses older local tracks after the never-analysed ones
  (`needsAnalysis`, `src/providers/common.js`), using the old analysis until then. A `PUT /api/analysis/:id` keeps the
  stored `vocalRegions` when the new body has none and the length is the same.
- **Merge.** `mergeAnalysis` / `trackFieldsFromAnalysis` keep `beatInterval` and `sections` (transitions and FX timing
  read `structure.beatInterval`, falling back to `60 / bpm`).

## 4. Remote-control protocol (WebSocket `/ws`)

Authentication: the desktop shows a 6-digit **pairing code**. The phone calls `POST /api/pair {code}` and gets a
random 32-byte token, then opens `ws://<host>:<port>/ws?role=remote&token=<token>`. The host page gets its token from
`/api/host-token`, which only answers requests from the same machine (loopback). Tokens are stored in
`data/tokens.json` and can be revoked with "Forget paired phones". For access outside the home network, use a VPN such
as Tailscale; the server is not meant to be exposed to the internet.

**Agents** (FREE-AI §3): a program on this computer, in practice the MCP server for the Claude app (`server/mcp.js`),
fetches the host token from `/api/host-token` and opens `ws://127.0.0.1:<port>/ws?role=agent&token=<host token>`. The
server refuses `role=agent` from other machines (403) and without the host token (401). An agent speaks the remote
protocol below (same commands, acks and state), but is kept apart from phones: at most 4 agents, not counted as
remotes, and "Forget paired phones" does not close them. The MCP server closes its socket after 3 idle minutes and
reconnects on the next tool call. Command ids are only unique per connection: the hub forwards them to the host as
`<connection seq>:<id>` and routes the `ack` back with the client's own id.

Messages are JSON.

Remote → host: `{ "type": "command", "id": "<uuid>", "cmd": "<name>", "args": {...} }`

| cmd | args |
|---|---|
| `start` | `{ mood?: string, text?: string }` |
| `stop`, `pause`, `resume`, `skip` | – |
| `setMood` | `{ mood: string, text?: string }` (mood id, or `"custom"` with `text`) |
| `setVolume` | `{ value: 0..1 }` |
| `setIntensity` | `{ value: 0..1 }` |
| `setEq` | `{ bass, mid, treble }` dB, each −12..+12 |
| `setBassBoost` | `{ enabled: bool, amount: 0..1 }` |
| `setProfile` | `{ id: string }` |
| `setFx` | `{ name: 'reverb'|'delay'|'width'|'compressor'|'loudness'|'filter', enabled: bool, amount: 0..1 }` |
| `saveProfile` | `{ name: string }` (saves current sound settings as a custom profile) |
| `setOutput` | `{ deviceId: string }` (`''` = system default; ≤ 256 chars). Works in every mode; unknown device / unsupported browser → `ack { ok: false, error }` |
| `setJourney` | `{ spec: JourneySpec, text?: string ≤ 500 }`: a complete journey plan designed elsewhere (the Claude app). Validated with `matchesSpecShape` + `normalizeSpec`; while playing it replaces the journey (the current track keeps playing), while stopped it starts a set (start guard applies). No planner call. `result: { label, segments, started }` |
| `queueTracks` | `{ tracks: [{ id, title?, artist? }] (1..20; ids ≤ 128, texts ≤ 200), replace?: bool }`: play these tracks next, in order (library ids, or YouTube video ids with title/artist). `replace` clears the queue first; `[]` + `replace` just clears it. Needs a running set. `result: { queued, skipped: [{ id, reason }], queueLength }` |
| `radio.start` | `{ id: YouTube video id, title?, artist? }` (texts ≤ 200): YouTube Music radio mode. Discovery takes YouTube Music's own radio ("up next") for this seed song instead of genre searches, continuing from recently played tracks when it runs out and falling back to search when it fails; SONARA still orders and mixes. While stopped it starts a set with the saved mood and no planner call (start guard applies); while playing the seed plays next. Needs the YouTube source, else `ack { ok: false }`. `result: { radio, started }` |
| `radio.stop` | `{}`: leave radio mode (the music keeps playing, discovery goes back to the mood). Needs a running set. `result: { stopped }` |
| `radio.search` | `{ q: string 1..200, limit?: 1..20 }`: seed songs from the host's YouTube Music search. `result: { results: [{ id, title, artist, duration, artwork }] }` |

| `like` | `{ trackId?: string ≤ 128, undo?: bool }`: the listener likes the playing track (`{}` = the current track; `trackId` = a track of this set, e.g. `DJState.current.trackId`). `undo: true` removes the like. Needs a running set. `result: { trackId, title, artist, liked: true\|null, skipped: false }` |
| `dislike` | `{ trackId?, undo? }` as `like`: dislikes the track **and skips it** when it is the playing one (a prepared next track is replaced instead; one that is already mixing in is skipped as soon as it becomes the playing track, `skipped: true`). A disliked track is not picked again unless the library would otherwise run dry. `undo: true` removes the dislike (no skip). `result: { trackId, title, artist, liked: false\|null, skipped: bool }` |
| `ban` | `{ trackId?, undo? }` as `like`: never play this track again (not even when the library runs dry); removed from the queue (and `DJState.upcoming`) at once, skipped when playing, replaced when prepared next, skipped on arrival when already mixing in (`skipped: true`). `undo: true` lifts the ban. `result: { trackId, title, artist, liked, skipped, banned: bool }` |
| `rateMix` | `{ good: bool, mix?: DJState.mix.id, undo?: bool }`: the last (or running) mix was good or bad. The DJ uses the moves it was made of more or less often from then on (kept in the taste profile). `undo: true` takes the rating back; `mix` refuses a press that races the next mix. `result: { mix, label, good: true\|false\|null }` |
| `setStyle` | `{ style: 'techno' \| null }`: play every song as techno from now on, starting with the playing one, or as it is again (§5, "Techno style"). Refused where `DJState.restyle.available` is false. `result: { style }` |

Clients should send `trackId` (from `DJState.current.trackId`) with every taste command, so a press that races a track
change can't rate the next track; the desktop does this for Like, Dislike and Never play, and after a Dislike or
Never play that took effect it offers "Undo" (the same command with that `trackId` and `undo: true`).

`start` is refused with a plain-language `error` while the selected source can't play yet (capture mode: extension
missing, decks not open or not connected), the same reason the desktop Start view shows.

Host → remote replies `{ "type": "ack", "id", "ok": bool, "error"?, "result"? }` (`result`: an optional plain object,
forwarded by the hub when its JSON is ≤ 4 KB; phones ignore it) and broadcasts
`{ "type": "state", "state": DJState }` on every change (and at least once per second while playing):

```js
DJState = {
  running, paused, provider: 'local'|'youtube'|'youtube-capture',
  capabilities: { eq, fx, tempo },          // false in YouTube mode, true in local and capture mode
  mood: { id, label, text? }, intensity, energy /* current 0..1 */,
  track: { title, artist, artwork, bpm, key, energy, position, duration } | null,
  upcoming: [{ title, artist, artwork, bpm, key }],
  transition: { inSeconds, style, label } | null,   // label is plain language: "Smooth blend into ..."
  session: { startedAt, elapsed, tracksPlayed },
  volume, eq: { bass, mid, treble }, bassBoost: { enabled, amount },
  profile: string, profiles: [{ id, name, custom }],
  fx: { reverb: {enabled, amount}, delay: {...}, width: {...}, compressor: {...}, loudness: {...}, filter: {...} },
  meters: { peakDb, clipping: bool, limiterReductionDb },
  output: { deviceId, label },              // '' = system default; phones may ignore it
  status: string,
  // Additive (FREE-AI §3.3; phones ignore them), null / [] while stopped:
  journey: { label, durationMin, elapsedMin, targetEnergy,
             segments: [{ from, to, genres, energy: [start, end], bpm: [lo, hi] }] } | null,
  queue: [{ title, artist }],                // tracks waiting from queueTracks, in play order
  radio: { id, title, artist } | null,       // YouTube Music radio mode's seed song (radio.start / radio.stop)
  // Additive, optional (phones may ignore it): "listening ahead", the analysis of the track being prepared next.
  // null while stopped, before the first prepare, and once that track is the one playing.
  next: { title, artist,
          analysis: { status: 'pending'|'running'|'ready'|'estimated'|'failed',
                      progress: 0..1 | null,         // null = unknown (local worker analysis, estimates)
                      phase: 'loading'|'listening'|'analysing' | null,   // capture pre-listen steps
                      bpm: number | null, key: string | null,             // set when 'ready' ('estimated': genre guess)
                      partial: bool } } | null,      // true: capture partial pass (first + last 60 s)
  // Additive (taste learning; phones may ignore it): the playing track's id and the listener's rating of it.
  // null while stopped or while no track plays yet. liked: true = liked, false = disliked, null = not rated.
  current: { trackId: string | null, liked: true | false | null } | null,
  // Additive: the last (or running) performed mix, for rateMix. null when there is none (simple crossfades included).
  mix: { id: number, label: string, good: true | false | null } | null,
  // Additive: techno style (setStyle). state: 'waiting' = finding the beat, 'on' = the drums play, 'unfit' = this song
  // plays as it is. bpm: the tempo it is brought to.
  restyle: { style: 'techno' | null, available: bool, state: 'off' | 'waiting' | 'on' | 'unfit', bpm: number | null }
}
```

Taste learning, exact JSON a phone sends and gets (the hub forwards `result` to phones as well):

```js
// Like the playing track ("Like" button / keyboard L on the desktop):
{ "type": "command", "id": "c7", "cmd": "like", "args": {} }
{ "type": "ack", "id": "c7", "ok": true,
  "result": { "trackId": "3f2a9c0d1e4b5a67", "title": "Glue", "artist": "Bicep", "liked": true, "skipped": false } }
// Dislike = rate + skip ("Dislike" button / keyboard D):
{ "type": "command", "id": "c8", "cmd": "dislike", "args": {} }
{ "type": "ack", "id": "c8", "ok": true,
  "result": { "trackId": "3f2a9c0d1e4b5a67", "title": "Glue", "artist": "Bicep", "liked": false, "skipped": true } }
// Nothing playing:
{ "type": "ack", "id": "c9", "ok": false, "error": "Nothing is playing — start a session first" }
// The next state broadcast shows the rating:
{ "type": "state", "state": { ..., "current": { "trackId": "3f2a9c0d1e4b5a67", "liked": true } } }
```

How the DJ uses it (`src/engine/taste.js`, stored in `data/taste.json` by the server, host-only `GET`/`PUT /api/taste`):
explicit ratings and implicit signals (a track skipped within 30 s of listening = mild negative, a track played
through to its transition = mild positive; a skip after 30 s, a playback failure or a rated track gives no implicit
signal) are kept per track; artist and genre scores are derived from them. The selector adds a bounded taste term
(at most ±0.08 on a 0..1 score; a boost is scaled down by the tempo/harmonic fit, so taste never wins a clashing
mix; the artist-repeat penalty and the 20-track repeat exclusion still apply).

`next.analysis.status`: `pending` = waiting (capture: for a free deck or after a setup problem the session retries),
`running` = being measured (capture pre-listen at 2×, local-file analysis in the worker), `ready` = measured,
`estimated` = genre estimates only (YouTube mode, or a pre-listen that could not measure), `failed` = the track could
not be prepared (the DJ picks another). `progress` is reported in whole-percent steps; the broadcast stays throttled.

Server → client: `{ "type": "hello", "role" }` (`role`: `host`, `remote` or `agent`), `{ "type": "hostStatus", "connected": bool }`.

Server → host only: `{ "type": "agentStatus", "count": n }` whenever the number of connected agents changes (and on
connect when it is not 0). Hosts that don't know the message ignore it.

Server → host only: `{ "type": "pairingCode", "pairingCode", "reason": "regenerated"|"too-many-failures" }` whenever the
pairing code is replaced (after 20 wrong codes within 15 minutes, or on regenerate), so the Settings view can show the
current code. Hosts that don't know the message ignore it.

Close codes sent by the server:

| Code | Meaning | Client should |
|---|---|---|
| `4000` | Host replaced by a newer host connection | stop (another tab took over) |
| `4001` | Pairing revoked ("Forget paired phones") | ask the user to pair again |
| `4401` | Missing, unknown or revoked remote token (sent right after the handshake) | ask the user to pair again |
| `1013` | Server at capacity (more than 16 remotes, or more than 4 agents) | back off and retry; the token is still valid |
| `1001` | Server shutting down | retry later |

Only `4001` and `4401` (plus `1008`, `4003`, `4403`, reserved for auth) mean "pair again"; any other code means "reconnect later".

## 5. Transition strategies

| Strategy | When | What happens |
|---|---|---|
| `blend` | BPM within reach (≤6 % stretch), keys compatible, both tracks analysed | Long phrase-aligned overlap (32 beats); incoming tempo-matched; bass swapped at a phrase boundary so the two bass lines never play at once. |
| `bassSwap` | BPM close but keys clash | Short overlap (16 beats), mids lowered on both, hard bass swap on the downbeat. |
| `filter` | BPM too far apart for stretching, similar energy | High-pass sweep out on A, short 8-beat overlap with B rising from a low-pass. |
| `echoOut` | Big jump in tempo/genre, or the energy drops | A's last beat echoes out; B starts on its first downbeat. |
| `cut` | High energy and B has a drop near its start | Hard cut on the phrase boundary straight into B's drop. |
| `crossfade` | YouTube mode (volume is the only control) | Equal-power volume crossfade over the outro, timed from estimated outro length. |

### Performed transitions (`src/engine/performance.js`)

With EQ, effects and two analysed tracks in 4/4, the session does not play one of these recipes but improvises: the
mix is put together from one move per slot, and the closest style above is only its label.

| Slot | Moves |
|---|---|
| Entry of the new track | blend, percussion only, filter opening, off-beat chops, straight on the drop |
| Set-up of the old one | ride, thinning out, outro loop (8 → 4 beats), beat juggle |
| Tension | none, loop roll (1 → ½ → ¼ beat), riser, bass gap |
| Handover | bass swap, rolling swap, bass trade |
| Exit | fade, echo, reverb, filter sweep, cut, chops, stutter |

- **Choice**: weighted by what the analysis heard (is the ending repetitive, where do melodies or vocals overlap, do the
  bass rhythms fit, keys, energy up or down, set intensity). The moves of the last six mixes are held back, and calm
  sets have a small budget for flashy ones.
- **The whole night** (`journey.js` `setMoment`): the budget follows the journey's energy curve. Smooth mixes while it
  warms up, nothing big in the last six minutes before a peak, then the big moments, never two in a row. Journeys that
  stay calm have a lower ceiling.
- **The listener's opinion**: `rateMix` marks every move of a mix as good or bad in the taste profile; their weights
  move between 0.4 and 2.5 times the normal one. No move ever disappears.
- **Timing**: the new track is cued so that its drop or the end of its intro lands on the handover, which sits on a
  phrase boundary of the old track. The session hands a plan over 0.4 s early and the performer starts it on the exact
  beat. The echo follows the tempo.
- **Techno style** (`src/engine/restyle.js`, `src/audio/drumMachine.js`, `src/providers/beatLayer.js`): any analysed 4/4
  song is brought to 127..134 BPM (pitch kept; slow songs may count double; any two songs in that range can be beat-matched), loses its low end and ducks under a
  synthesised kick, with clap, hats, breaks where the song is quiet, and an off-beat bass on the root of its key.
  Transitions are planned in played time and translated back, so the DJ mixes the songs as if they had always been that
  fast, and the drums run on through the mix (they pause while an echo out or a cut changes the tempo). On a YouTube Music
  tab the drum machine only starts once the song's beat has been heard (`soundDelay.js`); it listens again every 10 s and follows slowly; without a clear beat for 30 s it goes silent. Songs in 3/4 and live recordings that wander more than 90 ms off a
  constant beat play as they are.
  `scripts/render-techno.mjs` renders a song this way to a file. Not in the embedded YouTube player or the phone app.
- **Playing on** (`src/engine/encore.js`, `src/providers/rewind.js`): when the next song is still not ready about 40 s
  before the end of this one (a long pre-listen on YouTube Music), the session plans a jump back on the song's own
  beat, from its outro (or shortly before its end) to a drop or whole phrases 45..150 s earlier, and brings it into
  techno style meanwhile when it fits. The performer does the jump under a one-bar slip loop: the song is moved
  underneath, set right to within 15 ms of the beat that goes on in the loop (another seek, or a moment a little faster
  or slower, which nobody hears then), and the loop lets go on a downbeat; the drums keep their beat meanwhile. Up to
  three times a song; a next song that turns up first is mixed in as planned. Needs the beat loopers (not the embedded
  YouTube player or the phone app) and a steady beat.
- **YouTube Music full mixing** corrects for the delay between what a deck tab reports and what is heard
  (`src/audio/beatLag.js`, `src/providers/soundDelay.js`): it records a few seconds of a playing deck before its fader,
  finds the beats and compares them with the beat grid. Cuts and the beat lock use the corrected position, and the next
  tab is told to play as much earlier as tabs needed to start before. Unclear beats change nothing.
- **Safety**: moves write onto shared automation lanes that refuse conflicts, two bass lines never play together, and
  when the beats are still more than 0.12 beats apart four beats before the handover the performer changes to a short
  echo exit (`bailout`). If no combination fits, the recipe table above applies.
- **Loops** are made on the deck's output (`src/audio/looper.js`, an AudioWorklet): the track runs on underneath, and
  files and captured tabs behave the same. Without the worklet (the phone app) the loop moves are left out.
- **Analysis** version 3 adds a per-bar profile (`mix`: bass, melody, repetition, groove). Local tracks are analysed
  again in the background; cached YouTube analyses work without it, with neutral assumptions.

`node scripts/render-transition.mjs songA songB` writes the old recipe and several performances to audio files and
measures them (beat error, bass clash, loudness dips). Use it to judge changes by ear.

## 6. Known limitations

- YouTube mode can't beatmatch, EQ or apply effects (see §1). Some YouTube videos refuse embedding (errors 101/150); the session skips them automatically.
- YouTube discovery without `YOUTUBE_API_KEY` uses an unofficial endpoint that can change without notice.
- **YouTube capture mode** (full mixing on YouTube Music):
  - Needs Chrome/Chromium 116+ with the SONARA Capture extension, and the SONARA page on `http://localhost` or
    `http://127.0.0.1`. Firefox and Safari can't do it.
  - Chrome only grants tab capture after the user invokes the extension on each deck tab: **one click per deck per
    browser session** (toolbar icon, Alt+Shift+S or the right-click menu). After a SONARA reload the decks usually
    reconnect without a click; after closing a deck tab or leaving YouTube Music the click is needed again, and the
    performer re-asks for it on its own (Chrome brings that deck tab to the front, even mid-set).
  - Only one local page owns the decks (the first that opened them); another page gets `NOT_PAIRED` until the user
    clicks the SONARA icon while that page is in front.
  - **Ads** play in the deck tabs (they are ordinary YouTube Music tabs). SONARA never mixes into a deck showing an
    ad (it waits up to 90 s, then postpones the mix while the current track plays on), ducks a live deck that hits
    one and moves to the prepared next track. Ads still break the flow; YouTube Premium avoids them.
  - **Pre-listen analysis**: each next track is played once on the idle deck, muted, at 2× without pitch correction,
    and recorded (the recording is the track sampled at half the record rate, so it is analysed at `recordRate / 2`).
    A full pass takes half the track's length; when the live track ends sooner, a partial pass (first + last 60 s)
    gives tempo, key, intro and outro but no drops in the middle, and the result is kept only for the session. Full
    results are cached as `analysis/yt-<videoId>.json`. If the pre-listen can't finish (silence, repeated ads), the
    track falls back to genre estimates.
  - Tempo changes use the tab's `playbackRate`; beat phase is corrected from the tab's ~10 Hz position reports, so
    phase lock is looser than with local files. Deck tabs must stay at full volume (muting a tab silences its capture).
  - The deck agent drives YouTube Music's internal player; a YouTube Music update can break it.
- **Output device**: needs `AudioContext.setSinkId` or `HTMLMediaElement.setSinkId` (Chrome/Edge). The plain YouTube
  mode can't be routed (its IFrame players bypass the mixer). Device names appear only after a one-time microphone
  permission.
- Tempo matching uses the browser's built-in pitch-preserving time-stretch (`preservesPitch`), which sounds clean up to about ±8 %.
- Analysis is heuristic: BPM is reliable for steady electronic music, less so for rubato or live recordings; keys are estimated with ~70–80 % accuracy, like most key detectors.
- Remote access outside the local network needs a VPN (e.g. Tailscale). The protocol uses plain `ws://`, protected by pairing tokens only.
