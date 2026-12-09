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

## Install the APK (recommended)

Every SONARA release on GitHub comes with a ready-to-install `sonara-remote.apk`. You don't need Expo Go, an Expo
account or any developer tools.

> **The first release is coming soon.** Until a release with `sonara-remote.apk` appears on the Releases page,
> build the APK yourself (see [How the APK is built](#how-the-apk-is-built-github-actions) or
> [Build the APK on your computer](#build-the-apk-on-your-computer)) and install it with steps 2 and 3 below.

1. On your phone, open the latest release:
   https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest and tap **sonara-remote.apk** under *Assets*.
   (Direct link: https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest/download/sonara-remote.apk)
2. Open the downloaded file. Android asks whether your browser may **install unknown apps**: tap *Settings*, turn
   on *Allow from this source*, go back and tap *Install*. On older Android versions the switch is called
   *Unknown sources* (*Settings → Security*).
3. If Play Protect warns about an unknown developer, tap *More details → Install anyway*. The app isn't in the
   Play Store, so Google hasn't scanned it. Afterwards you can turn "install unknown apps" off again for your browser.

**Updating:** from v0.8.0 on the app updates itself. Once a day it checks the latest GitHub release. On Wi-Fi it
downloads the new APK by itself (on mobile data only when you tap *Download*) and checks it against the release's
`.sha256`. It installs when you leave the app, unless the phone is playing a set, or straight away with
*Install now*. The first time, Android asks you to allow SONARA to install apps. From Android 12 on, later updates
usually go through without a prompt (some phones still show one).

By hand: install the newer `sonara-remote.apk` over the old one; the pairing is kept. Android only accepts an
update signed with the same key as the installed app. If it refuses ("App not installed" / "package conflicts"),
uninstall SONARA Remote first and pair again.

**Checking the download:** each release also has `sonara-remote.apk.sha256`. Compare it with
`sha256sum sonara-remote.apk` (Linux/macOS: `shasum -a 256`, Windows: `certutil -hashfile sonara-remote.apk SHA256`).

The APK contains code for 64-bit and 32-bit ARM phones (`arm64-v8a`, `armeabi-v7a`), which covers practically every
Android phone. Cleartext (non-HTTPS) traffic is enabled for the app via `expo-build-properties`
(`android.usesCleartextTraffic: true` in `app.json`), because the server on your computer speaks plain
`http://` / `ws://` on the local network.

## How the APK is built (GitHub Actions)

`.github/workflows/android.yml` builds the APK on GitHub's servers, without Expo's cloud.

**In a fork, enable workflows first:** GitHub turns off Actions in new forks, so open your fork's *Actions* tab and
click the button to enable workflows before you push a tag. A tag pushed before that runs nothing and creates no
release.

- **Push a tag** `vMAJOR.MINOR.PATCH` (for example `git tag v0.2.0 && git push origin v0.2.0`): the workflow
  stamps the version from the tag into `app.json` (`scripts/android-version.mjs`: `v0.2.0` → version `0.2.0`,
  versionCode `2000`; `MAJOR*1000000 + MINOR*1000 + PATCH`, so later tags always install over earlier ones), runs
  `npx expo prebuild --platform android --no-install`, then `./gradlew assembleRelease`, and uploads
  `sonara-remote.apk` plus its `.sha256` to the GitHub Release for that tag (creating the release if needed). A tag
  with a suffix such as `v0.3.0-beta.1` becomes a pre-release (not shown as "latest").
- **Run it by hand** (*Actions → Android APK → Run workflow*): the APK is attached to the workflow run as the
  `sonara-remote-apk` artifact. If you pick a tag under *Use workflow from*, it is also uploaded to that release.

### Signing

Without any setup, the APK is signed with the public React Native **debug** keystore. It installs fine, but anyone
can sign an app with that key, so for real releases add your own key as **repository secrets**
(*Settings → Secrets and variables → Actions*):

| Secret | Value |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | the keystore file, base64-encoded |
| `ANDROID_KEYSTORE_PASSWORD` | the keystore password |
| `ANDROID_KEY_ALIAS` | the key alias, for example `sonara` |
| `ANDROID_KEY_PASSWORD` | the key password (often the same as the keystore password) |

Create a keystore once with the JDK's `keytool` and keep it (and the passwords) somewhere safe: if it's lost, users
have to uninstall and reinstall to get updates.

```bash
keytool -genkeypair -v -storetype PKCS12 -keystore sonara-release.jks -alias sonara \
  -keyalg RSA -keysize 4096 -validity 10000
base64 -w 0 sonara-release.jks > sonara-release.jks.b64      # macOS: base64 -i sonara-release.jks
# Windows PowerShell: [Convert]::ToBase64String([IO.File]::ReadAllBytes("sonara-release.jks")) > sonara-release.jks.b64
```

Paste the contents of `sonara-release.jks.b64` into `ANDROID_KEYSTORE_BASE64`, then delete the `.b64` file. Never
commit the keystore (`*.jks` and `*.keystore` are in `.gitignore`). The workflow checks the signature with
`apksigner` and fails if the secrets are set but the APK still carries the debug key. Switching from the debug key
to your own key once means users must uninstall the old app once.

## Build the APK on your computer

Needs Node 22+, **JDK 17** and the **Android SDK** (Android Studio installs it; set `ANDROID_HOME`).

```bash
cd mobile
npm install
npx expo prebuild --platform android --no-install
cd android
./gradlew assembleRelease          # Windows: gradlew.bat assembleRelease
```

The APK is `android/app/build/outputs/apk/release/app-release.apk`, signed with the debug key. To sign with your
own keystore add
`-Pandroid.injected.signing.store.file=/path/to/sonara-release.jks -Pandroid.injected.signing.store.password=…
-Pandroid.injected.signing.key.alias=sonara -Pandroid.injected.signing.key.password=…`.
`android/` is generated (and git-ignored); `npx expo prebuild` recreates it from `app.json`. Prebuild also rewrites
the `android`/`ios` scripts in `package.json` to `expo run:*`; don't commit that change.

Alternatively, `eas.json` keeps a `preview` profile for Expo's cloud build service
(`npx eas-cli@latest build -p android --profile preview`), which needs a free Expo account.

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

## Using the app

- **Connect:** tap **Scan QR code** and scan the QR in SONARA on your computer (**Settings → Phone remote**), or
  scan it with the phone camera: the link opens the app and pairs it. You can also paste the link into the address
  field, or enter the address and the 6-digit code by hand. The scan button appears only in builds that include
  the scanner module; see `../docs/QR-LINKING.md`.
  Either way, the app remembers the computer, reconnects by itself
  (waiting a little longer after each failed try), and retries at once when you reopen the app. If the computer
  goes to sleep without closing the connection, the app notices within about 25 seconds and reconnects. If the
  computer no longer accepts this phone (for example after "Forget paired phones"), the app asks for a new code.
  **Forget** (top right) removes the pairing.
- **Play:** big Start/Stop, pause/resume, skip, current song with artwork, the next transition
  ("Smooth blend into … in 0:42"), how long the session has run, current energy, volume, DJ intensity,
  bass boost, quick EQ and the songs coming up. The small dot at the top shows the output level and turns red when
  the sound is too loud.
  - **Like / Dislike** under the current song teach the DJ what you want more or less of. They always rate the
    song the phone shows, even if the computer has just moved on. **Dislike also skips the song.** "Liked" (or
    "Disliked", when the song could not be skipped) stays lit while that song plays; tap it again to remove the
    rating. With an older SONARA on the computer the buttons are greyed out with a short note.
  - **Listening ahead** (in "Coming up") shows the DJ preparing the next song: waiting, listening/analysing with
    a progress bar, "Ready to mix" with its BPM and key, "Estimated from genre", or that it picks another song.
- **Mood:** 15 ready-made moods, or **Describe a vibe** in plain words.
- **Sound:** sound profiles (pick one or save your current sound), equalizer and effects.
  Whether they work follows what your computer reports: with your own music files and with "YouTube Music · full
  mixing" they work; with plain YouTube Music they are shown greyed out with a short explanation.
  The Play screen shows the current music source at the top ("Your music", "YouTube Music" or
  "YouTube Music · full mixing").
- **Language:** English or Hungarian (magyar). The app starts in your phone's language (Hungarian when the phone
  is set to Hungarian, English otherwise). Switch with **EN / HU** on the Connect screen or under **Sound → Settings**;
  the choice is remembered. Song titles and artists are never translated.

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
| `src/remote.js` | React glue: shared client, context, `useCommand`, `useControl` (optimistic, throttled controls), `sonara://` deep links (`Linking`). |
| `src/pairLink.js`, `src/pairFlow.js` | Pure QR/deep-link parsing and the pairing decision (ignore same computer, re-pair to another, scan results, pasted links). Tested in `test/pairLink.test.js` and `test/pairFlow.test.js`. |
| `src/live.js` | Pure JS readers for optional DJState fields: liked state, "listening ahead" (`next.analysis`), planner label, "unknown command" detection. Tested in `test/live.test.js`. |
| `src/storage.js` | Saves address + token (and the chosen language) with AsyncStorage. |
| `src/i18n/*` | Strings: `en.js` (default and fallback), `hu.js`, `index.js` (pure `t(key, vars)` with `{var}` interpolation and plural forms, locale resolution), `react.js` (`useT` hook, device language from React Native's `I18nManager`/`Intl` with no extra native module, remembered choice). `test/i18n.test.js` checks that every English key exists in Hungarian with the same placeholders. |
| `src/screens/*` | Connect, Play, Mood, Sound screens. |
| `src/components/*` | UI building blocks, header, toast, controls bound to DJ state. |
| `test/client.test.js` | `node:test` tests with a fake WebSocket, fake fetch and fake clock. |
| `scripts/generate-icons.mjs` | Draws the black-and-purple app icons into `assets/` (no dependencies): `node mobile/scripts/generate-icons.mjs`. `test/icons.test.js` checks them. |
| `scripts/android-version.mjs` | Stamps `version` and `android.versionCode` in `app.json` from a release tag (used by the Android workflow). |
| `test/android-build.test.js` | Checks `.github/workflows/android.yml` (parsed with the dependency-free `test/yaml-lite.mjs`), the APK-related `app.json` settings and the version stamping. |

The protocol is documented in `../docs/ARCHITECTURE.md`, section 4.
