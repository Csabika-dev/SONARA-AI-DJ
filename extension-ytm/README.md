# SONARA for YouTube Music

A browser extension for **Chrome 121+** and **Firefox 140+** that turns [music.youtube.com](https://music.youtube.com)
into a DJ that mixes for you:

- **Two decks** with tempo matching that keeps the pitch, and beats locked together.
- **Transitions on the phrase**: bass swaps, EQ blends, filter sweeps, echo outs and harmonic key choices, picked to
  fit the mood and its energy curve.
- **Your taste**: mix from a mood, one of your playlists, your Liked songs, a pasted playlist link or artists you like.
  Choose "Stick to the source" or "Source + similar". Skips, likes and dislikes teach it.
- **No server, no account**: everything runs in the browser. Track analysis (BPM, key, phrases) happens while the
  current song plays and is kept in the extension's storage.

How it works, in one paragraph: SONARA adds a panel to YouTube Music with two small YouTube players (the decks). Each
deck has its own audio chain (EQ, filters, echo, limiter) and runs at its own tempo. While one song plays, the next one
is "pre-listened" at double speed on the idle deck with its volume at zero, so SONARA knows its beats and phrases
before the mix starts. The full design is in [DESIGN.md](DESIGN.md).

---

## Build

From the project root (needs Node 22 or newer):

```sh
npm install
npm run build:ytm        # → extension-ytm/dist/chrome and extension-ytm/dist/firefox
```

Other commands:

| Command | What it does |
|---|---|
| `npm run build:ytm` | Development build (readable code with source maps) for both browsers. |
| `npm run package:ytm` | Production build (minified) plus `dist/sonara-ytm-chrome.zip` and `dist/sonara-ytm-firefox.zip`. |
| `npm run export:ytm` | Production build, then copies everything to `Desktop\SONARA for YouTube Music\` (see below). |
| `npm run lint:ytm` | Runs Mozilla's `web-ext lint` on the Firefox build (expect 0 errors). |
| `npm run test:ytm` | Runs the extension's tests (`test/ytm-*.test.js`). |
| `npm run run:ytm:firefox` | Starts a clean Firefox with the extension loaded and YouTube Music open. |
| `npm run icons:ytm` | Regenerates the icons in `icons/`. |
| `node extension-ytm/scripts/sign-firefox.mjs` | Production build, then signs it on addons.mozilla.org (unlisted) → a permanently installable `.xpi`. See [docs/FIREFOX-SIGNING.md](../docs/FIREFOX-SIGNING.md). |
| `node extension-ytm/scripts/bump-version.mjs patch` | Raises the version in `manifest/base.json` (`patch`, `minor`, `major` or an exact version). |

## Install in Chrome (or Edge, Brave)

1. Run `npm run build:ytm` (or `npm run export:ytm`).
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the folder `extension-ytm/dist/chrome`
   (or `Desktop\SONARA for YouTube Music\chrome` if you used `export:ytm`).
4. Open [music.youtube.com](https://music.youtube.com). Click the purple round **SONARA** button at the bottom right,
   or the SONARA icon in the toolbar (pin it from the puzzle-piece menu).

## Install in Firefox

Firefox 140 or newer (current release or ESR 140).

**Quick test (temporary, removed when Firefox restarts):**

1. Run `npm run build:ytm`.
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on…** and pick `extension-ytm/dist/firefox/manifest.json`.
4. Firefox may open the SONARA welcome tab: press **Grant access**, then **Open YouTube Music**.
   Firefox lets you hold back site access for an add-on. SONARA needs three sites: `music.youtube.com` and YouTube's
   embedded players on `www.youtube.com` and `www.youtube-nocookie.com` (the two decks). **Grant access** asks for
   all three at once. To allow them later, open `about:addons` → SONARA → **Permissions** and turn on all three
   sites. The Extensions menu's *Always allow on music.youtube.com* grants only the first one: the panel then opens
   but the decks never start.

Or run `npm run run:ytm:firefox`, which starts a separate Firefox profile with SONARA loaded.

**Permanent install:** release Firefox only keeps add-ons signed by Mozilla. Signing as an *unlisted* add-on is free
and does not publish it on the store. The full guide is [docs/FIREFOX-SIGNING.md](../docs/FIREFOX-SIGNING.md); in short:

1. Create a free account and API credentials at <https://addons.mozilla.org/developers/addon/api/key/>.
2. Either add them as the GitHub secrets `AMO_JWT_ISSUER` and `AMO_JWT_SECRET` and push a tag such as `v0.2.0`
   (the *Firefox add-on* workflow attaches the signed `.xpi` to the release), or sign on your computer:
   ```powershell
   $env:WEB_EXT_API_KEY = "<JWT issuer>"; $env:WEB_EXT_API_SECRET = "<JWT secret>"
   node extension-ytm/scripts/sign-firefox.mjs     # → extension-ytm/dist/signed/sonara-ytm-firefox-<version>.xpi
   ```
3. Drag the `.xpi` into a Firefox window and press **Add**.

AMO signs each version number once: run `node extension-ytm/scripts/bump-version.mjs patch` before signing a changed
build.

Alternatively, Firefox Developer Edition or Nightly can install the unsigned `dist/sonara-ytm-firefox.zip` after you set
`xpinstall.signatures.required` to `false` in `about:config`.

## The Desktop folder (`npm run export:ytm`)

`npm run export:ytm` makes a production build and copies it to:

```
%USERPROFILE%\Desktop\SONARA for YouTube Music\
  chrome\                    load this folder in chrome://extensions
  firefox\                   load firefox\manifest.json in about:debugging
  sonara-ytm-firefox.zip     for signing (see above)
  sonara-ytm-chrome.zip
  HOW TO INSTALL.txt
```

The Desktop is the one Windows shows you (asked from Windows, so a OneDrive Desktop is found even when an empty
`%USERPROFILE%\Desktop` also exists). Set `SONARA_EXPORT_DIR` to pick another folder, or pass `--dest=<folder>`.
If your Desktop also has the folders `YT Music Auto DJ` (Chrome) or `SONARA for YouTube Music (Firefox)` from an
earlier hand-made install, the export refreshes them too, so the copy your browser loaded stays current.
The folder paths stay the same every time, so after you export again:

- **Chrome:** press the reload icon on the SONARA card in `chrome://extensions`, then reload the YouTube Music tab.
- **Firefox:** press **Reload** next to SONARA in `about:debugging`, then reload the YouTube Music tab.

## Using it

1. Open YouTube Music and the SONARA panel.
2. **Mix** tab: pick a mood tile (or describe a vibe) and press **Start**. The first song starts right away; every song
   after it is analysed while the current one plays.
3. **Music** tab: choose where the songs come from: *Mood search*, *My playlist*, *Liked songs*, *Paste playlist link*
   or *Artists I like*, and whether SONARA should stick to that source or add similar songs.
4. **Sound** tab: bass, mid and treble, bass boost, effects and volume.
5. **Your taste** (Mix tab): **Like** (more like this), **Dislike** (skips it, less like it) and **Never play** (skips
   it and it never plays again; **Undo** right below, or *Play again* in the Music tab's *Never play* list). SONARA also
   learns quietly: a song skipped within 30 s counts a little against it, a song played through counts a little for
   it. These quiet signals are capped, so skipping alone never blocks a song or an artist. Disliked and never-play songs
   are never picked. Everything is kept in the extension's storage on this computer; *Reset what SONARA learned*
   (Music tab) clears it.
   - **Also like it on YouTube Music** (off by default): when you turn it on, pressing **Like** also likes the song
     in your YouTube Music account (it lands in *Liked music*). Skips and full plays never touch your account.
   - **Keys**: click anywhere in the panel, then **L** like, **D** dislike, **X** never play, **N** skip. Anywhere on
     the page: **Alt+Shift+L** like, **Alt+Shift+N** skip (full list in the Sound tab).
6. **Up next** shows the coming transition and **Listening ahead**: SONARA pre-listens to the next song at double
   speed on the idle deck ("Listening ahead to "Opus" · 42 %"), then shows what it measured ("Ready: 126 BPM · 8A").
   "Estimated" means there was no time to listen ahead and the mix uses estimates for that song.
7. **Save this set** (Mix tab): *Copy as text*, or *Save set to YouTube Music* (a private playlist, after you confirm
   the name and track count). The **AI planner** settings are the collapsible block at the bottom of the Mix tab.

While SONARA plays, the normal YouTube Music player is paused. Press **Stop** in SONARA to use it again.

### Language (English / magyar)

The panel, the welcome page, the messages and the add-on name/description come in English and Hungarian. SONARA
follows the browser language (any `hu*` language → Hungarian, everything else → English) until you pick one with the
**EN / HU** switch at the bottom of the **Sound** tab; that choice is remembered (settings `ui.lang`) and the welcome
page uses it too. Track titles, artists and genre names are never translated. The "Tap to connect" overlay inside a
deck frame follows the browser language.

For developers: strings live in `src/i18n/strings.js` (English is the fallback for any missing key), `t(key, vars)` in
`src/i18n/index.js` does `{var}` interpolation and `{ one, other }` plurals, and the build writes
`_locales/en|hu/messages.json` for the manifest's `__MSG_extName__` / `__MSG_extDescription__` from the same
dictionary. `test/ytm-i18n.test.js` fails on a missing Hungarian key or a placeholder mismatch.

## Free local AI (optional)

"Describe a vibe" can be planned by an AI model that runs on your own computer. It is free (no API key, no account),
private (nothing leaves your PC) and optional: without it, SONARA uses its built-in planner, exactly as before.

**One button.** In the SONARA panel (**Mix** tab, open *AI planner* at the bottom) press **Use free AI**:

1. The first time, a SONARA tab opens at *Free AI*: press **Allow free AI** and accept the browser prompt. This grants
   the optional permission for `http://127.0.0.1` and `http://localhost` only (Chrome and Firefox both ask at that
   moment, never at install). The tab takes you back to YouTube Music by itself.
2. SONARA looks for Ollama (or LM Studio's local server) on this computer. If a model is there, it is selected and a
   quick test plans one set: "Planned "…" in 8.4 s with qwen3:8b (Ollama)". Done.
3. If the free AI is not installed yet (or Ollama has no model, or blocks the extension with 403), the panel says so
   in one sentence: one click in the **SONARA desktop app** (*Settings → Set up free AI*) installs Ollama and a model
   and lets the extension in. The panel links to the app when it runs on this computer (`http://localhost:4870`),
   otherwise to the docs, and checks again every few seconds while it is open: when the model is ready it switches
   it on and tests it by itself.

Without the desktop app you can also do it by hand: install [Ollama](https://ollama.com), run
`ollama pull qwen3:8b` (any 7-14B instruct model works), and set the environment variable
`OLLAMA_ORIGINS=chrome-extension://*,moz-extension://*` (Ollama's built-in list has no extension origins, so without it
Ollama answers "blocked the extension (403)"), then restart Ollama. LM Studio (*Developer → Start server*, port 1234)
needs nothing extra.

**AI planner** choices: *Auto* (default) uses local AI when you describe a vibe in words and keeps the mood presets
instant; *Local AI* also plans the presets with the model; *Built-in* never asks a model. If the model is not running,
times out or answers something that isn't a valid plan, SONARA silently uses the built-in planner; **Test** shows why.
The first request after starting a model can take 10-60 s while it loads.

There is no Claude API key path in the extension. To let Claude (Desktop or Code) drive the SONARA desktop app with
your normal subscription, see the main README, "Control SONARA from Claude".

## Troubleshooting

| What you see | What to do |
|---|---|
| A deck says **Tap to connect** | The browser blocked sound until you interact with that player. Click the deck once. |
| "Can't be embedded", a track is skipped | Some labels block their videos outside youtube.com. SONARA skips them and moves on. |
| Ads in a deck | Happens when you're signed out. Sign in to YouTube Music (Premium has none). If an ad starts on the playing deck, SONARA mixes to the next song early. |
| My playlists / Liked songs are greyed out | Sign in to YouTube Music, then reload the page. |
| Clicking the toolbar icon reloads the YouTube Music tab | Happens once after installing or reloading the extension, so the page gets the SONARA scripts. |
| Firefox: nothing happens on music.youtube.com, or "Deck A did not start" | SONARA is missing site access. Click the SONARA toolbar icon to open the welcome page and press **Grant access** (it asks for music.youtube.com, www.youtube.com and www.youtube-nocookie.com), or allow all three in `about:addons` → SONARA → **Permissions**. *Always allow on music.youtube.com* alone is not enough. |
| Effects and EQ are disabled with a note | The browser didn't let SONARA process the deck audio ("no-FX mode"). Mixing still works with crossfades. Reload the page to try again. |
| AI planner: "Ollama is running but blocks the extension" | Set `OLLAMA_ORIGINS` to `chrome-extension://*,moz-extension://*` and restart Ollama (quit it from the tray, start it again; see *Free local AI*). Or quit Ollama and press *Settings → Set up free AI* in the SONARA desktop app, which starts Ollama with that setting. The panel picks it up by itself. |
| AI planner: "The free AI is not set up on this computer yet" | In the SONARA desktop app press *Settings → Set up free AI* (one click installs everything), then keep the panel open: it switches the AI on by itself. |
| AI planner: "took too long" | The first request loads the model from disk. Press **Test** again; a smaller model (7-8B) is faster. |
| Mixes sometimes start a bar late in a background tab | Browsers slow down background tabs. SONARA keeps time from the audio itself, and if a transition starts late it moves to the next bar line. Keeping the tab visible gives the tightest mixes. |

## Privacy

SONARA talks only to YouTube Music and YouTube (using your existing sign-in). It changes your YouTube Music account only
when you ask: *Save set to YouTube Music* (after a confirmation) and, if you turned it on, *Also like it on YouTube Music*. Your taste profile, settings and track
analyses stay in the extension's local storage on your computer. Nothing is sent anywhere else. If you turn on local
AI, your vibe description goes to Ollama or LM Studio on `127.0.0.1` (this computer) and nowhere else.

## Layout

```
extension-ytm/
  build.mjs                 esbuild bundling (IIFE), manifest merge, safety scan, zips
  manifest/                 base.json + chrome.json / firefox.json overrides
  icons/                    generated by scripts/make-icons.mjs
  scripts/                  export-desktop.mjs, make-icons.mjs, sign-firefox.mjs (AMO signing), bump-version.mjs
  src/                      extension sources (see DESIGN.md §3)
  dist/                     build output (git-ignored)
```

The build refuses to produce code that would break YouTube Music's Trusted Types policy (`innerHTML` assignment,
`eval`, `new Function`, string timers) or that still contains module syntax, and checks that every file the manifest
mentions exists.
