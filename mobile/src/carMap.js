// Pure mapping between SONARA's DJ state and Android Auto (the car's "Moods" list, its now-playing card and its
// play / pause / next / previous / mood buttons). No React Native imports: node --test runs this file directly
// (mobile/test/car-map.test.js). ./car.js wires it to the remote context and the native module.
//
// The same mapping serves both modes: "On this phone" (the car drives the phone's own engine through the local hub)
// and "Remote for my computer" (the car is one more controller of the computer's SONARA).

import { metadataFromState } from './mediaMap.js';

/** Moods the car can start. 'custom' needs typed words, which a driver can not give: it stays in the app. */
export function carMoods(moods) {
  if (!Array.isArray(moods)) return [];
  const out = [];
  for (const m of moods) {
    if (!m || typeof m.id !== 'string' || !m.id || m.id === 'custom') continue;
    out.push({ id: m.id, name: String(m.label || m.id), subtitle: String(m.hint || '') });
  }
  return out;
}

/**
 * Artwork the car may see. Every app on the phone can read the car session's metadata, so a URL that carries a
 * token, or one of SONARA's own /api/ URLs (they need the pairing token), is never passed on.
 */
export function carArtworkUrl(url) {
  if (typeof url !== 'string' || !url) return '';
  if (/[?&#]token=/i.test(url)) return '';
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]+\/api(?:[/?#]|$)/i.test(url) || /^\/api(?:[/?#]|$)/i.test(url)) return '';
  return url;
}

/**
 * DJ state -> the car's now-playing metadata, or null while nothing plays.
 * `opts` is passed to metadataFromState (host, resolveArtwork, moodLabel, hostConnected). A `token` is ignored:
 * the car's metadata must never carry the pairing token.
 */
export function carNowPlaying(state, opts = {}) {
  const s = state && typeof state === 'object' ? state : {};
  if (!s.running || !s.track || typeof s.track !== 'object') return null;
  const { token: _token, ...safeOpts } = opts || {}; // eslint-disable-line no-unused-vars
  const info = metadataFromState(s, safeOpts);
  if (!info.title && !info.artist) return null;
  const id = s.track.id != null ? String(s.track.id) : '';
  return {
    ...(id ? { id } : {}),
    title: info.title,
    artist: info.artist,
    album: info.album,
    artworkUrl: carArtworkUrl(info.artworkUrl),
    durationMs: info.durationMs,
  };
}

/** DJ state (+ is the link live) -> { playing, positionMs }. Offline always reports paused. */
export function carPlayback(state, live = true) {
  const s = state && typeof state === 'object' ? state : {};
  const track = s.track && typeof s.track === 'object' ? s.track : null;
  const pos = track && Number.isFinite(track.position) && track.position > 0 ? Math.round(track.position * 1000) : 0;
  return { playing: !!(live && s.running && !s.paused), positionMs: pos };
}

/** The car extrapolates the position itself; resend only when something it can not guess changed. */
export const PLAYBACK_RESYNC_MS = 5000;
/** A position jump bigger than this (seek, new track, the set paused) is sent at once. */
export const POSITION_DRIFT_MS = 1500;

/**
 * Should the new playback state be pushed? prev = { playing, positionMs, at } (what was last sent, `at` in ms)
 * or null; next = { playing, positionMs }; now = ms.
 */
export function shouldPushPlayback(prev, next, now) {
  if (!prev) return true;
  if (!!prev.playing !== !!next.playing) return true;
  const elapsed = Math.max(0, now - prev.at);
  const expected = prev.playing ? prev.positionMs + elapsed : prev.positionMs;
  if (Math.abs(next.positionMs - expected) > POSITION_DRIFT_MS) return true;
  return elapsed >= PLAYBACK_RESYNC_MS;
}

/**
 * A command from the car ({ type, moodId? }) -> the SONARA remote command { cmd, args } (moods as { mood }, the
 * controller's argument name) or null when it makes no
 * sense now. 'previous' is always null: a DJ set only goes forward (the car still shows the button; it does nothing).
 * `moodIds` lists the moods the car may start (carMoods ids).
 */
export function carCommandToRemote(command, state, moodIds = []) {
  const c = command && typeof command === 'object' ? command : {};
  const s = state && typeof state === 'object' ? state : {};
  const running = !!s.running;
  const paused = !!s.paused;
  switch (c.type) {
    case 'play':
      if (!running) return { cmd: 'start', args: {} }; // the last mood the listener chose
      return paused ? { cmd: 'resume', args: undefined } : null;
    case 'pause':
      return running && !paused ? { cmd: 'pause', args: undefined } : null;
    case 'next':
      return running ? { cmd: 'skip', args: undefined } : null;
    case 'mood': {
      const id = typeof c.moodId === 'string' ? c.moodId : '';
      if (!id || id === 'custom' || !moodIds.includes(id)) return null;
      return running ? { cmd: 'setMood', args: { mood: id } } : { cmd: 'start', args: { mood: id } };
    }
    default:
      return null;
  }
}
