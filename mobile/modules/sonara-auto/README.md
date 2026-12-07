# sonara-auto

Local Expo module (Android only): Android Auto (and Android Automotive) browsing and controls for SONARA through
a Media3 `MediaLibraryService` (`SonaraAutoService`) with a mirror player (`SonaraAutoPlayer`). The audio plays
elsewhere (the standalone WebView or the computer); the car's choices come back to JS as `command` events.

JS API (`index.js`): `setMoods`, `setNowPlaying`, `setPlaybackState`, `setLabels`, `setCurrentMood`,
`addListener('command', fn)`.
Wired by `mobile/src/car.js` and `mobile/src/carMap.js`. Tests: `test/sonara-auto.test.js` (run by `npm test`
through `mobile/test/native-modules.test.js`).

## What the car honours

Android Auto draws media apps with Google's own templates. An app can not draw its own screens in the car, pick
fonts, change button sizes or restyle the player. The liquid glass look and the extra-large buttons live in the
phone's Drive screen. In the car, SONARA uses what a media app may set:

| What SONARA sets | Where | What the car does with it |
| --- | --- | --- |
| Content style hints (`CONTENT_STYLE_SUPPORTED`, `CONTENT_STYLE_BROWSABLE_HINT` / `CONTENT_STYLE_PLAYABLE_HINT` = grid) | root extras and the Moods node | Moods shows as a grid of large tiles. Now playing stays a list (one wide row). |
| `SEARCH_SUPPORTED` | root extras | A search button; results are mood tiles. |
| Generated glass artwork (black, purple glow, frosted band, soft border) | `SonaraAutoArt`, served by `SonaraAutoArtProvider` | Shown on every mood tile without text (the car prints the mood's name under the tile). Tracks without a cover and hint rows get the same tile with "SONARA" in large white text. |
| Tab icons (`sonara_auto_tab_moods`, `sonara_auto_tab_now`) | `res/drawable` | Shown on the Moods and Now playing tabs (the car tints them). |
| Player commands: play/pause and next only | `SonaraAutoPlayer` | Only these standard buttons. No previous, seek, shuffle, repeat or thumbs. |
| "Change mood" custom button (a white sparkle glyph, slot of previous, then overflow) | `SonaraAutoItems.changeMoodButton` | One extra button that starts the mood after the one that is on (`setCurrentMood` from JS, so moods chosen on the phone or computer count too). The car decides its size and draws the icon in its own colour. |
| Voice: `onSearch`, `onGetSearchResult`, play-from-search | `SonaraAutoService`, `SonaraAutoBus.searchMoods` | "Play chill on SONARA" and Hungarian names ("nyugis", "késő este", "pörgős") start a mood. Case, accents, hyphens and filler words are ignored. Common single words ("night", "party", "festival") count only on their own, so "play the night drive playlist" does not change the mood. |
| English and Hungarian texts | `res/values`, `res/values-hu`, or `setLabels` from JS | Tab names, hints and the Change mood label. |

### Artwork and its safety

- Tiles are drawn with `Canvas` (512 x 512 JPEG) and kept in a 4 MB in-memory LRU cache. Nothing is written
  to disk.
- The car can not read files private to the app, so tiles are served as `content://<app id>.sonaraauto.art/art/...`
  URIs. The provider is read-only (mode `r`; insert, update and delete throw), serves only tiles for the
  current moods plus the SONARA tile, and is **not exported**.
- `SonaraAutoService` grants read access to the `/art/` prefix only (`FLAG_GRANT_READ_URI_PERMISSION` with
  `FLAG_GRANT_PREFIX_URI_PERMISSION`, restricted by `<grant-uri-permission android:pathPrefix="/art/" />`). Only
  verified car hosts get the grant, after `onConnect` has accepted them (system image or Google Play installs
  of the packages in `CAR_HOSTS`).
- A mood's tile URI contains a hash of its name. When the language changes, the car loads the new tile.
- If JS sends an `http(s)` artwork URL, the car uses it instead of the generated tile.

### Purple accent (not set from this module)

Android Auto may tint a media app with the app theme's `colorPrimaryDark` (background) and `colorAccent`
(progress bar and highlights). Expo's `"primaryColor"` in `app.json` writes only `colorPrimary`, and prebuild
sets neither `colorPrimaryDark` nor `colorAccent` from the app config, so `app.json` alone does not change the
car. A small config plugin (`withAndroidColors` / `withAndroidStyles` from `expo/config-plugins`) would have to
add `colorAccent` #8B5CF6 and `colorPrimaryDark` #000000 to `AppTheme`; none is added today. Current Android Auto
versions mostly use their own dark theme and ignore these colours. The brand colours are in
`res/values/sonara_auto_colors.xml`.

### Not verified here

The Kotlin is only compiled in the Android build (CI). The look in a real car or the Desktop Head Unit,
including grid tile size, custom button placement and artwork loading, still needs a check on a device.
