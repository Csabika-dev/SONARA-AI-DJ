# PHONE-MEDIA: phone media session and rear screen

Status: built on branch `phone-glass` (PHONE-GLASS builder B). Scope: the Android remote app in `mobile/`.

The Android remote can control SONARA from outside the app:

- The phone's volume keys and the system volume panel set SONARA's volume on the computer.
- The lock screen and the control centre show the current track with play/pause, next and stop.
- An experimental remote runs on the rear screen of the Xiaomi 17/18 Pro.

SONARA itself still plays on the computer. The phone never plays audio. Every control becomes a normal
remote command over Wi-Fi (`setVolume`, `pause`, `resume`, `skip`, `stop`). The protocol is unchanged.

## Files

| File | Purpose |
|---|---|
| `mobile/modules/sonara-media/` | Local Expo module (Android only), picked up by autolinking. No config plugin. |
| `.../SonaraMediaModule.kt` | Expo module `SonaraMedia`: JS functions and events. |
| `.../SonaraMediaService.kt` | Foreground service (type `mediaPlayback`) that owns the `MediaSession`, the remote `VolumeProvider` and the MediaStyle notification. |
| `.../SonaraMediaBus.kt` | Process-wide link between the module, the service and the rear activity. |
| `.../RearActivity.kt` | Rear-screen remote with programmatic views. |
| `.../RearDisplays.kt` | Finds a secondary built-in display with public `DisplayManager` APIs. |
| `mobile/modules/sonara-media/index.js` | JS API. Every function is a safe no-op without the native module. |
| `mobile/src/mediaMap.js` | Pure, tested mapping: state to metadata, volume steps, actions to commands, settings. |
| `mobile/src/media.js` | React bridge: `MediaBridge` (mounted in `Main`) and `useMediaSettings`. |
| `mobile/src/components/MediaSettings.js` | The "Phone controls" block on the Sound tab. |

## What works, and how sure we are

| Feature | Mechanism | Status |
|---|---|---|
| Hardware volume keys and the system volume panel set SONARA's volume | Framework `android.media.session.MediaSession` + `setPlaybackToRemote(VolumeProvider)`, `VOLUME_CONTROL_ABSOLUTE`, 20 steps | Documented Android API. On HyperOS 4, screen-off use and the Xiaomi volume panel slider are unverified. |
| Lock screen and control centre controls (play/pause, next, stop) and metadata | Same session + `Notification.MediaStyle().setMediaSession(token)` in a `mediaPlayback` foreground service | Documented |
| Rear screen remote (Xiaomi 17/18 Pro) | Own `RearActivity` with `<meta-data android:name="miui.rear.policy" android:value="1"/>`, launched with `ActivityOptions.setLaunchDisplayId(rearId)` | **Not documented by Xiaomi.** One developer reported it working on an 18 Pro Max with HyperOS 4. Experimental, behind a button. |
| System rear "now playing" card | Fed by media notifications, but reportedly only for a firmware allowlist of package names | **Probably not available** to `com.sonara.remote`. We do not work around it. |

We do not use `Presentation`, overlay windows, Xiaomi focus notifications or Super Island (`miui.focus.param`),
or androidx.media or media3.

## Known limits and risks

- **Volume keys**
  - The keys reach the remote session only while it reports PLAYING. When SONARA is paused or stopped, the
    keys control the phone's own volume.
  - A local app that is playing (Spotify, for example) may take the keys.
  - Screen-off behaviour on HyperOS 4 / Android 17 is unverified, and so is whether Xiaomi's volume panel
    shows the remote slider.
  - Mute is not offered through the session. Android rejects mute toggles for remote sessions, so mute is in
    the app.
  - The fallback is the volume slider in the app.
- **Background**
  - The JS WebSocket must stay alive while the app is in the background. The foreground service keeps the
    process alive, but Android can still tear down the React Native runtime.
  - If commands stop working after the app is swiped away, record it below. This phase has no native
    WebSocket client.
  - The session starts only while the app is in the foreground, because Android 12+ refuses to start a
    foreground service from the background. A short disconnect does not stop a running session, so it does not
    have to restart from the background. It stops when you unpair, when both settings are off, or when the app
    closes.
- **Notifications**: on Android 13+ the app asks for the notification permission once. Android exempts
  media-session notifications, so a denial is not fatal.
- **Rear screen**
  - The route relies on undocumented Xiaomi behaviour (`miui.rear.policy`).
  - The layout assumes a 912 x 596 canvas, with the camera bump in the left 30 %, which stays empty.
  - When the phone dozes, Xiaomi's clock may take over. Tap "Show on rear screen" again. This phase has no
    relaunch loop.
  - The button appears only when a non-private secondary display that is smaller than the main screen exists.
    No display id is ever guessed.
  - `RearActivity` is not exported, so other apps cannot launch it over the lock screen. The app starts it with
    an explicit intent, which does not need export. If a device test shows that Xiaomi's rear launcher needs
    `android:exported="true"`, restore it and record that here.
- **Rear music card**
  - It is probably limited to an allowlist.
  - **Never** change the applicationId or publish under another app's package name to get onto it.

## JS API (`mobile/modules/sonara-media/index.js`)

```js
isAvailable()                 // -> boolean (false in Expo Go / iOS / web / older APKs)
start(options)                // -> Promise<boolean>; call while the app is in the foreground
stop()                        // -> Promise<void>; session released, service stopped, notification gone
update(info)                  // -> void; kept and shown once the session runs
setVolumeKeysEnabled(on)      // -> void
getRearDisplay()              // -> { id, width, height } | null
showOnRearScreen()            // -> Promise<boolean>
hideRearScreen()              // -> Promise<void>
addListener(event, fn)        // -> { remove() }
```

`start(options)`: `{ volumeSteps: 20, volumeKeys, channelName, channelDescription, labels: { play, pause, next, stop, openApp } }`.

`update(info)`: `{ title, artist, album, artworkUrl, durationMs, positionMs, playing, running, canSkip, volume, connected, showOnLockScreen }`.
All values are plain strings, numbers and booleans. `artworkUrl` is an absolute http(s) URL or `''`. The
phone's token is added only for artwork on the paired computer.

Events:

| Event | Payload | When |
|---|---|---|
| `onVolume` | `{ steps, max }` | Volume keys, the system panel or the rear-screen buttons |
| `onTransport` | `{ action: 'play' \| 'pause' \| 'next' \| 'stop' }` | Session callback, notification action or rear-screen button |
| `onRear` | `{ visible }` | The rear activity was created or destroyed |

There is no `previous` action, because SONARA has no previous command. After a key press, JS ignores the
server's volume echoes for 800 ms (`VOLUME_HOLD_MS`) so the system slider does not jump back.

## Device checklist (Xiaomi 18 Pro)

Fill in the results after installing the CI-built APK.

| Check | Expected | Result |
|---|---|---|
| Volume keys with the screen on, SONARA playing | SONARA's volume moves 5 % per press; the app's slider follows | |
| Volume keys with the screen off | Same as above (unverified on HyperOS 4) | |
| HyperOS volume panel | Shows a slider for SONARA that sets the computer's volume | |
| Lock screen controls | Title, artist, artwork; play/pause, next, stop work | |
| Control centre media card | Same controls as the lock screen | |
| Rear music card shows SONARA? | Probably no (allowlist) | yes / no: |
| "Show on rear screen" | The remote opens on the rear display | |
| Camera-bump clearance | Nothing is hidden under the camera bump | |
| Doze behaviour | What happens when the rear screen dozes | |
| App swiped away | Do the controls still work? | |
