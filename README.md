# SONARA

**One button. One mood. An entire DJ performance.**

SONARA is an autonomous AI DJ. Pick a mood (or describe one in your own words), press START, and it plays a whole
set: it plans an energy journey, chooses every track, and mixes from one into the next the way a DJ would, with
tempo-matched blends, bass swaps, filter sweeps and echo-outs. You control it from the desktop app or from your
Android phone.

It runs on your own computer: a small Node server, a desktop web app in your browser, and an optional phone remote.

## Features

- **16 moods**, from Club, Techno and Deep House to Chill, Late Night and Focus, plus **Describe a vibe**
  ("start melodic, build into peak-time techno, never lose momentum").
- **Energy journeys**: every mood has an energy and tempo curve over the set; an intensity slider pushes it up or down.
- **Track selection** with a 2-step look-ahead: tempo, harmonic (Camelot) compatibility, energy, genre, artist
  variety and flow are all weighed, and every pick comes with its reasons.
- **Real DJ transitions** (your own music): phrase-aligned blends with tempo matching and a bass swap so two bass lines
  never play together, short bass-swap mixes for clashing keys, filter sweeps, echo-outs and hard cuts into drops.
  Beat phase is kept locked during the overlap.
- **Local audio analysis**: BPM, key, energy, danceability, intro/outro, drops and breakdowns are computed in your
  browser by SONARA's own signal processing and cached on disk. Nothing is uploaded.
- **Sound shaping**: 8 sound profiles (Club, Hard Bass, Subwoofer, Techno, Festival, Studio, Balanced, Night) and your
  own custom ones, bass/mid/treble, bass boost, 10-band graphic EQ, 2 parametric bands, reverb, delay, stereo width,
  compressor, loudness normaliser and filter. A limiter, a safety monitor and a soft clipper protect your speakers.
- **Phone remote** (Android): start/stop, pause, skip, mood, volume, intensity and sound settings over your Wi-Fi,
  secured with a 6-digit pairing code.
- **Self-healing playback**: unplayable or broken tracks are skipped without interrupting the music; a session
  survives a browser reload for two hours (it remembers what it played). Small libraries keep playing: when every
  track has been heard, the least recently played ones come back.

## Quick start

You need [Node.js](https://nodejs.org) 22 or newer and a Chromium-based browser (Chrome, Edge) or Firefox.

```bash
npm install
npm start
```

Then open **http://localhost:4870** on the same computer.

1. Open **Settings** (gear icon) and set your **music folder** (SONARA uses your `Music` folder if it exists). It
   scans MP3, FLAC, WAV, OGG, M4A, AAC and Opus files and analyses them in the background; the status line shows the
   progress.
2. Pick a mood, press **START**.

Keys: **Space** pauses or resumes, **→** skips, **Esc** closes the Sound drawer.

Settings live in `data/` (git-ignored): `config.json` (music folder), `tokens.json` (paired phones) and
`analysis/` (the analysis cache). Set `PORT` to use another port.

### Optional: Claude for "Describe a vibe"

With Claude, SONARA turns any free-text description into an energy journey (genres, tempo and energy per phase,
search queries). Give the server credentials in one of two ways, then restart it:

- set `ANTHROPIC_API_KEY` in the environment, or
- run `ant auth login` once (the Anthropic CLI profile is picked up automatically).

Without credentials (or if a request fails), SONARA uses its built-in mood parser, which understands phrases such as
"start X … build into Y", "gradually", "never lose momentum" and "late-night drive". Settings shows which one is active.

### Optional: YouTube Data API key

```bash
YOUTUBE_API_KEY=... npm start        # PowerShell: $env:YOUTUBE_API_KEY="..."; npm start
```

With a key, YouTube discovery uses the official YouTube Data API v3 (10,000 quota units a day; a search costs 100).
Without one it uses YouTube Music's own web search, which is unofficial and may change without notice.

## Three sources: Your music, YouTube Music, YouTube Music (full mixing)

Choose the source on the Start screen.

| | Your music | YouTube Music | YouTube Music (full mixing) |
|---|---|---|---|
| Where the music comes from | Files in your music folder, streamed by the local server | YouTube Music songs played in the official YouTube IFrame player | Two YouTube Music tabs ("SONARA Deck A/B") whose live audio is captured by the SONARA Capture extension |
| Needs | Nothing extra | Nothing extra | Chrome 116+ with the [SONARA Capture extension](extension/README.md), one click per deck each session; YouTube Premium recommended |
| Beatmatching and tempo change | Yes (pitch-preserving, about ±8 %) | No | Yes (the tab's own pitch-preserving playback rate) |
| BPM, key and structure | Measured by SONARA's analysis | Estimated from the genre (flagged as estimated) | Measured by a 2× "pre-listen" of each next track on the idle deck (or a partial first/last 60 s pass when time is short) |
| Transitions | Blend, bass swap, filter, echo out, cut | Equal-power volume crossfade | Blend, bass swap, filter, echo out, cut |
| EQ, bass boost, effects, profiles | Yes | No (the Sound drawer explains why) | Yes |

The limits of the plain YouTube mode are deliberate. YouTube's terms forbid extracting or modifying the audio outside
its player, and the player is cross-origin, so its audio can't be routed through Web Audio. SONARA can only set each
player's volume and timing. Some videos refuse embedding; SONARA skips them automatically.

**Full mixing** works differently: YouTube Music plays in its own tabs, and Chrome's tab capture (which you allow
with one click on the SONARA icon per deck tab) hands their live audio to SONARA's mixer. Nothing is downloaded or
saved. To set it up, pick "YouTube Music (full mixing)" and follow the checklist under the source switch:
install the extension → **Open decks** → **Connect decks** (click the SONARA icon, press **Alt+Shift+S**, or use the
right-click menu on each deck tab when Chrome brings it to the front). Ads in a deck tab are detected: SONARA never
mixes into an ad and moves away from a deck that starts one, but ads still interrupt the flow, so Premium is
recommended. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) §6 for all known limitations.

