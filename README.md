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
- **Local audio analysis**: BPM, key, energy, danceability, intro/outro, drops and breakdowns, meter (4/4 or 3/4) and
  labelled sections (intro, verse, chorus, build, breakdown, drop, outro) are computed in your browser by SONARA's own
  signal processing and cached on disk. Nothing is uploaded. Tracks analysed by an older SONARA are re-analysed
  quietly in the background.
- **Sound shaping**: 8 sound profiles (Club, Hard Bass, Subwoofer, Techno, Festival, Studio, Balanced, Night) and your
  own custom ones, bass/mid/treble, bass boost, 10-band graphic EQ, 2 parametric bands, reverb, delay, stereo width,
  compressor, loudness normaliser and filter. A limiter, a safety monitor and a soft clipper protect your speakers.
- **Phone remote** (Android): start/stop, pause, skip, mood, volume, intensity and sound settings over your Wi-Fi,
  secured with a 6-digit pairing code.
- **Self-healing playback**: unplayable or broken tracks are skipped without interrupting the music; a session
  survives a browser reload for two hours (it remembers what it played). Small libraries keep playing: when every
  track has been heard, the least recently played ones come back.
- **Remix Studio** (your own music): instrumentals, acapellas, rebalanced mixes and extended drums-only intros, made
  on your computer by stem separation (Demucs) and played in sets like any other track. See [Remix Studio](#remix-studio).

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

Settings live in `data/` (git-ignored): `config.json` (music folder, AI planner), `tokens.json` (paired phones) and
`analysis/` (the analysis cache). Set `PORT` to use another port.

### AI planner for "Describe a vibe": free local AI, Claude, or built-in

When you describe a vibe in your own words, an AI turns it into an energy journey (genres, tempo and energy per
phase, search queries). **Settings → AI planner** chooses who does that:

| Planner | Cost | What it needs |
|---|---|---|
| **Auto** (default) | free when a local model runs | a described vibe goes to the local model, then Claude (if configured), then the built-in parser; presets use Claude if configured, else their built-in shapes (they never wait for a local model) |
| **Local AI** | free, private: nothing leaves your computer | [Ollama](https://ollama.com) or [LM Studio](https://lmstudio.ai) running on this computer |
| **Claude API** | paid API usage | `ANTHROPIC_API_KEY`, or `ant auth login` once (the Anthropic CLI profile is picked up automatically); restart the server after setting it |
| **Built-in** | free | nothing: SONARA's own mood parser, which understands phrases such as "start X … build into Y", "gradually", "never lose momentum" and "late-night drive" |

Whatever goes wrong (no model running, a slow or confused model, no credentials), SONARA quietly falls back to the
built-in parser, so the music always starts.

**Free local AI in one click**

Open **Settings → AI planner** in SONARA (or the welcome guide's AI step) and press **Set up free AI**. One progress
bar walks through the steps in plain words:

1. Windows, if Ollama is missing: SONARA downloads the official installer (`https://ollama.com/download/OllamaSetup.exe`),
   checks its Authenticode signature (it must be valid and signed by Ollama), and installs it silently for your Windows
   user (no admin rights). If the check or the install fails, SONARA doesn't run it and links to ollama.com/download
   instead. On macOS, install Ollama from ollama.com/download first. On Linux, run
   `curl -fsSL https://ollama.com/install.sh | sh` first. SONARA never runs that command for you.
2. SONARA starts Ollama on this computer only (`127.0.0.1`). It also allows the SONARA browser extension's origins, so
   the extension can use the same model. On Windows it saves that for your user (`OLLAMA_ORIGINS`), so it still
   works after a restart. If Ollama was already running without them, SONARA restarts it once. If the extension
   says Ollama blocks it, press **Set up free AI** again: the button stays until that is fixed.
3. If the recommended model (`qwen2.5:3b`, about 2 GB) is missing, SONARA downloads it. If you already have another
   chat model, SONARA uses that one instead.
4. SONARA selects it (**Local AI**, Ollama, that model), saves the setting, runs **Test** and shows
   **Free AI is ready ✓**.

You can cancel at any time. Pressing the button again continues where it stopped, and a partly downloaded installer or
model is resumed. The server runs the setup, so closing or reloading the page doesn't stop it, and the page picks the
progress up again. After a reboot, SONARA starts the installed Ollama when SONARA itself starts, but only when the saved
setting uses Ollama. It never downloads anything by itself. The separate **Start Ollama** / **Download recommended
model** buttons and the model list are under **Advanced**.

**Free local AI by hand**

1. Install [Ollama](https://ollama.com) and download a model: `ollama pull qwen3:8b` (any 7-14B instruct model works,
   for example `llama3.1:8b` or `qwen2.5:7b`; the one-click `qwen2.5:3b` is faster but plans a little less carefully).
   Ollama serves on port 11434 by itself.
   Or use LM Studio: download a model, then **Developer → Start server** (port 1234).
2. In SONARA open **Settings → AI planner**, keep **Auto** (or pick **Local AI**) and press **Refresh**. SONARA finds
   what is running and picks a model; choose another one in the **Model** list if you like.
3. Press **Test**. It shows something like `Planned "Sunset to midnight" in 8.4 s with qwen3:8b`, or why it failed.

The first request can take 10-60 s while the model loads from disk. A plan gets at most 140 s in total: the local
model gets up to 120 s, and in Auto, Claude (if configured) only gets the time that is left (it is
skipped when less than 20 s remain); after that SONARA uses the built-in parser. If you leave the page, the
request is cancelled. Local AI is only ever contacted on this computer (`127.0.0.1`, `localhost` or `[::1]`).
Ollama "cloud" models (names ending in `-cloud`) run on ollama.com, so SONARA marks them "(cloud)" and never picks
one automatically; embedding models are not listed, since they cannot plan. The choice is saved in
`data/config.json` (key `ai`); `SONARA_AI_PROVIDER=auto|local|claude|builtin` overrides it at startup.
`/api/health` reports which planner is active (the model name only to this computer and paired devices). How the
planner routing works is described in [docs/FREE-AI.md](docs/FREE-AI.md).

### Control SONARA from Claude (Claude Desktop or Claude Code, no API key)

SONARA includes an MCP server, so the Claude app can DJ with your normal Claude subscription: read what is playing,
start, stop, pause and skip, set the vibe, set intensity, volume and sound, queue specific tracks, and hand SONARA a
complete journey that Claude designs itself (Claude designs the arc; SONARA picks, beat-matches and mixes the tracks).
It uses your Claude plan's normal limits and needs no API key.

This is separate from SONARA's own "Describe a vibe" box, which never uses the Claude app: here you ask Claude, and
Claude hands the plan to SONARA.

Before you connect Claude:

1. Use **Node.js 22 or newer** and run `npm install` in the Sonara folder (again after every update: the MCP server
   needs `@modelcontextprotocol/sdk`, which `npm start` does not).
2. Start SONARA (`npm start`), open http://localhost:4870 (the DJ runs in that page) and **click anywhere in the
   SONARA page once**. Browsers only play sound after a click on the page; until then Claude can start a set but you
   hear nothing, and Claude tells you to click.

The MCP server only talks to SONARA on this computer. If Claude can't find `node` (or finds an older one), put the
full path to a Node 22+ `node` in `command` (e.g. `"C:\\Program Files\\nodejs\\node.exe"`; `which node` shows it on
macOS/Linux). If you changed `PORT`, set `SONARA_URL` to the same port.

**Claude Desktop:** edit `claude_desktop_config.json` (Windows: `%APPDATA%\Claude\claude_desktop_config.json`, macOS:
`~/Library/Application Support/Claude/claude_desktop_config.json`; or **Settings → Developer → Edit Config**), add
the `sonara` entry with the real path to your Sonara folder, then fully quit and reopen Claude Desktop:

```json
{
  "mcpServers": {
    "sonara": {
      "command": "node",
      "args": ["C:\\path\\to\\Sonara\\server\\mcp.js"],
      "env": { "SONARA_URL": "http://127.0.0.1:4870" }
    }
  }
}
```

**Claude Code:**

```bash
claude mcp add sonara --scope user -e SONARA_URL=http://127.0.0.1:4870 -- node /path/to/Sonara/server/mcp.js
```

Then ask Claude, for example: "Plan a 60-minute sunset set that starts with deep house and peaks with melodic techno,
then start it." `npm run mcp` starts the same server by hand; to try it without Claude, run
`npx @modelcontextprotocol/inspector node server/mcp.js`.

If Claude shows the `sonara` server as failed, run `npm install` again and check `node --version` (22+). Each Claude
session keeps a connection to SONARA while it uses it and closes it after a few idle minutes (at most 4 at once).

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

While a plain YouTube set plays, the two YouTube players (they are the decks: the music comes from them) sit in a
small dock in a bottom corner. YouTube's terms require them to stay visible and at least 200×200 pixels, so they can't
be hidden, but they never cover anything: the page scrolls in the area above the dock's strip, and dialogs, drawers and
messages stop above it. Use the buttons beside the players to **minimise** them (both shrink to 200×200) or **expand** them
again, and to **move** the dock to the other bottom corner. SONARA remembers the choice on this computer, and the music
keeps playing while you change it. On a phone, or in a short window such as a phone turned sideways, the players sit at the end of the page
instead; when the Sound drawer or a dialog opens there, the page scrolls so it doesn't cover them.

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
notes. In short: phone and computer on the same Wi-Fi, then scan the QR code in **Settings → Phone remote** with the
phone camera (or in the app), or type the address shown there (for example `192.168.1.20:4870`) and the pairing code.
The QR opens a small `/link` page that hands the code to SONARA Remote; the code stays in the URL fragment, so it never
reaches a server log ([docs/QR-LINKING.md](docs/QR-LINKING.md)). "Forget paired phones" in Settings revokes every phone.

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

## Remix Studio

The **Remix** tab makes new versions of your own music files: Instrumental, Acapella, Rebalance (each of vocals,
drums, bass and other sounds louder or quieter) and Extended intro (8 to 64 bars of the track's own drums before the
whole track). **Vocal remix** keeps the track's vocals and builds a new club version around them: a generated beat in
one of nine styles (house, deep house, tech house, techno, melodic techno, progressive house, drum and bass, hip-hop,
R&B), a beat-only DJ intro and outro, builds, drops and a breakdown on the track's phrases, and a mix chain that ends
at club loudness (sliders for intensity, vocal level, beat, effects and energy; drum mode and mix blocks under
Advanced). Remixes stay on your computer, keep a beat grid (the source's, or the vocal remix's exact tempo), and you
can add them to the running set.
While making a remix, SONARA also finds where the vocals are (from the separated vocal stem) and stores these vocal
regions with the source track's analysis.
**Mashup** puts the vocals of one of your tracks over the music of another: **Suggest pairs** ranks pairs from your
analysed library with a compatibility meter, the key shift and tempo change it needs, and the reasons in plain words
(pairs that would clash are never offered). **Automatic** chooses whether SONARA prepares remixes during a set by
itself: Off, Suggest (the default: prepares them, you add them) or Automatic. Finished remixes have an Original / Remix
A/B toggle for listening and, for vocal remixes, a coloured arrangement strip.

The first time, press **Set up remix engine**: SONARA installs a private Python with PyTorch and Demucs in your user
folder (about 3.9 GB with an NVIDIA graphics card, about 1 GB on the processor only; the page shows the size first).
The separation model is downloaded from its original source on first use: its author has stated no licence for it, so
it is for personal use only and never bundled with SONARA. YouTube tracks can't be remixed.

SONARA uses the fastest part of your computer that works, measured once during the setup: an NVIDIA graphics card
first, else the laptop's own Intel graphics (through OpenVINO), else its NPU when it is faster than the processor, else
the processor. The same order applies to the free AI planner (Settings → AI planner). To compare the devices yourself,
run `npm run benchmark:ai` when no set is playing (it keeps the graphics and the NPU busy for a few minutes).

Details, routes and settings (`remix.enabled`, `remix.stemCacheGB`, `remix.runtimeDir` in `data/config.json`):
[docs/REMIX.md](docs/REMIX.md). With the engine set up, `npm run remix:check` renders a short synthetic vocal remix
with the real engine and checks its tempo, loudness and true peak. `npm run remix:eval` renders a fixed listening-evaluation set of your own tracks
and writes a blind rating sheet ([docs/remix-eval.md](docs/remix-eval.md)).

## Updates

SONARA updates itself from the [GitHub releases](https://github.com/Csabika-dev/SONARA-AI-DJ/releases). Start it with
`npm start` or `start-sonara.cmd`: both run a small launcher (`server/launcher.js`) that starts SONARA again after an
update. About 30 seconds after start, and then every 6 hours, SONARA checks for a newer release.

- **A git checkout** is updated with `git fetch` of the release tag and a fast-forward merge. It is not updated when
  you have edited tracked files or have your own commits; then run `git pull` yourself.
- **A downloaded copy** gets the release archive, which is checked and copied over the SONARA folder. `data/`,
  `node_modules/` and `.git/` are never touched, and you can keep more paths with `"update": { "keep": ["web/my.css"] }`
  in `data/config.json`. If a file cannot be replaced, every file is put back.
- When `package.json` changed, SONARA runs `npm install` for you.

**Settings → Updates** chooses what happens: **Install automatically** (the default), **Only tell me** or **Off**.
Nothing is installed while a set is playing: SONARA waits until the set stops, then restarts, and the open page
reloads by itself (and reloads the Capture extension). If you started SONARA with `node server/index.js`, close and
start it again to finish an update. The phone app: download the newest `sonara-remote.apk` from the latest release.

## Tests

```bash
npm test
```

Runs every `test/*.test.js` and `mobile/test/*.test.js` file with Node's built-in test runner (`node:test`). One area
at a time: `node --test test/engine-*.test.js` (also `audio-`, `analysis-`, `capture-` (the extension), `providers-`, `remix-`, `server-`, `web-`).
The Remix Studio tests use a fake Python worker, so no Python is needed.

## Project layout

```
server/            Node HTTP + WebSocket server (no framework): REST API, library scan and tags, pairing/auth,
                   YouTube search, AI planner (local model / Claude), MCP server for the Claude app, phone hub;
                   updater.js (self-update from GitHub releases) and launcher.js (`npm start`, restarts after updates);
                   server/remix/ = Remix Studio (Python runtime setup, worker.py, job queue, stem cache, remixes, worker_thread analysis)
web/               Desktop app (the "host"): index.html, app.js (bootstrap), controller.js (every command), ui/ views,
                   analysis-worker.js
src/remix/         Remix Studio recipes (pure): presets, recipe ids, render plans, the remix's beat grid; vocal remix:
                   beats.js (styles, patterns), kit.js (drum synth), arrange.js (phrases, sections), mix.js (mix
                   chain), vocalRemix.js (settings, RenderPlan)
scripts/           remix-sidecar-check.mjs (manual check of the real remix engine, `npm run remix:check`)
src/ai/            Journey-plan schema and the local AI client (Ollama, LM Studio), shared by server, web and extension
src/engine/        The DJ brain (pure JS, Node-testable): moods, journeys, track selection, transitions, FX automation,
                   the DJSession
src/audio/         Web Audio engine (two decks, EQ, effects, limiter, safety) and its pure helpers (profiles, curves)
src/analysis/      Offline signal analysis: tempo, meter, key, energy, loudness, structure, section labels, vocal regions
src/providers/     Catalogs (discovery) and performers (playback) for local files, YouTube and YouTube capture
                   (captureBridge/capturePerformer/captureCatalog), API client, analyzer
mobile/            Android remote (Expo / React Native)
extension/         SONARA Capture Chrome extension; extension/legacy/ = the old auto-DJ extension
site/              Project website
docs/              ARCHITECTURE.md (design, protocol, limitations), CONTRACTS.md (module interfaces), REMIX.md
                   (Remix Studio), FREE-AI.md
test/              node:test suites, one file per area
```

Plain JavaScript ES modules, no build step. Runtime dependencies: `@anthropic-ai/sdk`, `@modelcontextprotocol/sdk` (the Claude app bridge) and `zod`, server only.

## License

Copyright (C) 2026 SONARA contributors.

SONARA is free software under the **GNU General Public License v3.0** ([LICENSE](LICENSE)): you can use, change and share it, and anyone who shares a changed copy, for free or paid, has to publish their source code under the same license.

YouTube, YouTube Music and the music you play are owned by their respective rights holders; SONARA does not include or redistribute any music.
