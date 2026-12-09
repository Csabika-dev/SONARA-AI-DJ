# Cast the live mix

SONARA can play its live mix on a Chromecast, a Google TV, or a Google/Nest speaker on the same network. The
Chromecast gets exactly what you would hear (after SONARA's limiter), transitions included. It plays a few seconds
behind, so the computer or phone goes quiet while casting and comes back when the cast ends.

Casting works with **Your music** and **YouTube Music (full mixing)**. **YouTube (simple)** can't be cast: it plays
inside YouTube's own player, so its sound never reaches SONARA's mixer. SONARA never downloads or re-hosts
YouTube audio.

## On the computer

Live view → **Cast**. Chrome (or Edge) opens its own device list; pick a device. Press **Stop casting** to end it.
Casting needs Chrome or Edge: SONARA loads Google's Cast sender library from `gstatic.com` when you press Cast.

How it works:

1. The page encodes the master output to WebM/Opus (128 kbit/s) with `MediaRecorder`
   (`src/cast/castEncoder.js`), the same tap "Record this mix" uses.
2. It uploads the bytes, four times a second, to `POST /api/cast/chunk` (host page only: loopback plus the host token).
3. The Chromecast plays `GET /api/cast/live.webm?t=<stream token>` from the computer's network address with
   Google's Default Media Receiver.
4. `src/cast/webmLive.js` keeps the WebM header and lets each player join at the next Cluster, so a player that
   connects late still gets a valid stream.

The stream token is 128 random bits, new for every cast. It only reaches the Chromecast inside the media URL, and it
stops working when the cast stops. It grants nothing but this one audio stream: the listener's library, tokens, and
settings stay behind the usual pairing token. At most four players can listen at once.

## On the phone (On this phone, Your music)

Play screen → **Cast** → **Find speakers** → tap a device. The engine page encodes the mix the same way and passes
the bytes to the native module `mobile/modules/sonara-cast`. That module runs a small HTTP relay on the phone's Wi-Fi
address (the same header + Cluster rule, `LiveRelay.kt`) and drives the Cast session with Google's Cast library
(`play-services-cast-framework`), so the phone needs Google Play services. The device list uses Android's
MediaRouter, so the card matches the rest of the app instead of a system dialog.

When the phone controls a computer (remote mode), cast from the computer instead: the computer's page does the mixing.

## Limits

- The cast is a live stream: the Chromecast can't pause or seek it. Pause SONARA instead.
- A few seconds of delay is normal (the Chromecast buffers the stream).
- The firewall on the computer must let the Chromecast reach SONARA's port (the same rule phones use to pair).
- Not verified on real hardware yet: playback on a Chromecast from both the computer and the phone, and the Android
  build of `sonara-cast` (it builds in the GitHub Actions APK workflow).
