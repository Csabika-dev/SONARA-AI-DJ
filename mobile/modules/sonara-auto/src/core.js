// Pure JS core of the local "SonaraAuto" module (Android Auto browsing and controls). No React Native or Expo
// import, so node:test can load it. index.js wires it to the native module; without one (Expo Go, iOS, web,
// tests, an older APK) the same API works as a plain in-memory fallback and never throws.

export const COMMAND_TYPES = Object.freeze(['play', 'pause', 'next', 'previous', 'mood']);
export const MAX_MOODS = 50;
export const MAX_TEXT = 200;
export const MAX_ID = 100;
export const MAX_URL = 2048;
// Upper bound for durations and positions (one week): keeps junk numbers out of the native session.
export const MAX_MS = 7 * 24 * 60 * 60 * 1000;

/** Car texts JS may set (the car's "Change mood" button included). Missing ones use the module's en/hu strings. */
export const LABEL_KEYS = Object.freeze(['moods', 'nowPlaying', 'nothingPlaying', 'openApp', 'changeMood']);

const NOOP_SUBSCRIPTION = Object.freeze({ remove() {} });

const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** Trimmed single-line text, cut to `max` characters. Anything that is not a string or number gives ''. */
export function cleanText(value, max = MAX_TEXT) {
  if (typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) return '';
  const s = String(value).replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max).trimEnd() : s;
}

/** An http(s) URL or ''. Other schemes (file:, content:, data:, javascript:) are never passed to the car. */
export function cleanUrl(value) {
  if (typeof value !== 'string') return '';
  const s = value.trim();
  if (!s || s.length > MAX_URL || !/^https?:\/\/[^\s]+$/i.test(s)) return '';
  return s;
}

/** Milliseconds from `ms` (already ms) or `seconds`; 0 when neither is a usable number. */
export function toMs(ms, seconds) {
  let v = null;
  if (typeof ms === 'number' && Number.isFinite(ms)) v = ms;
  else if (typeof seconds === 'number' && Number.isFinite(seconds)) v = seconds * 1000;
  if (v === null || v <= 0) return 0;
  return Math.min(Math.round(v), MAX_MS);
}

/** [{ id, name|label, subtitle|hint, artworkUrl }] -> [{ id, name, subtitle, artworkUrl }], deduplicated. */
export function normalizeMoods(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    if (out.length >= MAX_MOODS) break;
    if (!isObj(raw)) continue;
    const id = cleanText(raw.id, MAX_ID);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = cleanText(raw.name ?? raw.label) || id;
    out.push({
      id,
      name,
      subtitle: cleanText(raw.subtitle ?? raw.hint),
      artworkUrl: cleanUrl(raw.artworkUrl),
    });
  }
  return out;
}

/**
 * Now-playing metadata -> { id, title, artist, album, artworkUrl, durationMs } or null (nothing playing).
 * duration may be given in seconds (`duration`) or milliseconds (`durationMs`).
 */
export function normalizeNowPlaying(meta) {
  if (!isObj(meta)) return null;
  const title = cleanText(meta.title);
  const artist = cleanText(meta.artist);
  if (!title && !artist) return null;
  const id = cleanText(meta.id, MAX_ID) || `${title}—${artist}`.slice(0, MAX_ID);
  return {
    id,
    title,
    artist,
    album: cleanText(meta.album),
    artworkUrl: cleanUrl(meta.artworkUrl ?? meta.artwork),
    durationMs: toMs(meta.durationMs, meta.duration),
  };
}

/** { playing, position (s) | positionMs } -> { playing, positionMs }. */
export function normalizePlaybackState(state) {
  const s = isObj(state) ? state : {};
  return { playing: s.playing === true, positionMs: toMs(s.positionMs, s.position) };
}

/** True when `meta` carries playback fields that setNowPlaying should forward as well. */
function hasPlaybackFields(meta) {
  return isObj(meta) && ('playing' in meta || 'position' in meta || 'positionMs' in meta);
}

/** A command from the car -> { type, moodId? } or null when it is malformed. */
export function normalizeCommand(event) {
  if (!isObj(event)) return null;
  const type = typeof event.type === 'string' ? event.type : '';
  if (!COMMAND_TYPES.includes(type)) return null;
  if (type !== 'mood') return { type };
  const moodId = cleanText(event.moodId, MAX_ID);
  return moodId ? { type, moodId } : null;
}

/** Normalised Android Auto labels (English/Hungarian come from the app's own i18n). Empty values are dropped. */
export function normalizeLabels(labels) {
  const l = isObj(labels) ? labels : {};
  const out = {};
  for (const k of LABEL_KEYS) {
    const v = cleanText(l[k], 80);
    if (v) out[k] = v;
  }
  return out;
}

