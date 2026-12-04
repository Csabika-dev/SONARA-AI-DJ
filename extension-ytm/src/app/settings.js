// Pure settings model for SONARA for YouTube Music: defaults, clamping, load/save over the storage client.
// Stored under 'sonara.ytm.settings' as a JSON string (the storage client is localStorage-like).

import { defaultSound, clampSettings as clampSound } from '../../../src/audio/profiles.js';
import { getMood } from '../../../src/engine/moods.js';

export const SETTINGS_KEY = 'sonara.ytm.settings';
export const SETTINGS_VERSION = 1;
export const SOURCE_KINDS = ['mood', 'playlist', 'liked', 'link', 'artists'];
export const SOURCE_MODES = ['stick', 'similar'];
export const TABS = ['mix', 'music', 'sound'];
export const MAX_ARTISTS = 20;
export const MAX_TEXT = 300;

const clamp01 = (x, fallback) => (typeof x === 'number' && Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : fallback);
const str = (v, max = MAX_TEXT) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function defaultSource() {
  return { kind: 'mood', mode: 'similar', playlistId: null, playlistTitle: null, link: null, artists: [] };
}

export function defaultSettings() {
  return {
    v: SETTINGS_VERSION,
    source: defaultSource(),
    sound: defaultSound(),
    intensity: 0.5,
    mood: 'club',
    text: '',
    ui: { tab: 'mix' },
  };
}

/** Artist names: trimmed, de-duplicated case-insensitively, at most MAX_ARTISTS, each ≤ 80 chars. */
export function cleanArtists(list) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(list) ? list : []) {
    const name = str(raw, 80).replace(/\s+/g, ' ');
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    out.push(name);
    if (out.length >= MAX_ARTISTS) break;
  }
  return out;
}

/** A valid playlist id: YouTube ids are [A-Za-z0-9_-], 2..80 chars ('LM' is Liked music). */
export function isPlaylistId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{2,80}$/.test(id);
}

export function clampSource(src = {}) {
  const base = defaultSource();
  const s = src && typeof src === 'object' ? src : {};
  const kind = SOURCE_KINDS.includes(s.kind) ? s.kind : base.kind;
  const mode = SOURCE_MODES.includes(s.mode) ? s.mode : base.mode;
  const playlistId = isPlaylistId(s.playlistId) ? s.playlistId : null;
  const out = {
    kind,
    mode,
    playlistId,
    playlistTitle: playlistId ? str(s.playlistTitle, 200) || null : null,
    link: str(s.link, 500) || null,
    artists: cleanArtists(s.artists),
  };
  // A source that lacks what it needs falls back to mood search (the always-working default).
  if (kind === 'playlist' && !playlistId) out.kind = 'mood';
  if (kind === 'link' && !(out.link && playlistId)) out.kind = 'mood';
  if (kind === 'artists' && !out.artists.length) out.kind = 'mood';
  return out;
}

export function clampSettings(settings = {}) {
  const d = defaultSettings();
  const s = settings && typeof settings === 'object' ? settings : {};
  const mood = typeof s.mood === 'string' && getMood(s.mood) ? s.mood : d.mood;
  let sound;
  try {
    sound = clampSound(s.sound && typeof s.sound === 'object' ? { ...d.sound, ...s.sound } : d.sound);
  } catch {
    sound = d.sound;
  }
  return {
    v: SETTINGS_VERSION,
    source: clampSource(s.source),
    sound,
    intensity: clamp01(s.intensity, d.intensity),
    mood,
    text: str(s.text),
    ui: { tab: TABS.includes(s.ui?.tab) ? s.ui.tab : d.ui.tab },
  };
}

/**
 * Turn pasted text into a 'link' source using parseSourceUrl (B2's urls.js, injected).
 * Returns { source } or { error } with a plain-language message.
 */
export function sourceFromLink(text, parseSourceUrl, current = defaultSource()) {
  const link = str(text, 500);
  if (!link) return { error: 'Paste a playlist link first.' };
  let parsed = null;
  try { parsed = typeof parseSourceUrl === 'function' ? parseSourceUrl(link) : null; } catch { parsed = null; }
  if (!parsed) return { error: "That doesn't look like a YouTube Music playlist link." };
  if (parsed.kind === 'liked') return { source: clampSource({ ...current, kind: 'liked', link }) };
  if (parsed.kind === 'video') {
    return { error: 'That link is a single song. Paste a playlist or album link (it contains "list=").' };
  }
  if (parsed.kind === 'playlist' && isPlaylistId(parsed.id)) {
    return { source: clampSource({ ...current, kind: 'link', link, playlistId: parsed.id, playlistTitle: null }) };
  }
  return { error: "That doesn't look like a YouTube Music playlist link." };
}

export function loadSettings(storage) {
  let raw = null;
  try { raw = storage?.get?.(SETTINGS_KEY) ?? null; } catch { raw = null; }
  let parsed = null;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
  } else if (raw && typeof raw === 'object') {
    parsed = raw;
  }
  return clampSettings(parsed || {});
}

export function saveSettings(storage, settings) {
  const clean = clampSettings(settings);
  try { storage?.set?.(SETTINGS_KEY, JSON.stringify(clean)); } catch { /* storage unavailable: keep in memory */ }
  return clean;
}

/** Same object shape, compared by JSON (settings are plain JSON). */
export function sameSettings(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
