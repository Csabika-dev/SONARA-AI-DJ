# SONARA Capture

A Chrome extension that lets SONARA (running on this computer) mix **YouTube Music** with full DJ tools: beatmatching,
EQ, effects and track analysis. SONARA opens two YouTube Music tabs, **Deck A** and **Deck B**. The extension controls
the player in those tabs and passes each tab's live audio to SONARA, which mixes them.

Nothing is downloaded or recorded to disk. The audio is processed live, only for you.

The earlier "YT Music Auto DJ" extension is kept unchanged in [`legacy/`](legacy/).

## Install

1. Open `chrome://extensions` in Chrome 116 or later.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this `extension/` folder.
4. **Reload the SONARA page** if it was already open, and close any YouTube Music tabs that were open before you
   installed (or reloaded) the extension. Chrome adds the extension's scripts only to pages loaded after that, so an
   already-open SONARA page reports that the extension is not detected until you reload it.
5. Optional: pin the SONARA icon to the toolbar (puzzle-piece menu → pin). You click it once per deck in each session.

## What it does

| Part | Where it runs | Job |
|---|---|---|
| Page bridge (`page-bridge.js`) | `http://localhost/*` and `http://127.0.0.1/*`, any port | Passes messages between the SONARA page and the extension, and tells the page the extension is installed. |
| Service worker (`sw.js`) | Extension background | Opens the deck tabs, keeps track of which tab is which deck, passes commands along, and creates the capture stream ids. |
| Deck relay (`deck-relay.js`) | `music.youtube.com`, isolated world | Connects a deck tab to the service worker. Ordinary YouTube Music tabs stay idle. |
| Deck agent (`deck-agent.js`) | `music.youtube.com`, page (MAIN) world | Controls the player: load, play, pause, seek, rate (with or without pitch correction) and mute. It reports the deck state about 10 times a second, detects ads and unavailable videos, and pauses at the end of a track so YouTube Music does not autoplay its own queue. |

Message API (page ⇄ extension): see `docs/CONTRACTS.md` §6 and `src/providers/captureBridge.js`.

## Connect the decks (once per session, about 10 seconds)

Chrome only lets an extension capture a tab's audio after **you invoke the extension on that tab**: a click on its
toolbar icon, its keyboard shortcut or its right-click menu item. A click on the SONARA page does not count, because
Chrome grants permission per tab. This is why there is one click per deck.

1. In SONARA, choose **YouTube Music (full mixing)** and click **Open decks**. Two pinned tabs open, titled
   **SONARA Deck A** and **SONARA Deck B**. If YouTube Music asks you to sign in or accept cookies, do it in those
   tabs.
2. Click **Connect decks** in SONARA. Chrome brings **SONARA Deck A** to the front, and its SONARA icon shows the badge **A!**.
3. Do one of these:
   - click the **SONARA icon** in the toolbar
   - press **Alt+Shift+S**
   - right-click the page and choose **Connect as SONARA deck**
4. Chrome then brings **SONARA Deck B** to the front. Do the same there.
5. You are back in SONARA with both decks connected. While a deck is captured, its tab is silent: you hear it only
   through SONARA's mix.

You need to do this again only if you close a deck tab or a deck tab leaves YouTube Music. If you reload SONARA, it
first tries to reconnect without asking you, and asks only if Chrome needs the click again.

When the SONARA page closes or reloads, its capture ends and the deck tabs would play straight to your speakers, so
the extension pauses both decks about a second later.

If you reload or update the extension while the decks are open, the old deck tabs pause and keep their
"SONARA Deck A/B" titles. Reload SONARA and click **Open decks**: the extension finds those tabs and reloads them
instead of opening new ones. If a deck tab crashes or stops responding, SONARA is told (`deck_disconnected`, then
`deck_lost`) and the tab is reloaded after about 10 seconds.

If a deck doesn't start playing, click play once in that deck tab. Chrome can block autoplay in tabs you haven't
used yet.

## YouTube Premium recommended

The decks are normal YouTube Music tabs, so ads can play in them. SONARA detects an ad (`ad_started`), never
transitions into a deck that is showing an ad, and when the playing deck hits an ad it moves to the other deck. Ads
still interrupt the mix. Premium avoids them.

## Limitations

- Chrome or Chromium-based browsers only, version 116 or later. Not supported in Firefox or Safari.
- You have to click once per deck each session (see above). Chrome provides no way around this.
- The SONARA page must be served from `http://localhost` or `http://127.0.0.1`. Other origins can't talk to the
  extension.
- The deck agent uses YouTube Music's internal player (`#movie_player`). A YouTube update can break it.
- YouTube sometimes resets the playback rate, for example after an ad. The agent re-applies the rate, and reports
  `rate_reset` if YouTube keeps changing it.
- Deck tabs must stay at full volume. Muting a tab or turning its volume down also silences the captured audio, so
  SONARA controls levels in its own mixer. The `mute` command exists, but it silences that deck's capture.
- When a deck is idle in the background, Chrome may slow its timers. State reports then arrive less often, and
  SONARA estimates the position between them.
- Tabs that show an ad, a sign-in page or an error page can't be mixed until they are back on a playing track.

## Privacy

- The extension saves no audio, no history and no listening data. Its only state is the tab id of each deck and the
  paired SONARA origin, kept in `chrome.storage.session`, which Chrome clears when the browser closes.
- Only pages on `http://localhost` and `http://127.0.0.1` can talk to it, and only **one** of them controls the decks:
  the origin (address and port) of the page that first clicked **Open decks** in this browser session. Other local
  pages (another dev server, a notebook) get `NOT_PAIRED` for every deck request, see no deck events and get no
  capture stream ids. To use the decks from a different local page, click the SONARA icon while that page is in
  front; that page then owns the decks and the previous one loses access. The pairing is kept in
  `chrome.storage.session` and is cleared when the browser closes.
- It works only on the deck tabs it opened (kept in its registry). Your other YouTube Music tabs, including copies
  of a deck tab made with **Duplicate**, are never controlled or captured.
- It makes no network requests of its own.
- Permissions: `tabCapture` (deck audio), `activeTab` (the one click per deck), `storage` (deck registry),
  `contextMenus` (right-click option), and host access to `music.youtube.com`, `localhost` and `127.0.0.1`.

## Development

- Pure logic lives in `lib/` (`protocol.js`, `registry.js`, `deckMachine.js`). These files are classic scripts in the
  extension and CommonJS in Node. Tests: `node --test "test/capture-*.test.js"`.
- To regenerate the icons: `node extension/tools/make-icons.mjs`.