## Audio output

**Settings → Audio output** picks the speakers or headphones SONARA plays through (for example a USB DJ interface),
separately from your system default. The choice is remembered and re-applied on every start; if the device is
unplugged SONARA falls back to the system default with a notice and switches back when it returns. If the list
shows "Output device 1, 2…", click **Show device names**: Chrome only reveals device names after a one-time
microphone permission, which SONARA uses for nothing else (it stops the microphone immediately). Works in Chrome and Edge
(other browsers show the picker only if they support choosing an output); the plain YouTube mode can't be routed (its players are outside SONARA's mixer). Phones can switch it too
(`setOutput`).

## Phone app

The Android remote lives in [`mobile/`](mobile/README.md): build or install instructions, how to pair, and firewall
notes. In short: phone and computer on the same Wi-Fi, enter the address shown in Settings (for example
`192.168.1.20:4870`) and the pairing code. "Forget paired phones" in Settings revokes every phone.

The server is meant for your home network. For access from outside, use a VPN such as Tailscale; don't expose the
port to the internet.

## SONARA for YouTube Music (Chrome and Firefox extension)

[`extension-ytm/`](extension-ytm/README.md) is a standalone extension that turns YouTube Music itself into a two-deck
DJ: real tempo matching (pitch-preserving), beat-locked blends, bass swaps and EQ, track picks from your likes, your
playlists or a mood. Build it with `npm run build:ytm`, then:

- **Chrome / Edge:** `chrome://extensions` → Developer mode → Load unpacked → `extension-ytm/dist/chrome`
- **Firefox:** `about:debugging#/runtime/this-firefox` → Load Temporary Add-on → `extension-ytm/dist/firefox/manifest.json`
  (grant access to music.youtube.com, www.youtube.com and www.youtube-nocookie.com when asked)

Open music.youtube.com and use the SONARA button. `npm run test:ytm` runs its tests and `npm run lint:ytm` checks the
Firefox build.

## Chrome extensions

[`extension/`](extension/README.md) holds the SONARA Capture extension used by "YouTube Music (full mixing)" (install
steps and privacy notes in its README). The original "YT Music Auto DJ" Chrome extension,
which mixed directly inside the YouTube Music tab, is kept in [`extension/legacy/`](extension/legacy/README.md).

## Tests

```bash
npm test
```

Runs every `test/*.test.js` and `mobile/test/*.test.js` file with Node's built-in test runner (`node:test`). One area
at a time: `node --test test/engine-*.test.js` (also `audio-`, `analysis-`, `capture-` (the extension), `providers-`, `server-`, `web-`).

## Project layout

```
server/            Node HTTP + WebSocket server (no framework): REST API, library scan and tags, pairing/auth,
                   YouTube search, Claude planner, phone hub
web/               Desktop app (the "host"): index.html, app.js (bootstrap), controller.js (every command), ui/ views,
                   analysis-worker.js
src/engine/        The DJ brain (pure JS, Node-testable): moods, journeys, track selection, transitions, FX automation,
                   the DJSession
src/audio/         Web Audio engine (two decks, EQ, effects, limiter, safety) and its pure helpers (profiles, curves)
src/analysis/      Offline signal analysis: tempo, key, energy, loudness, structure
src/providers/     Catalogs (discovery) and performers (playback) for local files, YouTube and YouTube capture
                   (captureBridge/capturePerformer/captureCatalog), API client, analyzer
mobile/            Android remote (Expo / React Native)
extension/         SONARA Capture Chrome extension; extension/legacy/ = the old auto-DJ extension
site/              Project website
docs/              ARCHITECTURE.md (design, protocol, limitations) and CONTRACTS.md (module interfaces)
test/              node:test suites, one file per area
```

Plain JavaScript ES modules, no build step. Runtime dependencies: `@anthropic-ai/sdk` and `zod`, server only.

## License

Copyright (C) 2026 SONARA contributors.

SONARA is free software under the **GNU General Public License v3.0** ([LICENSE](LICENSE)): you can use, change and share it, and anyone who shares a changed copy, for free or paid, has to publish their source code under the same license.

YouTube, YouTube Music and the music you play are owned by their respective rights holders; SONARA does not include or redistribute any music.
