# addons.mozilla.org listing: SONARA for YouTube Music

Texts for the public Firefox listing of the add-on built from `extension-ytm/`. Paste them into the Developer Hub
(<https://addons.mozilla.org/developers/addons> > SONARA for YouTube Music > **Edit Product Page**). The summary,
category, homepage, license and reviewer notes also travel with every listed submission from
[`amo-metadata.json`](amo-metadata.json); keep the two files in step.

How the submission works: [FIREFOX-SIGNING.md](../FIREFOX-SIGNING.md) (account, API keys, GitHub secrets) and the
*Firefox add-on* workflow (`.github/workflows/firefox-addon.yml`, channel `listed`).

## Basics

| Field | Value |
|---|---|
| Name | SONARA for YouTube Music |
| Add-on id | `sonara-ytm@sonara-ai-dj` (`extension-ytm/manifest/firefox.json`) |
| Slug (URL) | `sonara-for-youtube-music` |
| Category | Photos, Music & Videos (`photos-music-videos`) |
| Tags | dj, music, youtube music, mixer, playlist, automix, beatmatching |
| License | GNU General Public License v3.0 only (`GPL-3.0-only`) |
| Homepage | https://csabika-dev.github.io/SONARA-AI-DJ/ |
| Support site | https://github.com/Csabika-dev/SONARA-AI-DJ/issues |
| Support email | leave empty (support runs through GitHub issues) |
| Firefox versions | 140 or newer (desktop); Firefox for Android 142 or newer |
| Requires payment | No |
| Data collection (`data_collection_permissions`) | None |

## Summary (240 of 250 characters)

An autonomous DJ for YouTube Music. Pick a mood and SONARA mixes song after song like a DJ: tempo-matched, beats
locked, transitions on the phrase, harmonic key choices. Learns your taste. No account, no server: it all runs in
your browser.

## Description

SONARA turns music.youtube.com into a DJ that mixes for you.

**Pick a mood, press Start.** SONARA plans an energy curve for the set, picks every song and mixes from one into the
next the way a DJ would:

- **Two decks** with tempo matching that keeps the pitch, and beats locked together.
- **Transitions on the phrase**: bass swaps, EQ blends, filter sweeps and echo outs, chosen to fit the mood and its
  energy. Key-compatible songs are preferred.
- **Listening ahead**: while one song plays, the next one is analysed (tempo, key, phrases) so the mix lands on the
  beat.
- **Your music**: mix from a mood, one of your playlists, your Liked songs, a pasted playlist link or artists you like.
  Stick to the source or add similar songs.
- **Learns your taste**: Like, Dislike and Never play. Early skips count a little too.
- **Sound**: bass, mid and treble, bass boost, effects and volume.
- **Save the set**: copy the tracklist, or save it to YouTube Music as a private playlist (only after you confirm).
- **Optional free AI planner**: describe a vibe in your own words and a local AI on your own computer (Ollama or
  LM Studio) plans the set. Off until you press "Use free AI".
- English and Hungarian.

**Private by design.** No account, no SONARA server, no analytics. Song analysis and your taste profile stay in the
add-on's storage on your computer.

How it works: SONARA adds a panel to YouTube Music with two small official YouTube players (the decks), each with its
own audio chain. While SONARA plays, the normal YouTube Music player is paused; press Stop to use it again.

SONARA is free and open source (GPL-3.0): https://github.com/Csabika-dev/SONARA-AI-DJ

Not affiliated with or endorsed by YouTube or Google. YouTube Music and the music belong to their rights holders;
SONARA does not download, store or redistribute any music.

## Privacy policy

Paste this as the add-on's privacy policy (Developer Hub > Edit Product Page > Privacy Policy).

> **SONARA for YouTube Music: privacy policy**
>
> SONARA for YouTube Music does not collect, sell or share personal data. It has no server of its own, no account and
> no analytics or tracking.
>
> **What the add-on stores, only in your browser** (the add-on's local storage on your computer): your settings
> (language, sound, source and AI planner choices), your taste profile (songs and artists you liked, disliked or
> chose never to play, and small signals from skips and full plays), the measured analysis of songs (tempo, key,
> beat and phrase positions) so they are not analysed twice, and short-lived state of the running set. Removing the
> add-on deletes all of it; "Reset what SONARA learned" in the panel clears the taste profile.
>
> **Who the add-on talks to:**
> - **YouTube Music and YouTube's embedded players** (music.youtube.com, www.youtube.com/embed,
>   www.youtube-nocookie.com/embed), with your own YouTube session, to search, read the playlists and Liked songs you
>   choose as a source, and play songs. Only when you ask for it does it change your account: "Also like it on
>   YouTube Music" (off by default) likes the song you liked in SONARA, and "Save set to YouTube Music" creates a
>   private playlist after you confirm. Google's own privacy policy applies to YouTube.
> - **Your own computer, only if you set up the free AI planner.** After you press "Use free AI" and allow access to
>   127.0.0.1 / localhost, the add-on sends the mood you picked and the words you typed to describe a vibe to Ollama
>   (port 11434) or LM Studio (port 1234) running on your computer, and checks whether the SONARA desktop app answers
>   on port 4870. Nothing goes to any other address.
>
> Nothing else is sent anywhere. Questions: https://github.com/Csabika-dev/SONARA-AI-DJ/issues

## Notes to reviewer

These are sent with each listed version as `version.approval_notes` (see `amo-metadata.json`); paste them in the
Developer Hub too if you upload by hand.

> **Bundled code.** The add-on is built with esbuild (bundled into IIFE scripts and minified). The source archive
> uploaded with each version (`sonara-ytm-source-<version>.zip`, made by `extension-ytm/scripts/sign-firefox.mjs`)
> holds the human-readable sources and `SOURCE-BUILD.txt`.
>
> **Build steps** (Node.js 22 or newer and npm, any OS), in the folder of the source archive:
> 1. `npm ci`
> 2. `node extension-ytm/build.mjs --prod --target=firefox --version=<this version>`
>
> The result is `extension-ytm/dist/firefox`, identical to the submitted package. `extension-ytm/src` is the add-on,
> `src/` the shared engine it imports (audio analysis, DJ logic). Public repository:
> https://github.com/Csabika-dev/SONARA-AI-DJ (GPL-3.0).
>
> **How to test.** Open https://music.youtube.com (best signed in with any Google account), grant the three site
> permissions on the welcome page, click the purple SONARA button at the bottom right, pick a mood tile and press
> Start. The two decks are YouTube embed players; the content script in those frames controls playback and runs the
> deck's audio effects, and only acts in frames SONARA opened itself (a session secret in the URL hash).
>
> **Network.** Only music.youtube.com (the user's own session) and the YouTube embed players. The optional host
> permissions `http://127.0.0.1/*` and `http://localhost/*` are requested only when the user presses "Use free AI":
> the background then calls Ollama (11434) or LM Studio (1234) on the user's computer, and probes the SONARA desktop
> app on port 4870. No remote code, no `eval`, no analytics, no other servers.

## Screenshots and icon

- Icon: `extension-ytm/icons/icon-128.png` (AMO also takes the 64 px size from the package).
- Screenshots (1280x800 recommended): the SONARA panel on YouTube Music with the Mix tab (mood tiles), a set
  playing with "Up next" and "Listening ahead", and the Music tab with the source choices. Take them from your own
  account; avoid showing personal playlists or your account avatar.
