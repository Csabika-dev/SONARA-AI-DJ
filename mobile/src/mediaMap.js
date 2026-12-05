// Pure mapping layer between SONARA's DJ state and the phone's media session (modules/sonara-media).
// No React Native imports here: node --test runs this file directly (test/media-map.test.js).

/** VolumeProvider maximum: one hardware key press moves the volume by 1/20 = 5 %. */
export const MEDIA_VOLUME_STEPS = 20;
/** After a key press, ignore the server's volume echoes for this long so the system slider does not jump back. */
export const VOLUME_HOLD_MS = 800;
export const DEFAULT_MEDIA_SETTINGS = Object.freeze({ volumeKeys: true, lockScreen: true, notifAsked: false });

const finite = (v) => typeof v === 'number' && Number.isFinite(v);

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

function validMax(max) {
  const m = Math.round(Number(max));
  return Number.isFinite(m) && m > 0 ? m : MEDIA_VOLUME_STEPS;
}

/** Volume steps (0..max) -> server volume 0..1, rounded to 2 decimals. */
export function stepsToValue(steps, max = MEDIA_VOLUME_STEPS) {
  const m = validMax(max);
  const s = Number(steps);
  if (!Number.isFinite(s)) return 0;
  const clamped = Math.min(m, Math.max(0, s));
  return Math.round((clamped / m) * 100) / 100;
}

/** Server volume 0..1 -> whole volume steps 0..max. */
export function valueToSteps(value, max = MEDIA_VOLUME_STEPS) {
  const m = validMax(max);
  return Math.round(clamp01(value) * m);
}

const str = (v) => (v == null ? '' : String(v));
const ms = (seconds) => (finite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : 0);

/**
 * DJ state + connection snapshot -> the plain object passed to SonaraMedia.update(info).
 * `resolveArtwork(url, host, token)` and `moodLabel(mood)` are injected so this stays pure and testable.
 * `hostConnected` is the snapshot flag (null = unknown yet, treated as not connected).
 */
export function metadataFromState(state, { host = null, token = null, resolveArtwork = null, moodLabel = null, hostConnected = false } = {}) {
  const s = state && typeof state === 'object' ? state : {};
  const track = s.track && typeof s.track === 'object' ? s.track : null;
  const running = !!s.running;
  const paused = !!s.paused;
  let artworkUrl = '';
  if (track && track.artwork && typeof resolveArtwork === 'function') {
    try {
      const url = resolveArtwork(track.artwork, host, token);
      artworkUrl = typeof url === 'string' && /^https?:\/\//i.test(url) ? url : '';
    } catch {
      artworkUrl = '';
    }
  }
  let album = '';
  if (s.mood) {
    let label = null;
    if (typeof moodLabel === 'function') {
      try {
        label = moodLabel(s.mood);
      } catch {
        label = null;
      }
    }
    album = str(label ?? s.mood.label ?? '');
  }
  return {
    title: track ? str(track.title) : '',
    artist: track ? str(track.artist) : '',
    album,
    artworkUrl,
    durationMs: track ? ms(track.duration) : 0,
    positionMs: track ? ms(track.position) : 0,
    playing: running && !paused,
    running,
    canSkip: running,
    volume: clamp01(s.volume),
    connected: hostConnected === true,
  };
}

/**
 * A transport action from the media session / notification / rear screen -> a SONARA command, or null when
 * the action makes no sense in the current state ('play' cannot start a session: that needs a mood).
 */
export function transportToCommand(action, state) {
  const s = state && typeof state === 'object' ? state : {};
  const running = !!s.running;
  const paused = !!s.paused;
  switch (action) {
    case 'play':
      return running && paused ? { cmd: 'resume', args: undefined } : null;
    case 'pause':
      return running && !paused ? { cmd: 'pause', args: undefined } : null;
    case 'next':
      return running ? { cmd: 'skip', args: undefined } : null;
    case 'stop':
      return running ? { cmd: 'stop', args: undefined } : null;
    default:
      return null;
  }
}

/** True when the server's volume may overwrite the session volume again (the key-press hold has passed). */
export function shouldApplyServerVolume(lastLocalAt, now, hold = VOLUME_HOLD_MS) {
  if (!finite(lastLocalAt)) return true;
  if (!finite(now)) return true;
  return now - lastLocalAt >= hold;
}

/**
 * True only while the phone is connected to the relay AND the computer is online. While this is false the session
 * must not report "playing" (Android would keep routing the hardware volume keys to it) and key presses are not sent.
 */
export function isLiveLink(snapshot) {
  return !!snapshot && snapshot.status === 'connected' && snapshot.hostConnected === true;
}

/** Run the media session only while paired, connected and at least one phone-control setting is on. */
export function shouldRunSession({ settings, paired, connected } = {}) {
  const s = normalizeMediaSettings(settings);
  return !!(paired && connected && (s.lockScreen || s.volumeKeys));
}

/** Stored settings (object or JSON text) -> a complete settings object; anything unreadable gives the defaults. */
export function normalizeMediaSettings(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      obj = null;
    }
  }
  const out = { ...DEFAULT_MEDIA_SETTINGS };
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const key of Object.keys(DEFAULT_MEDIA_SETTINGS)) {
    if (typeof obj[key] === 'boolean') out[key] = obj[key];
  }
  return out;
}
