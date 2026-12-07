// Pure logic for the phone's Drive screen (src/screens/DriveScreen.js): huge controls for use in a car mount.
// No React Native imports: node --test runs this file directly (mobile/test/drive.test.js).
//
// The Drive screen sends the same commands as the Play and Mood screens and Android Auto (src/carMap.js), so it
// works in both modes: "On this phone" (the phone's own engine) and "Remote for my computer".

import { carCommandToRemote, carMoods } from './carMap.js';

/** Sizes in dp. Every control is at least `target` tall; play / pause is a `play` dp circle. */
export const DRIVE_SIZE = Object.freeze({
  target: 96, // minimum height of every control (Exit, Next, Mood, mood tiles)
  play: 160, // the play / pause circle
  bar: 112, // the Mood / Next row
  title: 34, // now playing: title font size
  artist: 24, // now playing: artist font size
  tile: 22, // mood tile font size
});

// No previous-track button: a DJ set only goes forward (carMap.js maps 'previous' to nothing).

/** Moods a driver can start: the presets (the custom mood needs typed words, so it stays in the Mood tab). */
export function driveMoods(moods) {
  return carMoods(moods);
}

/**
 * What the big round button does now: { kind: 'play' | 'pause', labelKey, a11yKey, enabled }.
 * Not running -> start; paused -> resume; playing -> pause. Offline: disabled.
 */
export function drivePrimary(state, live = true) {
  const s = state && typeof state === 'object' ? state : {};
  const running = !!s.running;
  const paused = !!s.paused;
  if (running && !paused) return { kind: 'pause', labelKey: 'drive.pause', a11yKey: 'drive.pauseA11y', enabled: !!live };
  if (running && paused) return { kind: 'play', labelKey: 'drive.resume', a11yKey: 'drive.resumeA11y', enabled: !!live };
  return { kind: 'play', labelKey: 'drive.start', a11yKey: 'drive.startA11y', enabled: !!live };
}

/**
 * The remote command for the big round button, or null. Starting reuses the mood that was last chosen (with its
 * words for a custom mood), like the Play screen; the rest is the car's own mapping.
 */
export function drivePrimaryCommand(state) {
  const s = state && typeof state === 'object' ? state : {};
  if (!s.running) {
    const mood = s.mood && typeof s.mood === 'object' ? s.mood : null;
    if (mood && typeof mood.id === 'string' && mood.id) {
      if (mood.id === 'custom') {
        const text = typeof mood.text === 'string' ? mood.text.trim() : '';
        return text ? { cmd: 'start', args: { mood: 'custom', text } } : { cmd: 'start', args: {} };
      }
      return { cmd: 'start', args: { mood: mood.id } };
    }
    return { cmd: 'start', args: {} };
  }
  return carCommandToRemote({ type: s.paused ? 'play' : 'pause' }, s, []);
}

/** The remote command for Next, or null while nothing runs. */
export function driveNextCommand(state) {
  return carCommandToRemote({ type: 'next' }, state, []);
}

/** The remote command for a mood tile (change the mood, or start with it), or null for an unknown mood. */
export function driveMoodCommand(state, moodId, moodIds) {
  return carCommandToRemote({ type: 'mood', moodId }, state, moodIds);
}

/**
 * Now playing in big type: { title, artist, mood, titleKey, artistKey }. `title` / `artist` are the track's own
 * words; when they are empty, `titleKey` / `artistKey` name the i18n text to show instead.
 */
export function driveNowPlaying(state, { live = true, moodLabel } = {}) {
  const s = state && typeof state === 'object' ? state : {};
  const track = s.track && typeof s.track === 'object' ? s.track : null;
  const mood = typeof moodLabel === 'function' ? moodLabel(s.mood) || '' : '';
  if (!live) return { title: '', artist: '', mood, titleKey: 'drive.offline', artistKey: 'drive.offlineHint' };
  if (!s.running) return { title: '', artist: '', mood, titleKey: 'drive.nothing', artistKey: 'drive.pressStart' };
  if (!track) return { title: '', artist: '', mood, titleKey: 'drive.gettingReady', artistKey: null };
  const title = typeof track.title === 'string' ? track.title.trim() : '';
  const artist = typeof track.artist === 'string' ? track.artist.trim() : '';
  return { title, artist, mood, titleKey: title ? null : 'drive.unknownTitle', artistKey: null };
}

/** Lay the controls side by side when the screen is wider than tall (a phone mounted sideways). */
export function driveLandscape(width, height) {
  return Number.isFinite(width) && Number.isFinite(height) && width > height;
}

/** Android back on the Drive screen: close the mood grid first, then leave Drive. -> 'closeGrid' | 'exit'. */
export function driveBack(picking) {
  return picking ? 'closeGrid' : 'exit';
}

/** Which controls can be pressed now: { primary, mood, next, tiles }. Offline every one is off; Next needs a set. */
export function driveEnabled(state, live = true) {
  const on = !!live;
  return {
    primary: drivePrimary(state, on).enabled,
    mood: on,
    next: on && !!driveNextCommand(state),
    tiles: on,
  };
}

/** Largest font scale the already huge Drive texts follow (bigger system text would push the controls off screen). */
export const DRIVE_MAX_FONT_SCALE = 1.3;

/** Keep-awake tag of the Drive screen (only Drive holds it, only while it is open). */
export const DRIVE_KEEP_AWAKE_TAG = 'sonara-drive';

/**
 * Keep the screen on while Drive is open, through Expo's own keep-awake native module (it ships with `expo`; no
 * extra dependency). `native` is that module or null (Expo Go without it, tests): then both calls do nothing.
 * -> { on(), off() }; neither throws, a rejected promise is swallowed.
 */
export function createKeepAwake(native, tag = DRIVE_KEEP_AWAKE_TAG) {
  const run = (name) => {
    if (!native || typeof native[name] !== 'function') return;
    try {
      const r = native[name](tag);
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch {
      /* no window yet or already released: nothing to keep on */
    }
  };
  return { on: () => run('activate'), off: () => run('deactivate') };
}
