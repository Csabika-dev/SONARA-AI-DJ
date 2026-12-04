# YT Music Auto DJ (legacy)

> **Archived.** This is the original standalone extension that came before
> [SONARA Capture](../README.md). It is kept for reference only and is not developed
> further. It is separate from SONARA Capture: loading `extension/` installs SONARA
> Capture, not this auto-DJ.

A Chrome extension that adds an auto-DJ to [YouTube Music](https://music.youtube.com).
Pick a mood and it picks the songs, keeps the queue full, and mixes from one track
into the next with DJ-style transitions.

## Features

- **Moods:** Chill, Party, Hype, Focus, Happy, Sad, Romantic, Late Night, Throwback,
  or **Custom** (type any vibe, like "rainy sunday jazz").
- **Picks songs for you:** searches YouTube Music for each mood, shuffles the results,
  avoids repeats and puts different artists back to back. When the mood's searches run
  out, it branches into "songs like <current artist>".
- **DJ transitions** (made with the Web Audio API):
  - *Smooth fade*: the outgoing track is faded and EQ'd down.
  - *Filter sweep*: a low-pass sweep on the way out and a high-pass sweep on the way in.
  - *Echo out*: the last beat repeats as an echo while the next track drops in.
- **Skip outros / intros:** it mixes before the slow ending, and for high-energy moods
  it skips into the next song.
- **DJ voice** (optional): announces the next track over the intro, like a radio DJ.
- **Follows you:** if you skip or pick a song yourself, the DJ carries on from there.
- Waits through ads before it fades the next song in.

## Install

1. Download the SONARA repository: **Code → Download ZIP**, then unzip it.
2. Open `chrome://extensions` in Chrome (or Edge: `edge://extensions`).
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the `extension/legacy/` folder (not `extension/`,
   which is SONARA Capture).
5. Open https://music.youtube.com. An **Auto DJ** button (mixer icon) appears at the
   bottom right.

## Use

1. Click the **Auto DJ** button, pick a mood, and adjust the transition style and mix length if you want.
2. Click **Start DJ**.
3. Use **Mix next now** to jump to the next track with a transition, and **Stop** to hand
   control back to YouTube Music.

## Known limitations

- YouTube Music's own player bar may not show the title of tracks the DJ loads. The DJ
  panel shows what's playing and what's next.
- Transitions happen in sequence: one song fades out, then the next fades in. The tracks
  don't overlap, because YouTube Music only plays one track at a time.
- It uses YouTube Music's internal web API, so a YouTube update could break song
  search.
