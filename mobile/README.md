# SONARA Remote (Android)

The phone app for SONARA. It connects to the SONARA server on your computer over your Wi-Fi and lets you
start and stop the DJ, pick a mood, skip, change volume and intensity, and shape the sound.

Built with Expo (SDK 58) and React Native. Android package: `com.sonara.remote`.

## Before you start

1. Start SONARA on your computer and open it in the browser. It shows a **6-digit pairing code** and the address
   to enter on your phone.
2. Your phone and computer must be on the **same Wi-Fi network**.
3. **Find your computer's IP address** (if SONARA doesn't show it):
   - Windows: open *Command Prompt* and run `ipconfig`. Use the **IPv4 Address** of your Wi-Fi or Ethernet adapter,
     for example `192.168.1.20`.
   - macOS: *System Settings → Wi-Fi → Details → IP address*.
   - The address to type in the app is `IP:port`, for example `192.168.1.20:4870` (4870 is the default port;
     if you leave the port out, the app uses 4870).
4. **Windows firewall:** the first time the SONARA server starts, Windows asks whether Node.js may communicate on
   networks. Allow it for **Private networks**. If you missed the prompt: *Windows Security → Firewall & network
   protection → Allow an app through firewall → Node.js JavaScript Runtime → tick "Private"*. Also make sure your
   Wi-Fi is set to a *Private* network profile.

## Run on your phone with Expo Go (development)

```bash
cd mobile
npm install
npx expo start
```

Install **Expo Go** from the Play Store, then scan the QR code shown in the terminal. If the phone can't load the
app, try `npx expo start --tunnel`.

Note: the version of Expo Go on your phone must support the project's Expo SDK (58). Plain `ws://` and `http://`
to your computer work in Expo Go.

## Build an installable APK

You need a free Expo account (https://expo.dev/signup). The build runs in Expo's cloud; nothing to install locally
besides Node.

```bash
cd mobile
npx eas-cli@latest login
npx eas-cli@latest build -p android --profile preview
```

The `preview` profile in `eas.json` produces an `.apk` (not an app bundle). When the build finishes, open the link
it prints on your phone, download the APK and install it (Android asks you to allow installing from your browser).
The first build asks to create a signing key — accept the default.

Cleartext (non-HTTPS) traffic is enabled for the app via `expo-build-properties`
(`android.usesCleartextTraffic: true` in `app.json`), because the server on your computer speaks plain
`http://` / `ws://` on the local network.

## Using the app

- **Connect:** enter the address and the 6-digit code. The app remembers the computer, reconnects by itself
  (waiting a little longer after each failed try), and retries at once when you reopen the app. If the computer
  goes to sleep without closing the connection, the app notices within about 25 seconds and reconnects. If the
  computer no longer accepts this phone (for example after "Forget paired phones"), the app asks for a new code.
  **Forget** (top right) removes the pairing.
- **Play:** big Start/Stop, pause/resume, skip, current song with artwork, the next transition
  ("Smooth blend into … in 0:42"), how long the session has run, current energy, volume, DJ intensity,
  bass boost, quick EQ and the songs coming up. The small dot at the top shows the output level and turns red when
  the sound is too loud.
- **Mood:** 15 ready-made moods, or describe your own in plain words.
- **Sound:** sound profiles (pick one or save your current sound), equalizer and effects.
  Whether they work follows what your computer reports: with your own music files and with "YouTube Music · full
  mixing" they work; with plain YouTube Music they are shown greyed out with a short explanation.
  The Play screen shows the current music source at the top ("Your music", "YouTube Music" or
  "YouTube Music · full mixing").

## Development

```bash
# protocol/connection tests (Node 20+), from the repository root
node --test mobile/test/

# check that the Android JavaScript bundle builds
cd mobile && npx expo export --platform android
```

### Code layout

| Path | What it does |
|---|---|
| `src/client.js` | Pure JS protocol client (no React Native imports): pairing, WebSocket connect, reconnect with backoff, commands with ack timeout, state snapshots, throttle, artwork URL resolution. WebSocket/fetch/timers are injected so it runs in Node tests. |
| `src/remote.js` | React glue: shared client, context, `useCommand`, `useControl` (optimistic, throttled controls). |
| `src/storage.js` | Saves address + token with AsyncStorage. |
| `src/screens/*` | Connect, Play, Mood, Sound screens. |
| `src/components/*` | UI building blocks, header, toast, controls bound to DJ state. |
| `test/client.test.js` | `node:test` tests with a fake WebSocket, fake fetch and fake clock. |
| `scripts/generate-icons.mjs` | Draws the black-and-purple app icons into `assets/` (no dependencies): `node mobile/scripts/generate-icons.mjs`. `test/icons.test.js` checks them. |

The protocol is documented in `../docs/ARCHITECTURE.md`, section 4.
