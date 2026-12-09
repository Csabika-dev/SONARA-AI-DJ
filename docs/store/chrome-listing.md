# Chrome Web Store listing: SONARA for YouTube Music

Texts for the Chrome Web Store item built from `extension-ytm/`. The upload package is
`sonara-ytm-chrome-<version>.zip` on each GitHub Release (made by `.github/workflows/chrome-extension.yml`, or locally
with `node extension-ytm/build.mjs --prod --zip --target=chrome` → `extension-ytm/dist/sonara-ytm-chrome.zip`).

Only this extension goes to the store. **SONARA Capture** (`extension/`) belongs to the desktop app and is not listed.

## Store listing tab

| Field | Value |
|---|---|
| Name (from the package) | SONARA for YouTube Music |
| Summary (from the package, 132 characters max) | An autonomous DJ for YouTube Music: beatmatched, tempo-matched, phrase-aligned mixes. |
| Category | Entertainment |
| Language | English (the package also carries Hungarian) |
| Homepage URL | https://csabika-dev.github.io/SONARA-AI-DJ/ |
| Support URL | https://github.com/Csabika-dev/SONARA-AI-DJ/issues |
| Mature content | No |

**Description** (same text as the Firefox listing, [firefox-listing.md](firefox-listing.md#description)). Keep the
last paragraph ("Not affiliated with or endorsed by YouTube or Google...") in it: the store checks for it, see the
review notes below.

**Graphics:** icon 128x128 (`extension-ytm/icons/icon-128.png`), at least one screenshot 1280x800 or 640x400 (the
panel on YouTube Music), small promo tile 440x280 (optional). Do not use YouTube's logo in the promo images.

## Privacy practices tab

**Single purpose**

> SONARA for YouTube Music is an automatic DJ for music.youtube.com: it plays songs from YouTube Music on two embedded
> players and mixes them into each other (tempo matching, beat-aligned transitions, EQ and effects), choosing the
> songs from a mood or a source the user picks.

**Permission justifications**

| Permission | Justification |
|---|---|
| `storage` | Keeps the user's settings, taste profile (liked, disliked and never-play songs) and the measured analysis of songs (tempo, key, beats) on this computer, so songs are not analysed again. |
| `unlimitedStorage` | The song analysis cache (beat grids and phrase positions for every song played) grows past the default 10 MB quota over time; without it older analyses would be lost and songs re-analysed during a set. |
| Host `https://music.youtube.com/*` | The extension's panel and DJ controller run on YouTube Music: they read the songs, playlists and Liked songs the user picks as a source and pause the normal player while SONARA mixes. |
| Host `https://www.youtube.com/embed/*` | The two decks are official YouTube embedded players. A content script in these frames controls playback (cue, play, tempo) and runs each deck's audio effects so the songs can be mixed. It only acts in frames the extension opened itself (session secret in the URL). |
| Host `https://www.youtube-nocookie.com/embed/*` | Same as above, for YouTube's privacy-enhanced embed domain, which the decks switch to when YouTube refuses the regular embed. |
| Optional host `http://127.0.0.1/*`, `http://localhost/*` | Asked only when the user presses "Use free AI": the background then talks to a local AI (Ollama or LM Studio) on the user's own computer to plan the set from a typed description, and checks whether the SONARA desktop app runs there. Never contacted otherwise. |
| `web_accessible_resources` (`analyzer/*` on music.youtube.com) | A hidden extension frame on YouTube Music runs the audio analysis in a worker, off the page's main thread. |

**Remote code:** No, I am not using remote code. All JavaScript is in the package (bundled with esbuild); the build
fails on `eval`, `new Function` and string timers.

**Data usage** (what to tick):

- Personally identifiable information, health, financial, authentication, personal communications, location: **not
  collected**.
- Web history: **not collected** (the extension only works on music.youtube.com and keeps no browsing history).
- User activity: **not collected** in the store's sense. Likes, skips and full plays are used only on the device to
  learn the user's taste and are never transmitted.
- Website content: **not collected**. Song titles and artists are read from YouTube Music to play and mix them; they
  stay on the device.
- Certify all three statements: data is not sold to third parties; not used or transferred for purposes unrelated
  to the single purpose; not used or transferred to determine creditworthiness or for lending.

**Privacy policy URL:** publish the policy from [firefox-listing.md](firefox-listing.md#privacy-policy) (for example as
a page of the project website) and enter its URL.

## Distribution tab

- Visibility: Public (or Unlisted for a first test).
- Regions: all.
- Price: free.

## Review risk: YouTube

Chrome Web Store reviewers look closely at extensions that work with YouTube. Things that help this one pass:

- It does **not download** videos or audio, does **not remove or block ads** (it waits for an ad on a deck to end), and
  plays everything through YouTube's own embedded players, which the YouTube terms allow.
- Keep the "Not affiliated with YouTube or Google" sentence in the description and do not use "YouTube" as the first
  word of the name or YouTube logos in images. The name "SONARA for YouTube Music" describes compatibility, which the
  branding guidelines allow.
- Be ready to explain the `embed` content scripts (they change playback tempo and apply audio effects for mixing) and
  `unlimitedStorage`. Paste the justifications above word for word.
- Likely rejection reasons and what to do: "Use of trademarks" → adjust name/images as above; "Excessive permissions"
  → point to the justification table; "Functionality not working" → reviewers need a YouTube Music page that plays,
  so add a test note: "Open music.youtube.com, click the purple SONARA button at the bottom right, pick a mood, press
  Start."
- A rejection can be appealed from the developer dashboard. Rights holders can also complain to Google about any
  YouTube-related extension; SONARA's design (official players, no downloads) is the best defence.

## First upload (by hand)

1. Register at <https://chrome.google.com/webstore/devconsole> (one-time USD 5 developer fee, paid in the dashboard;
   2-step verification on the Google account is required).
2. **New item** → upload `sonara-ytm-chrome-<version>.zip` from the GitHub Release.
3. Fill the Store listing, Privacy practices and Distribution tabs from this file, then **Submit for review**.
4. Later versions: raise the version (a new tag), download the new zip from the release, **Package → Upload new
   package**, submit. The store refuses a version number it has already seen.
