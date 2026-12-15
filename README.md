# SONARA

[![Android APK](https://github.com/Csabika-dev/SONARA-AI-DJ/actions/workflows/android.yml/badge.svg)](https://github.com/Csabika-dev/SONARA-AI-DJ/actions/workflows/android.yml)
[![Firefox add-on](https://github.com/Csabika-dev/SONARA-AI-DJ/actions/workflows/firefox-addon.yml/badge.svg)](https://github.com/Csabika-dev/SONARA-AI-DJ/actions/workflows/firefox-addon.yml)
[![Windows downloads](https://github.com/Csabika-dev/SONARA-AI-DJ/actions/workflows/windows.yml/badge.svg)](https://github.com/Csabika-dev/SONARA-AI-DJ/actions/workflows/windows.yml)
[![Latest release](https://img.shields.io/github/v/release/Csabika-dev/SONARA-AI-DJ)](https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest)

**🌐 Website:** [csabika-dev.github.io/SONARA-AI-DJ](https://csabika-dev.github.io/SONARA-AI-DJ/) · **Found a bug?** [Open an issue](https://github.com/Csabika-dev/SONARA-AI-DJ/issues/new)

<img alt="SONARA logo" src="site/assets/logo.svg" width="96">

**One button. One mood. An entire DJ performance - an AI DJ that runs on your own computer and mixes a whole set for you.**

Pick a mood (or describe one in your own words) and press **START**. SONARA plans an energy journey, chooses every track and mixes from one into the next the way a DJ would: tempo-matched blends, bass swaps, filter sweeps and echo-outs. It plays your own music files or YouTube Music. You control it from the desktop page in your browser, from your Android phone, or from the Claude app.

> Not affiliated with or endorsed by YouTube, Google, Anthropic, NVIDIA or Intel. YouTube, YouTube Music and the music you play belong to their rights holders. SONARA does not include or redistribute any music.

**About the labels below:** the latest release is **0.9.1**. Items marked **(experimental)** are built but not yet confirmed on real hardware, so expect rough edges. Items marked **(off by default)** have to be switched on.

## Install

| What | How |
|---|---|
| **Windows (installer)** | Download **[SONARA-Setup.exe](https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest/download/SONARA-Setup.exe)** and run it. No admin rights and no Node.js needed: it installs for your user into `%LOCALAPPDATA%\Programs\SONARA` with a Start menu shortcut. The installer is not code-signed yet, so Windows SmartScreen may say *"Windows protected your PC"*: click **More info → Run anyway**. |
| **Windows (portable)** | Download **[SONARA-windows-portable.zip](https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest/download/SONARA-windows-portable.zip)**, extract it to a folder you can write to (not *Program Files*) and double-click **`Start SONARA.cmd`**. Node.js is included. |
| **Firefox add-on** (SONARA for YouTube Music) | addons.mozilla.org: *listing coming soon*. Until then, the signed `.xpi` on the [latest release](https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest): drag it into Firefox. |
| **Chrome extension** (SONARA for YouTube Music) | Chrome Web Store: *coming soon*. Until then, see [Browser extensions](#browser-extensions). |
| **Android phone remote** | **[sonara-remote.apk](https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest/download/sonara-remote.apk)**, see [Phone](#phone). |
| **From source** (Windows, Mac, Linux) | Node.js 22 or newer, then `npm install` and `npm start`: see [Quick start](#quick-start). |

The Windows downloads update themselves like any other copy (see [Updates](#updates)) and keep your settings in `data\`. Every file on the release page has a `.sha256` next to it.

## What you get (30-second version)

- **🎧 One-tap moods** - 16 moods, from Club, Techno, Hard Techno and Deep House to Chill, Late Night, Melancholic and Focus. Each one sets genres, tempo and energy for the set.
- **💬 Describe a vibe** - type what you want ("start melodic, build into peak-time techno, never lose momentum") in English or Hungarian. Seasonal and occasion themes (Christmas, Halloween, a wedding) pick well-known songs instead of a club style.
- **📈 Energy journeys** - every set follows a planned energy and tempo curve. The **Intensity** slider pushes it softer or harder, and the Live view draws the curve with a dot for every played track.
- **🎚️ Real DJ transitions** - six mixing styles (smooth blend, bass swap, filter sweep, echo out, cut on the drop, crossfade) placed on 32-beat phrases, with tempo matching and locked beats. Key-compatible (Camelot) tracks are preferred.
- **🧠 Smart track picks** - genre, tempo, key, energy, artist variety and your taste are weighed with a look-ahead, and no track repeats within 20 tracks. Every pick comes with its reasons.
- **🔬 Local audio analysis** - BPM, key, beat grid, sections, drops, energy, loudness and vocals are measured in your browser and cached on disk. Nothing is uploaded. About 2x faster with identical results.
- **🎵 Three music sources** - your own music folder, YouTube Music (official embedded players), or YouTube Music with full mixing through the SONARA Capture extension for Chrome.
- **👍 Learns your taste** - Like, Dislike and Ban the playing track. Early skips count too.
- **🔊 Sound shaping** - 8 sound profiles plus your own, bass boost, a 10-band EQ, 2 parametric bands, reverb, delay, width, compressor and filter. A limiter and a safety monitor protect your speakers. Pick the output device (Chrome and Edge).
- **⏺️ Record and save the set** - record exactly what you hear (WebM/Opus or WAV) with a cue-sheet tracklist, or save the tracklist as text, `.m3u8` or `.json`.
- **🤖 AI planner of your choice** - free local AI (Ollama or LM Studio, one-click setup on Windows), the Claude API, or SONARA's own built-in planner. If anything fails, the built-in planner takes over, so the music always starts.
- **🧩 DJ from the Claude app** - an MCP server lets Claude Desktop or Claude Code run SONARA with your normal Claude plan, no API key.
- **🎛️ Remix Studio** - instrumentals, acapellas, rebalanced mixes, extended intros, vocal remixes with a new beat, and key- and tempo-matched mashups of your own tracks, made on your computer with Demucs. **Auto remix** prepares remixes during a set.
- **⚡ Graphics first** - remixes and the free AI run on an NVIDIA card first, then Intel Arc/Iris graphics (OpenVINO), then the NPU only when it is faster than the processor, then the processor (experimental on Intel graphics and NPUs).
- **🖥️ Performance tiers** - SONARA looks at your processor, memory and graphics and picks High, Balanced or Low, so playback always gets enough of the processor.
- **🔄 Automatic updates** - checks GitHub for a new release, never installs while a set plays, rolls back if something goes wrong.
- **📱 Android phone remote** - pair with a QR code, then start, stop, skip, change mood, volume, intensity and sound over your Wi-Fi. Lock-screen controls and hardware volume keys work too.
- **📴 Phone on its own** - the phone mixes a set by itself, from its own music folder or YouTube Music, with an optional on-device AI planner. No computer needed (experimental).
- **🚗 Drive screen and Android Auto** - a big-button screen for a car mount, and SONARA moods and controls in Android Auto, with voice search (experimental).
- **⚡ Techno style** - one button turns any song into techno while it plays: club speed, live drums and bass on its beat. Works with your own music, and with YouTube Music with full mixing **(experimental)**.
- **🔁 Plays on when the next song is late** - if the next song is still being prepared near the end, SONARA jumps back on the beat to an earlier part of the same song and plays it again, in techno style when it fits, instead of going silent.
- **🦊 SONARA for YouTube Music** - a separate Chrome and Firefox extension that turns music.youtube.com itself into a two-deck DJ. No server, no account.
- **🌍 English and Hungarian** - the whole desktop page and the phone app, switchable at any time.
- **💸 Free** - open source (GPL-3.0), no ads, no account. Everything runs at home.

Details for every item are further down.

## Quick start

1. **Install [Node.js](https://nodejs.org) 22 or newer**, and use Chrome, Edge or Firefox.
2. **Download SONARA** (the green **Code** button → **Download ZIP**, or `git clone https://github.com/Csabika-dev/SONARA-AI-DJ.git`), then in the folder run:
   ```bash
   npm install
   npm start
   ```
   **Windows:** after `npm install` you can double-click **`start-sonara.cmd`** instead.
3. **Open http://localhost:4870**, click the page once (browsers only play sound after a click), set your music folder in **Settings**, pick a mood and press **START**.

Then work through the [guides](#-guides) below - start with [Start your first set](#start-your-first-set).

## Contents

- [What you get (30-second version)](#what-you-get-30-second-version)
- [SONARA at a glance](#️-sonara-at-a-glance)
- [Install](#install) (downloads) · [Installing](#installing) - [Windows](#windows) · [Mac](#mac) · [Linux](#linux) · [Phone](#phone) · [Browser extensions](#browser-extensions)
- [📖 Guides](#-guides) - step by step for every feature
- [Feature reference](#feature-reference) - music sources, AI planner, Claude app, Remix Studio, devices and performance, updates, phone app, keys and settings
- [Privacy](#-privacy) · [Security](#how-its-built-security)
- [Roadmap](#️-roadmap) · [Development](#development) · [Credits](#-credits) · [License](#license)

---

## 🖥️ SONARA at a glance

| Page / Part | What you can do |
|---|---|
| **Start** | Pick the music source, one of 16 **moods** or **Describe a vibe**, set **Intensity**, press **START**. The first-run **welcome guide** (music source, AI planner, phone remote) can be reopened from Settings |
| **Live** | On-air and next deck, the coming transition and its harmonic fit, transport (pause, skip, stop), the **energy journey** curve, what the AI DJ is doing, **Listening ahead** (analysis of the next track), the queue, **Like / Dislike / Ban**, a beat-reactive **visualizer**, **Record this mix** and **Save this set** |
| **Sound drawer** | Master meter with clip LED and limiter meter, **sound profiles** (pick or save), bass / mid / treble, **bass boost**, **10-band EQ**, 2 parametric bands, reverb, delay, width, compressor, loudness and filter. Not available in plain YouTube mode |
| **Remix Studio** (Remix tab) | Engine setup, **Instrumental**, **Acapella**, **Rebalance**, **Extended intro**, **Vocal remix**, **Mashup** with **Suggest pairs**, **Automatic** (Off / Suggest / Auto), the job queue and your finished remixes with an Original / Remix A/B toggle |
| **Settings** | Remix, **Library** (music folder), **AI planner**, **Audio output**, **Phone remote** (QR, pairing code, forget phones), Language, Appearance (liquid glass Full / Lite / Off), **Performance**, **Updates** |
| **Phone app** (SONARA Remote) | **Play** (transport, now playing, countdown to the next transition, energy, volume, intensity, bass boost, quick EQ, coming up), **Mood**, **Sound**, lock-screen controls. On this phone (experimental): **Library** and **AI** tabs too |
| **Drive screen** (phone, experimental) | Now playing in large type, a big play/pause circle, **Next**, a grid of mood tiles and **Exit**. Opened with the **Drive** button in the phone's header |
| **Android Auto** (experimental) | A **Moods** grid, **Now playing**, play/pause, next and **Change mood**; voice search such as "Play chill on SONARA" (Hungarian mood names work too) |
| **SONARA Capture** (Chrome extension) | Opens and controls two pinned YouTube Music tabs (**SONARA Deck A / B**) and passes their live audio to SONARA for full mixing |

---

## Installing

**System requirements**

- Windows, macOS or Linux with **Node.js 22 or newer**.
- **Chrome, Edge or Firefox** for the desktop page. Full YouTube Music mixing needs **Chrome 116+**. The output device picker needs Chrome or Edge.
- Optional, for Remix Studio: a download of about 3.9 GB with an NVIDIA graphics card (about 1 GB on the processor only), plus room for the stem cache (up to 10 GB by default).
- Phone: an Android phone (64-bit or 32-bit ARM). The on-device AI needs a 64-bit (arm64) phone with at least 5 GB of RAM.

SONARA keeps its settings in `data/` inside the SONARA folder (`config.json`, `tokens.json`, `taste.json`, the analysis cache and stems). On Windows the remix engine and the AI models are in `%LOCALAPPDATA%\Sonara` instead. None of it is sent anywhere.

### Windows

**Easiest:** `SONARA-Setup.exe` or `SONARA-windows-portable.zip` from the [latest release](https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest) (see [Install](#install)). Both bring their own Node.js, so the steps below are not needed: start SONARA from the Start menu or with **`Start SONARA.cmd`**. Uninstalling the Setup version (Settings → Apps) removes the program and asks before it deletes your `data` folder. The remix engine and AI models in `%LOCALAPPDATA%\Sonara` stay until you delete that folder yourself.

From source:

1. Install [Node.js](https://nodejs.org) 22 or newer (the LTS installer is fine).
2. Download SONARA: the green **Code** button → **Download ZIP**, and extract it. Or clone it with git (then updates are a simple fast-forward).
3. Open a terminal in the SONARA folder and run `npm install` once.
4. Double-click **`start-sonara.cmd`**. It starts SONARA and opens http://localhost:4870 after 2 seconds. Close its window to stop SONARA.
5. The first time, Windows asks whether Node.js may use the network. Allow it for **Private networks** (the phone needs this).

| File | What it does |
|---|---|
| `start-sonara.cmd` | Starts SONARA through the launcher and opens the page in your browser |
| `Start SONARA.cmd` | The same in the Setup and portable versions, with their own Node.js from the `node` folder |
| `npm start` | Same, from a terminal (`node server/launcher.js`; restarts SONARA after an update) |
| `node server/index.js` | Starts SONARA without the launcher (no automatic restart after an update) |
| `npm run mcp` | Starts the MCP server for the Claude app by hand |
| `npm run benchmark:ai` | Times the remix engine and the AI planner on each device |

### Mac

1. Install [Node.js](https://nodejs.org) 22 or newer.
2. Download or clone SONARA, open **Terminal** in its folder and run `npm install`.
3. Run `npm start` and open http://localhost:4870.

Good to know: the one-click free AI setup can't install Ollama on a Mac. Install it from [ollama.com/download](https://ollama.com/download) first, then press **Set up free AI**. Remix Studio uses Apple's graphics (MPS) on a Mac when PyTorch finds them, otherwise the processor. CUDA and OpenVINO (Intel graphics, NPUs) are for Windows and Linux only.

### Linux

1. Install Node.js 22 or newer (from [nodejs.org](https://nodejs.org) or your distribution, if it is new enough).
2. Clone or download SONARA and run `npm install` in its folder.
3. Run `npm start` and open http://localhost:4870.

For free local AI, install Ollama yourself first (`curl -fsSL https://ollama.com/install.sh | sh`). SONARA never runs that command for you. Remix Studio uses an NVIDIA card through CUDA when one works, otherwise the processor. Intel graphics and NPUs through OpenVINO (experimental) are supported on x64 Linux.

**NVIDIA ARM (DGX Spark, Linux aarch64)** (experimental): use a native ARM64 Node.js. Setup installs a CUDA 13 build of PyTorch. Not yet run on real hardware.

### Phone

The Android app is **SONARA Remote**. Every release has a ready-to-install `sonara-remote.apk`.

1. On the phone, open https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest and tap **sonara-remote.apk** under *Assets* (direct link: [sonara-remote.apk](https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest/download/sonara-remote.apk)).
2. Open the file. Android asks whether your browser may **install unknown apps**: tap *Settings*, turn on *Allow from this source*, go back and tap *Install*.
3. If Play Protect warns about an unknown developer, tap *More details → Install anyway*. The app isn't in the Play Store.
4. Pair it with SONARA on your computer: see [Pair your phone](#pair-your-phone).

The 0.9.1 APK includes the remote, phone-only mode, the Drive screen, Android Auto and automatic updates. Phone-only mode, the Drive screen and Android Auto are experimental.

**Updating:** install the newer APK over the old one; the pairing is kept. If Android refuses ("App not installed"), uninstall SONARA Remote first and pair again. Each release also has `sonara-remote.apk.sha256` to check the download.

**Battery settings (HyperOS, MIUI, OxygenOS and similar).** Some phones stop background apps aggressively, which can cut the lock-screen controls or a phone-only set. If that happens:

- **Xiaomi HyperOS / MIUI:** long-press SONARA Remote → **App info** → **Battery saver** (or **Battery**) → **No restrictions**, and turn on **Autostart**.
- **OnePlus OxygenOS:** **App info** → **Battery** → **Unrestricted** (or **Don't optimise**).
- Other phones: look for the app's battery setting and pick the unrestricted option.

**Android Auto with a sideloaded APK** (experimental). Android Auto only shows apps from the Play Store unless you allow others:

1. Open the **Android Auto** settings on the phone.
2. Scroll down and tap **Version** about 10 times until it asks to turn on developer settings. Allow it.
3. Open the three-dot menu → **Developer settings** and turn on **Unknown sources**.
4. Reconnect the phone to the car. SONARA appears with the other media apps.

More detail (building the APK yourself, signing, firewall notes): [mobile/README.md](mobile/README.md).

### Browser extensions

There are two separate extensions.

**SONARA Capture** (Chrome 116+ only) - needed for **YouTube Music (full mixing)**:

1. Open `chrome://extensions` and turn on **Developer mode**.
2. **Load unpacked** → pick the `extension/` folder inside SONARA.
3. Reload the SONARA page.

It doesn't work in Firefox or Safari. Details and privacy notes: [extension/README.md](extension/README.md).

**SONARA for YouTube Music** (Chrome 121+, Firefox 140+) - a standalone DJ panel on music.youtube.com, no SONARA server needed:

1. Run `npm run build:ytm`.
2. **Chrome / Edge:** `chrome://extensions` → Developer mode → **Load unpacked** → `extension-ytm/dist/chrome`.
3. **Firefox:** `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on** → `extension-ytm/dist/firefox/manifest.json` (allow music.youtube.com, www.youtube.com and www.youtube-nocookie.com when asked). Releases also carry a Firefox zip; signing is described in [docs/FIREFOX-SIGNING.md](docs/FIREFOX-SIGNING.md).
4. Open music.youtube.com and use the **SONARA** button.

More: [extension-ytm/README.md](extension-ytm/README.md).

---

## 📖 Guides

Click a guide to open it. A path like **Settings → AI planner** means: open **Settings** (gear icon), then the **AI planner** section.

### Getting started

<details>
<summary id="start-your-first-set"><b>Start your first set</b></summary>

1. Start SONARA (`npm start` or `start-sonara.cmd`) and open http://localhost:4870. Click anywhere in the page once.
2. **Settings → Library**: set your **music folder** (SONARA uses your `Music` folder if it exists). It scans MP3, FLAC, WAV, OGG, M4A, AAC and Opus files, reads their tags and artwork, and analyses them in the background. The status line shows the progress.
3. On **Start**, keep **Your music** as the source, pick a mood and press **START**.
4. The **Live** view shows what plays now, what comes next and how the DJ will mix into it. Press **Space** to pause, **→** to skip.
5. Like or dislike tracks as they play. SONARA remembers it for the next sets.
</details>

<details>
<summary><b>Plan a journey with AI ("Describe a vibe")</b></summary>

1. On **Start**, choose **Describe a vibe** and type what you want, for example "Sunset to midnight: deep house, then melodic techno, peak at the end". Hungarian works too.
2. Press **START**. The AI planner turns it into phases with genres, tempo and energy. Which planner does this is chosen in **Settings → AI planner** (see the next guide).
3. Move **Intensity** if the whole set should be softer or harder.
4. Themes such as "Christmas party" or "wedding" pick well-known songs with a wide tempo window instead of a club style.

If the planner is slow or fails, SONARA uses its built-in planner, so the music always starts.
</details>

<details>
<summary><b>Set up free AI in one click</b></summary>

1. Open **Settings → AI planner** (or the welcome guide's AI step) and press **Set up free AI**.
2. **Windows:** if Ollama is missing, SONARA downloads the official installer, checks its signature and installs it for your user (no admin rights). **Mac / Linux:** install Ollama yourself first.
3. SONARA starts Ollama on this computer only (`127.0.0.1`) and downloads the recommended model, `qwen2.5:3b` (about 2 GB), unless you already have a chat model.
4. It selects the model, runs **Test** and shows **Free AI is ready ✓**.

You can cancel the download or the model pull (not the short install step itself); pressing the button again continues where it stopped. Closing the page doesn't stop the setup.

**Intel laptops** (experimental): when SONARA finds Intel graphics or an NPU, **Settings → AI planner** also offers a small model that runs on them through OpenVINO. A short self-test at setup picks the device.

Doing it by hand, LM Studio, and the time limits: see [AI planner](#ai-planner) below.
</details>

<details>
<summary id="pair-your-phone"><b>Pair your phone</b></summary>

1. Phone and computer on the **same Wi-Fi**. On Windows, Node.js must be allowed on **Private networks**.
2. On the computer, open **Settings → Phone remote**. It shows a QR code, the address (for example `192.168.1.20:4870`) and a 6-digit **pairing code**.
3. Scan the QR code with the phone camera or in the app. It opens a small `/link` page that hands the code to SONARA Remote (or offers the APK if the app isn't installed). Or type the address and the code in the app.
4. The phone remembers the pairing and reconnects by itself. **Forget** in the app removes it. **Forget paired phones** in Settings revokes every phone.

Since 0.7.0 the pairing code changes after each successful pairing, so a used code can't be used again.
</details>

### Phone and car

<details>
<summary><b>Use the phone on its own (no computer)</b> (experimental)</summary>

1. Install the new APK. On the **Connect** screen choose **On this phone** instead of **Remote for my computer**. The choice is remembered.
2. **Library** tab: pick a music folder with Android's folder picker (SONARA asks for no all-files permission). Tracks are analysed on the phone. Or choose **YouTube Music**: whole songs one after another, without beatmatching.
3. Optional **AI** tab: download the on-device planner (Qwen2.5 1.5B, about 1.07 GB, checked after download). A self-test picks the graphics, the NPU (only when faster) or the processor. It needs a 64-bit phone with at least 5 GB of RAM. Without it, the built-in planner plans the set.
4. **Play**, **Mood** and **Sound** work as in remote mode.
</details>

<details>
<summary><b>Drive mode and Android Auto</b> (experimental)</summary>

1. On the phone, tap **Drive** in the header. You get very large buttons: play/pause, **Next** and mood tiles. The screen stays on. **Exit** goes back.
2. For Android Auto with the APK from GitHub, turn on **Unknown sources** first: see [Phone](#phone).
3. In the car, open SONARA from the media apps. Pick a mood tile, or say "Play chill on SONARA". **Change mood** moves to the next mood.

Both work in remote mode and in phone-only mode. The look in a real car has not been checked yet.
</details>

### More

<details>
<summary><b>Make a remix in Remix Studio</b></summary>

1. Open the **Remix** tab and press **Set up remix engine**. The page shows the download size first (about 3.9 GB with an NVIDIA card, about 1 GB on the processor only). You need no Python of your own.
2. Pick one of your tracks and a recipe: **Instrumental**, **Acapella**, **Rebalance**, **Extended intro** or **Vocal remix**.
3. For a vocal remix, pick a style (house, deep house, tech house, techno, melodic techno, progressive house, drum and bass, hip-hop, R&B) and adjust the sliders.
4. Wait for the job in the queue to finish, listen with the **Original / Remix** toggle, and add it to the running set if you like.
5. **Mashup → Suggest pairs** ranks pairs from your library with the key shift and tempo change each needs.

YouTube tracks can't be remixed. More in [Remix Studio](#remix-studio).
</details>

<details>
<summary><b>Let Claude DJ (Claude Desktop or Claude Code)</b></summary>

1. Run `npm install` in the SONARA folder (again after every update).
2. Start SONARA, open http://localhost:4870 and click the page once.
3. Add the MCP server (see [Claude app](#claude-app-mcp) for Claude Desktop):
   ```bash
   claude mcp add sonara --scope user -e SONARA_URL=http://127.0.0.1:4870 -- node /path/to/Sonara/server/mcp.js
   ```
4. Ask Claude, for example: "Plan a 60-minute sunset set that starts with deep house and peaks with melodic techno, then start it."
</details>

<details>
<summary><b>Keep SONARA up to date</b></summary>

1. Start SONARA with `npm start` or `start-sonara.cmd` (both use the launcher, which restarts SONARA after an update).
2. **Settings → Updates**: **Install automatically** (default), **Only tell me** or **Off**.
3. SONARA checks about 30 seconds after start and then every 6 hours. It never installs while a set is playing. Afterwards the page reloads by itself, and so does the Capture extension.
4. The phone app shows a card with a **Download** button when a newer APK is out. **Later** hides that version.

Copies older than 0.7.0 update by hand once: `git pull` (or download the new ZIP), then `npm install`.
</details>

<details>
<summary id="pick-a-performance-tier"><b>Pick a performance tier</b></summary>

1. Open **Settings → Performance**.
2. **Auto** (default) reads your processor threads, memory and graphics: **Low** with 4 or fewer threads or less than 8 GB of RAM, **High** with 8 or more threads, 16 GB or more and a strong graphics card, otherwise **Balanced**.
3. Or choose **High**, **Balanced** or **Low** yourself. Low uses the Lite glass look and waits longer between background analyses, so playback keeps the processor.
</details>

<details>
<summary><b>Benchmark the AI devices at home</b></summary>

1. Make sure no set is playing, and set up the remix engine first.
2. Run `npm run benchmark:ai`. It times stem separation and the planner model on CUDA, Intel graphics, the NPU and the processor (and Ollama, if it runs) and prints a table. It keeps the graphics and the NPU busy for a few minutes.
3. Options go after `--`, for example `npm run benchmark:ai -- --only llm --seconds 10`: `--only separation` or `--only llm`, `--devices`, `--seconds 1-30`, `--ollama-model`, `--json`.

It downloads nothing, and SONARA never runs it by itself.
</details>

### When something goes wrong

<details>
<summary><b>No sound after START</b></summary>

Browsers only play audio after you click the page. Open http://localhost:4870 and click anywhere in it once. The same applies when Claude or the phone starts a set.
</details>

<details>
<summary><b>The phone can't connect</b></summary>

1. Phone and computer must be on the **same Wi-Fi** (not a guest network).
2. On Windows, allow Node.js on **Private networks** in the firewall, and make sure your Wi-Fi is set to **Private**.
3. Check the address and the 6-digit code in **Settings → Phone remote**, or scan the QR code again. More in [mobile/README.md](mobile/README.md).
</details>

<details>
<summary><b>The SONARA MCP server shows as failed in Claude</b></summary>

Run `npm install` again in the SONARA folder and check `node --version` (Node 22 or newer). If Claude finds an old `node`, put the full path in `command`. Details in [Claude app](#claude-app-mcp).
</details>

<details>
<summary><b>The Capture decks don't connect</b></summary>

Follow the checklist under the source switch: install the extension, **Open decks**, then **Connect decks** (SONARA icon, **Alt+Shift+S**, or right-click each deck tab). The SONARA page must stay open: about a second after it closes, both decks pause.
</details>

<details>
<summary><b>Android stops the app in the background</b></summary>

Some phones (HyperOS, MIUI, OxygenOS) stop background apps, which cuts the lock-screen controls or a phone-only set. Set the app's battery use to unrestricted: see [Phone](#phone).
</details>

---

## Feature reference

### Music sources

Choose the source on the **Start** screen.

| | Your music | YouTube Music | YouTube Music (full mixing) |
|---|---|---|---|
| Where the music comes from | Files in your music folder, streamed by the local server | YouTube Music songs in the official YouTube player | Two YouTube Music tabs (**SONARA Deck A / B**) whose live audio the SONARA Capture extension passes to SONARA |
| Needs | Nothing extra | Nothing extra | Chrome 116+ with [SONARA Capture](extension/README.md), one click per deck each session; YouTube Premium recommended |
| Beatmatching and tempo change | Yes (pitch-preserving: blends beatmatch over tempo gaps up to about 6 %, the deck rate stays within ±8 %, except in techno style) | No | Yes (the tab's own pitch-preserving rate) |
| BPM, key and structure | Measured by SONARA | Estimated from the genre (marked as estimated) | Measured by a fast "pre-listen" of the next track on the idle deck |
| Transitions | Blend, bass swap, filter, echo out, cut | Volume crossfade | Blend, bass swap, filter, echo out, cut |
| EQ, effects, profiles, recording | Yes | No (the Sound drawer explains why) | Yes |

- **Your music:** the folder is scanned recursively; ID3 and FLAC tags, artwork and duration are read. Files are only reachable by their id, never by path.
- **YouTube search:** with `YOUTUBE_API_KEY` set, discovery uses the official YouTube Data API v3 (10,000 quota units a day; a search costs 100). Without it, SONARA uses YouTube Music's own web search, which is unofficial and may change.
- **Plain YouTube mode** limits are on purpose: YouTube's terms forbid taking the audio out of its player, so SONARA only sets each player's volume and timing. The two players stay visible (at least 200×200) in a small dock in a bottom corner. You can **minimise**, **expand** or **move** the dock. Videos that refuse embedding are skipped.
- **Full mixing:** pick **YouTube Music (full mixing)** and follow the checklist under the source switch: install the extension → **Open decks** → **Connect decks** (click the SONARA icon, press **Alt+Shift+S**, or right-click each deck tab). Ads are detected: SONARA never mixes into an ad, but ads still interrupt the flow. Nothing is downloaded or saved. Both decks pause about a second after the SONARA page closes. Known limits: [docs/ARCHITECTURE.md §6](docs/ARCHITECTURE.md#6-known-limitations).

### The DJ engine

- **Moods:** Club, Techno, Hard Techno, House, Deep House, Progressive House, EDM, R&B, Hip-Hop, Chill, Late Night, Summer, Melancholic, High Energy, Focus and Custom.
- **Track selection** weighs genre, tempo, key (Camelot), energy, artist variety, flow and your taste, with a look-ahead. No repeats within 20 tracks. Small libraries keep playing: when every track has been heard, the least recently played come back.
- **Transitions** are placed on 32-beat phrases with tempo matching up to about 6 %. A bass swap keeps two bass lines from playing together. FX automation adds drop builds and checks for low-end clashes.
- **Queue:** specific tracks can be queued to play next (up to 50 waiting), for example by Claude.
- **Self-healing playback:** broken tracks are skipped without stopping the music. After a page reload, SONARA remembers for two hours what it played and where the journey was, so starting the same mood again carries on without repeats.
- **Analysis** runs in a Web Worker in your browser and is cached per track on the computer. Tracks analysed by an older SONARA are re-analysed quietly. It does the same work in about half the time of 0.6.0, with identical results.

### Sound

- **8 sound profiles:** Club, Hard Bass, Subwoofer, Techno, Festival, Studio, Balanced, Night Mode, and your own saved ones.
- Bass / mid / treble, **bass boost**, **10-band graphic EQ**, 2 parametric bands, reverb, delay, stereo width, compressor, loudness normaliser, filter.
- A **limiter**, a **safety monitor** that trims the level when it gets too hot, and a soft clipper protect your speakers.
- **Settings → Audio output** picks the speakers or headphones (for example a USB DJ interface). The choice is remembered. If the device is unplugged, SONARA falls back to the system default and switches back when it returns. If names show as "Output device 1, 2…", click **Show device names** (Chrome only reveals names after a one-time microphone permission, which SONARA stops immediately). Phones can switch it too.
- **Record this mix** records exactly what you hear, as WebM/Opus or WAV, plus a cue-sheet tracklist. Nothing is uploaded. Not available in plain YouTube mode.
- **Save this set** copies or downloads the played tracklist as text, `.m3u8` or `.json`, or opens the YouTube tracks as a playlist.

### AI planner

**Settings → AI planner** chooses who turns a described vibe into an energy journey:

| Planner | Cost | What it needs |
|---|---|---|
| **Auto** (default) | free when a local model runs | a described vibe goes to the local model, then Claude (if set up), then the built-in planner |
| **Local AI** | free, private | [Ollama](https://ollama.com) (port 11434) or [LM Studio](https://lmstudio.ai) (port 1234) on this computer |
| **Claude API** | paid API usage | `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`), or `ant auth login` once; restart the server after setting it |
| **Built-in** | free | nothing: SONARA's own parser, which understands phrases such as "start X … build into Y", "gradually" and "never lose momentum" |

- **By hand:** install Ollama and pull a model (`ollama pull qwen3:8b`; any 7-14B instruct model works). Or in LM Studio, load a model and **Developer → Start server**. Then **Settings → AI planner → Refresh**, pick a **Model** and press **Test**.
- **Time limits:** the first request can take 10-60 s while the model loads. A plan gets at most 140 s: up to 120 s for the local model, and Claude only gets what is left (skipped below 20 s). Then the built-in planner takes over.
- Local AI is only ever contacted on this computer (`127.0.0.1`, `localhost`, `[::1]`). Ollama "cloud" models (names ending in `-cloud`) are marked "(cloud)" and never picked automatically.
- **OpenVINO on Intel graphics or NPU** (experimental): a pinned Qwen2.5 1.5B Instruct INT4 model (0.92 GB) from huggingface.co, checked by size and SHA-256. Setup measures the Intel graphics, the NPU and the processor and keeps the best. In Auto it is preferred over Ollama when no NVIDIA card works. Measured on one Intel laptop only.
- The choice is saved in `data/config.json` (key `ai`); `SONARA_AI_PROVIDER=auto|local|claude|builtin` overrides it at start. Routing details: [docs/FREE-AI.md](docs/FREE-AI.md).

### Claude app (MCP)

SONARA includes an MCP server, so Claude Desktop or Claude Code can DJ with your normal Claude plan and no API key. Its 21 tools read the status and moods, search your library and YouTube, start, stop, pause, resume and skip, set the vibe, intensity, volume and sound, queue tracks, hand over a complete journey that Claude designs, and control auto remix and remixes. This is separate from the **Describe a vibe** box, which never uses the Claude app.

**Claude Desktop:** edit `claude_desktop_config.json` (Windows: `%APPDATA%\Claude\claude_desktop_config.json`, macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`, or **Settings → Developer → Edit Config**), add the `sonara` entry with the real path to your SONARA folder, then fully quit and reopen Claude Desktop:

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

- SONARA must already run with the page open and clicked once; until then Claude can start a set but you hear nothing, and Claude tells you to click.
- If Claude can't find `node` (or finds an old one), put the full path to a Node 22+ `node` in `command`. If you changed `PORT`, change `SONARA_URL` to match.
- The server shows as failed? Run `npm install` again and check `node --version`. To try it without Claude: `npx @modelcontextprotocol/inspector node server/mcp.js`.

### Remix Studio

- **Recipes:** Instrumental, Acapella, Rebalance (vocals, drums, bass and other louder or quieter) and Extended intro (8 to 64 bars of the track's own drums).
- **Vocal remix** keeps the vocals and builds a new club version: a generated beat in one of nine styles, a beat-only DJ intro and outro, builds, drops and a breakdown on the track's phrases, and a mix chain that ends at club loudness. Sliders for intensity, vocal level, beat, effects and energy; more under **Advanced**.
- **Mashup** puts the vocals of one track over the music of another. **Suggest pairs** shows a compatibility meter, the key shift, the tempo change and the reasons. Pairs that would clash are never offered.
- **Automatic** (during a set): **Off**, **Suggest** (default: prepares remixes, you add them) or **Auto** (prepares and plays ready ones).
- Remixes stay on your computer and keep a beat grid. Stems are cached (10 GB by default, oldest removed first). Jobs can be cancelled or run now; finished remixes can be deleted.
- **Engine:** one click installs a private Python 3.12 with PyTorch and Demucs (Windows: `%LOCALAPPDATA%\Sonara\remix`, other systems: `data/remix-runtime` in the SONARA folder). The engine runs at lower priority so the decks come first. The separation model is downloaded from its original source on first use; its author has stated no licence, so it is for personal use only and never bundled.
- Settings `remix.enabled`, `remix.stemCacheGB` and `remix.runtimeDir` in `data/config.json`. Details: [docs/REMIX.md](docs/REMIX.md).

### Graphics, NPUs and performance

- **Device order** for remixes and the free AI planner: an NVIDIA card (CUDA) → Intel Arc / Iris graphics (OpenVINO) → the NPU, only when a test at setup shows it is faster than the processor → the processor. The device is chosen once at setup and never changes mid-job. OpenVINO runs on Windows x64 and Linux x64 only. *Experimental* on Intel graphics and NPUs: measured on one Intel laptop so far.
- **NVIDIA ARM laptops** (Windows on ARM) and **DGX Spark** (Linux ARM64): *experimental*, not yet run on real hardware. Use a native ARM64 Node.js: under an emulated x64 Node.js the remix engine setup stops and asks for the ARM64 one. Studio effects are reduced on Windows on ARM.
- **NPU hints:** SONARA tells you when the Intel or AMD NPU driver, or Windows, is too old, or when an NPU isn't supported. It never installs drivers.
- **Performance tiers:** see [Pick a performance tier](#pick-a-performance-tier). On the processor, the remix engine leaves 2 threads for the decks (1 on machines with 4 or fewer), at most 16.
- **Hardware detection** runs once per start, with one fixed query on Windows and `/proc` and `/sys` on Linux. No paths, user names or serial numbers are kept. Only the desktop page can read it, not paired phones.

### Updates

- **A git checkout** is updated with a fast-forward to the release tag. It is skipped if you edited tracked files or have your own commits; then run `git pull` yourself.
- **A downloaded copy** gets the release archive, checked and copied over the SONARA folder with a backup. `data/`, `node_modules/` and `.git/` are never touched; keep more paths with `"update": { "keep": ["web/my.css"] }` in `data/config.json`. If a file can't be replaced, everything is put back.
- **The Windows Setup and portable versions** are updated the same way. An update never touches their bundled Node.js in `node\` (a newer installer brings a newer one), and `npm install` runs with `--omit=dev`.
- When `package.json` changed, SONARA runs `npm install` for you. The launcher then restarts SONARA (at most 5 restarts in 10 minutes). Started with `node server/index.js`? Close and start it again to finish.

### Phone app

- **Remote mode** (released): Play, Mood (15 ready-made moods or **Describe a vibe**) and Sound screens; Like / Dislike; **Listening ahead**; lock-screen and notification controls (can be turned off); hardware volume keys change SONARA's volume on the computer (option; in phone mode they stay with Android).
- **Banners** tell you when the computer can't be reached, the SONARA page is closed, or too many remotes are connected, and, in phone mode, while the engine starts.
- **Rear-screen remote** (experimental): a **Show on rear screen** button for phones with a second rear display.
- Black and purple liquid glass look, English or Hungarian (starts in the phone's language).
- **On this phone**, **Drive screen** and **Android Auto** (experimental), and the **update card**: see the [guides](#-guides).

### Keys, settings and environment

Keys on the desktop page: **Space** pauses or resumes, **→** skips, **Esc** closes the Sound drawer.

| Setting | What it does |
|---|---|
| `PORT` | Server port (default 4870). The server listens on your network so the phone can reach it |
| `MUSIC_DIR` | Music folder, if none is set in Settings |
| `YOUTUBE_API_KEY` | Use the official YouTube Data API v3 for search |
| `SONARA_AI_PROVIDER` | `auto`, `local`, `claude` or `builtin`, overrides the saved planner |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN` | For the Claude API planner (or `ant auth login`) |
| `SONARA_URL` | Where the MCP server finds SONARA (default `http://127.0.0.1:4870`) |

PowerShell example: `$env:YOUTUBE_API_KEY="..."; npm start`.

---

## 🔐 Privacy

- Your music, the analysis, your taste, recordings and remixes stay on your computer (or your phone, in phone-only mode).
- Local AI is only contacted on this computer. Claude is only used if you set it up.
- The MCP server only talks to SONARA on this computer.
- The pairing code travels in the QR link's fragment (after `#`), so it never reaches a server log ([docs/QR-LINKING.md](docs/QR-LINKING.md)).
- Downloads happen only when you ask: the Ollama installer, AI models, the remix engine and its model. The OpenVINO and on-device phone models come only from huggingface.co and are checked by size and SHA-256. Ollama downloads its models from Ollama's own registry.
- AI worker processes run with OpenVINO and Hugging Face telemetry turned off.
- Update checks contact GitHub, which sees your IP address, as for any download.

## How it's built (security)

- The server is meant for your home network. For access from outside, use a VPN such as Tailscale; don't open the port to the internet.
- The desktop page uses a per-run host token. Phones pair with a 6-digit code and get their own token, stored only as a SHA-256 hash. **Forget paired phones** revokes all of them. A pairing code works only once.
- The Capture extension controls the decks for one local page only; other pages are refused. It pairs by itself only with SONARA's own port (4870); any other local page needs a click on the icon.
- Music files are served by id only, never by a path from the request. Hardware details are readable by the desktop page only.
- The Ollama installer is run only after its Windows signature checks out as Ollama's. The remix engine's `uv` download is pinned by SHA-256.
- In the car, artwork is served by a read-only, non-exported provider, granted only to verified Android Auto hosts.

**Found a security bug?** Please don't post the details publicly. [Open an issue](https://github.com/Csabika-dev/SONARA-AI-DJ/issues/new) that only says you found a security problem, and we will agree on a private way to send the details.

## 🗺️ Roadmap

Next is **SONARA 2.0**: a DJ, not a playlist. Vocal-aware mixing, smarter drops and build-ups, genre-aware mixing, mixes that adjust while they play, more effects, mashups inside a set and two-deck waveforms. What is done, partly done and still open: [docs/ROADMAP.md](docs/ROADMAP.md).

Ideas and suggestions are welcome; open an issue.

## Development

```bash
npm test
```

Runs every `test/**/*.test.js` and `mobile/test/**/*.test.js` with Node's built-in test runner. One area at a time: `node --test test/engine-*.test.js` (also `audio-`, `analysis-`, `capture-`, `providers-`, `remix-`, `server-`, `web-`). The Remix Studio tests use a fake Python worker, so no Python is needed.

| Script | What it does |
|---|---|
| `npm start` | Starts SONARA through the launcher |
| `npm run mcp` | MCP server for the Claude app |
| `npm run remix:check` | Renders a short synthetic vocal remix with the real engine and checks tempo, loudness and true peak |
| `npm run remix:eval` | Renders a listening set of your own tracks and writes a blind rating sheet ([docs/remix-eval.md](docs/remix-eval.md)) |
| `npm run benchmark:ai` | Times the AI devices |
| `npm run build:ytm` / `test:ytm` / `lint:ytm` | Builds, tests and lints SONARA for YouTube Music |
| `npm run run:ytm:firefox` / `package:ytm` / `export:ytm` / `icons:ytm` | Runs it in Firefox, packages, exports and makes its icons |

**Phone app:** `cd mobile && npm install`, then `npx expo start` for Expo Go (the native parts - QR scan, media session, Android Auto, on-device AI - don't work there). Build an APK yourself with JDK 17 and the Android SDK: `npx expo prebuild --platform android --no-install`, then `./gradlew assembleRelease` in `mobile/android`. GitHub Actions builds the APK for every `v*` tag (`.github/workflows/android.yml`). See [mobile/README.md](mobile/README.md).

**Project layout**

```
server/          Node HTTP + WebSocket server (no framework): API, library, pairing, YouTube search, AI planner,
                 MCP server, phone hub, updater and launcher; server/remix/ = Remix Studio engine
web/             The desktop page (the "host"): app.js, controller.js, ui/ views, analysis worker
src/engine/      The DJ brain (pure JS): moods, journeys, track selection, transitions, FX automation, session
src/audio/       Web Audio engine: two decks, EQ, effects, limiter, safety, recording
src/analysis/    Signal analysis: tempo, meter, key, energy, loudness, structure, vocals
src/ai/          Journey-plan schema and the local AI client
src/export/      Set list export (text, .m3u8, .json)
src/remix/       Remix Studio recipes and the vocal remix
src/providers/   Music sources: local files, YouTube, YouTube capture
mobile/          Android app (Expo / React Native)
extension/       SONARA Capture (Chrome); extension/legacy/ = the old auto-DJ extension
extension-ytm/   SONARA for YouTube Music (Chrome and Firefox)
scripts/         remix:check, remix:eval and benchmark:ai scripts
site/            Project website
docs/            ARCHITECTURE.md, CONTRACTS.md, REMIX.md, FREE-AI.md and more
test/            node:test suites, one file per area
```

Plain JavaScript ES modules, no build step for the desktop app. Runtime dependencies: `@anthropic-ai/sdk`, `@modelcontextprotocol/sdk` and `zod`, server only.

## 🙏 Credits

SONARA stands on other people's great work. Thank you to:

- **[Demucs](https://github.com/facebookresearch/demucs)** (MIT) - stem separation in Remix Studio, running on **[PyTorch](https://pytorch.org)**, with **[pedalboard](https://github.com/spotify/pedalboard)** (Spotify) for studio effects and **[soundfile](https://github.com/bastibe/python-soundfile)**. Installed with **[uv](https://github.com/astral-sh/uv)** from Astral.
- **[OpenVINO](https://github.com/openvinotoolkit/openvino)** (Apache-2.0) with OpenVINO GenAI and Tokenizers - Intel graphics and NPU support.
- **[Ollama](https://ollama.com)** and **[LM Studio](https://lmstudio.ai)** - free local AI. **[Qwen2.5](https://github.com/QwenLM/Qwen2.5)** (Apache-2.0) - the recommended and pinned planner models.
- **[llama.rn](https://github.com/mybigday/llama.rn)** and **[llama.cpp](https://github.com/ggml-org/llama.cpp)** (MIT) - the on-device AI on the phone.
- **[Expo](https://expo.dev)** and **[React Native](https://reactnative.dev)** (MIT), with react-native-webview - the phone app.
- **[Anthropic SDK](https://github.com/anthropics/anthropic-sdk-typescript)**, **[Model Context Protocol SDK](https://github.com/modelcontextprotocol/typescript-sdk)** and **[Zod](https://zod.dev)** - the Claude planner and the MCP server.
- **[esbuild](https://esbuild.github.io)** and **[web-ext](https://github.com/mozilla/web-ext)** - building and checking the browser extension.

## License

Copyright (C) 2026 SONARA contributors.

SONARA is free software under the **GNU General Public License v3.0** ([LICENSE](LICENSE)): you can use, change and share it, and anyone who shares a changed copy, for free or paid, has to publish their source code under the same license.

YouTube, YouTube Music and the music you play are owned by their respective rights holders; SONARA does not include or redistribute any music.