/**
 * The mood the car's Change mood button starts (mirrors SonaraAutoBus.nextMood in Kotlin): the one after the
 * current mood (`currentId`, reported by JS), else after the last mood chosen in the car (`lastId`), else the
 * first. Never the mood that is already on. `ids` is the car's mood list in order. -> id or null.
 */
export function nextMoodId(ids, currentId, lastId) {
  const list = Array.isArray(ids) ? ids.filter((id) => typeof id === 'string' && id) : [];
  if (!list.length) return null;
  const current = currentId || lastId || null;
  const i = list.indexOf(current);
  const next = list[(i + 1) % list.length];
  return next === current ? null : next;
}

/**
 * Build the API around a native module object (or null for the pure JS fallback).
 * Native functions used: setMoods(list), setNowPlaying(meta|null), setPlaybackState(state), setLabels(labels),
 * setCurrentMood(id|null), addListener('onCommand', fn).
 */
export function createSonaraAuto(native) {
  const Native = native && typeof native === 'object' ? native : null;
  const has = (name) => !!(Native && typeof Native[name] === 'function');
  const call = (name, arg) => {
    if (!has(name)) return;
    try {
      Native[name](arg);
    } catch {
      /* the native side is gone or reloading: the next push catches up */
    }
  };

  const state = { moods: [], nowPlaying: null, playback: { playing: false, positionMs: 0 }, labels: {}, currentMoodId: null };
  const local = new Set();
  let lastMoodsKey = '';

  function setMoods(list) {
    const moods = normalizeMoods(list);
    state.moods = moods;
    const key = JSON.stringify(moods);
    if (key === lastMoodsKey) return moods;
    lastMoodsKey = key;
    call('setMoods', moods);
    return moods;
  }

  function setPlaybackState(s) {
    const playback = normalizePlaybackState(s);
    if (state.nowPlaying && state.nowPlaying.durationMs > 0) {
      playback.positionMs = Math.min(playback.positionMs, state.nowPlaying.durationMs);
    }
    state.playback = playback;
    call('setPlaybackState', playback);
    return playback;
  }

  function setNowPlaying(meta) {
    const track = normalizeNowPlaying(meta);
    state.nowPlaying = track;
    call('setNowPlaying', track);
    if (hasPlaybackFields(meta)) setPlaybackState(meta);
    else if (!track) setPlaybackState({ playing: false, positionMs: 0 });
    return track;
  }

  function setLabels(labels) {
    const l = normalizeLabels(labels);
    state.labels = l;
    call('setLabels', l);
    return l;
  }

  /** The mood SONARA is on (chosen anywhere), or null: the car's Change mood button moves on from it. */
  function setCurrentMood(id) {
    const moodId = cleanText(id, MAX_ID) || null;
    state.currentMoodId = moodId;
    call('setCurrentMood', moodId);
    return moodId;
  }

  /** Deliver a command to the JS listeners (fallback path, tests, or an in-app control reusing the handler). */
  function dispatchCommand(event) {
    const cmd = normalizeCommand(event);
    if (!cmd) return false;
    for (const fn of [...local]) {
      try {
        fn(cmd);
      } catch {
        /* one listener failing does not stop the others */
      }
    }
    return true;
  }

  /** Only the 'command' event exists: fn({ type: 'play'|'pause'|'next'|'previous'|'mood', moodId? }). */
  function addListener(event, fn) {
    if (event !== 'command' || typeof fn !== 'function') return NOOP_SUBSCRIPTION;
    const wrapped = (cmd) => fn(cmd);
    local.add(wrapped);
    let nativeSub = null;
    if (Native && typeof Native.addListener === 'function') {
      try {
        const sub = Native.addListener('onCommand', (e) => {
          const cmd = normalizeCommand(e);
          if (cmd) {
            try {
              fn(cmd);
            } catch {
              /* listener error stays in the listener */
            }
          }
        });
        nativeSub = sub && typeof sub.remove === 'function' ? sub : null;
      } catch {
        nativeSub = null;
      }
    }
    let removed = false;
    return {
      remove() {
        if (removed) return;
        removed = true;
        local.delete(wrapped);
        if (nativeSub) {
          try {
            nativeSub.remove();
          } catch {
            /* already removed */
          }
        }
      },
    };
  }

  /** A copy of what was last pushed (normalised). */
  function getState() {
    return {
      moods: state.moods.map((m) => ({ ...m })),
      nowPlaying: state.nowPlaying ? { ...state.nowPlaying } : null,
      playback: { ...state.playback },
      labels: { ...state.labels },
      currentMoodId: state.currentMoodId,
    };
  }

  return Object.freeze({
    isAvailable: () => !!Native,
    setMoods,
    setNowPlaying,
    setPlaybackState,
    setLabels,
    setCurrentMood,
    addListener,
    dispatchCommand,
    getState,
  });
}
