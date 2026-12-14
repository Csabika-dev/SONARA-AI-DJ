// Taste learning: what the listener likes, remembered across sessions (data/taste.json through the server).
// Pure: no DOM, no fetch. Explicit signals (Like / Dislike / Ban) and implicit ones (skipped within 30 s = mild
// negative, played through = mild positive) are kept per track; artist and genre scores are derived from the track
// entries, so undoing a rating is exact. The selector reads a bounded score (see selector.js `TASTE_WEIGHT`).

export const TASTE_VERSION = 1;
export const MAX_TASTE_TRACKS = 5000;
/** A skip within this many listened seconds is a mild negative signal (later skips are neutral). */
export const SKIP_EARLY_S = 30;
export const MAX_TASTE_BYTES = 2 * 1024 * 1024;
/**
 * toJSON() keeps the saved document (UTF-8 bytes of its JSON) below this, so PUT /api/taste (limit MAX_TASTE_BYTES)
 * never refuses it: long titles can make 5000 entries bigger than the limit, so entries are pruned by size too.
 */
export const TASTE_BYTES_BUDGET = Math.floor(MAX_TASTE_BYTES * 0.9);

const RATING_WEIGHT = 0.7;   // an explicit like/dislike is worth this much of a track's value
const IMPLICIT_LIMIT = 0.3;  // implicit signals alone never reach a like/dislike
const SKIP_STEP = -0.1;
const PLAY_STEP = 0.05;
const MAX_ID = 128;
const MAX_TEXT = 200;
const MAX_GENRES = 6;
// How a track's taste score mixes its own value with its artist's and genres' scores.
const MIX = { track: 0.6, artist: 0.25, genre: 0.15 };

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const round3 = (x) => Math.round(x * 1000) / 1000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Same normalisation the selector uses for artists: lower case, no "(feat. …)" / "[…]", words only. */
export function artistKey(name) {
  return String(name || '').toLowerCase().replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^a-z0-9]+/g, ' ').trim().slice(0, MAX_TEXT);
}

export function genreKey(genre) {
  return typeof genre === 'string' ? genre.toLowerCase().trim().replace(/\s+/g, ' ').slice(0, 60) : '';
}

/** A usable track id key (string ≤ 128 chars, no prototype names). */
export function validTrackId(id) {
  if (typeof id === 'number' && Number.isFinite(id)) id = String(id);
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_ID && !FORBIDDEN_KEYS.has(id)
    // eslint-disable-next-line no-control-regex
    && !/[\u0000-\u001f]/.test(id) ? id : null;
}

const text = (v) => (typeof v === 'string' ? v.slice(0, MAX_TEXT) : '');

function cleanGenres(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const g of list) {
    const k = genreKey(g);
    if (k && !FORBIDDEN_KEYS.has(k) && !out.includes(k)) out.push(k);
    if (out.length >= MAX_GENRES) break;
  }
  return out;
}

/** One validated track entry, or null. */
function cleanEntry(e) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return null;
  const rating = e.rating === 1 || e.rating === -1 ? e.rating : 0;
  const entry = {
    rating,
    banned: e.banned === true,
    implicit: finite(e.implicit) ? round3(clamp(e.implicit, -IMPLICIT_LIMIT, IMPLICIT_LIMIT)) : 0,
    plays: finite(e.plays) ? Math.max(0, Math.min(1e6, Math.floor(e.plays))) : 0,
    skips: finite(e.skips) ? Math.max(0, Math.min(1e6, Math.floor(e.skips))) : 0,
    title: text(e.title),
    artist: text(e.artist),
    genres: cleanGenres(e.genres),
    at: finite(e.at) && e.at > 0 ? Math.floor(e.at) : 0,
  };
  return entry;
}

const isEmptyEntry = (e) => e.rating === 0 && !e.banned && e.implicit === 0 && e.plays === 0 && e.skips === 0;

const MOVE_KEY = /^[a-z]{1,16}:[A-Za-z]{1,24}$/;
const MAX_MOVES = 100;

/** `{ entry: 'blend', … }` (a transition plan's `moves`) → ['entry:blend', …]. */
const moveKeys = (moves) => Object.entries(moves && typeof moves === 'object' ? moves : {})
  .map(([slot, name]) => `${slot}:${name}`).filter((k) => MOVE_KEY.test(k));

/** Ratings of DJ moves: 'slot:name' → [good, bad] counts. */
function cleanMoves(raw) {
  const out = new Map();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, v] of Object.entries(raw)) {
    if (out.size >= MAX_MOVES) break;
    if (!MOVE_KEY.test(key) || !Array.isArray(v)) continue;
    const [good, bad] = [0, 1].map((i) => (finite(v[i]) ? clamp(Math.floor(v[i]), 0, 1e6) : 0));
    if (good || bad) out.set(key, [good, bad]);
  }
  return out;
}

/** Track value −1..1: banned −1, else rating × 0.7 + implicit (±0.3). */
export function trackValue(e) {
  if (!e) return 0;
  if (e.banned) return -1;
  return clamp(e.rating * RATING_WEIGHT + e.implicit, -1, 1);
}

export function emptyTaste() {
  return { version: TASTE_VERSION, updatedAt: 0, tracks: {}, artists: {}, genres: {} };
}

/**
 * Validates a taste document (data/taste.json or a PUT body) into a clean one: unknown fields dropped, numbers
 * clamped, at most MAX_TASTE_TRACKS track entries (the most recently updated), artist/genre scores recomputed.
 * Never throws; garbage gives an empty document.
 */
export function sanitizeTaste(raw, { maxTracks = MAX_TASTE_TRACKS } = {}) {
  const model = createTasteModel();
  model.load(raw, { maxTracks });
  return model.toJSON();
}

/** Prunes a Map of entries to `max`: drops unrated, unbanned entries first (oldest first), then the oldest others. */
function prune(map, max) {
  if (map.size <= max) return;
  const byAge = [...map.entries()].sort((a, b) => a[1].at - b[1].at);
  for (const [id, e] of byAge) {
    if (map.size <= max) return;
    if (e.rating === 0 && !e.banned) map.delete(id);
  }
  for (const [id, e] of byAge) {
    if (map.size <= max) return;
    if (!e.banned) map.delete(id);
  }
  for (const [id] of byAge) {
    if (map.size <= max) return;
    map.delete(id);
  }
}

/** UTF-8 byte length of a string (no TextEncoder/Buffer needed). */
export function utf8Length(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) { n += 4; i++; } // surrogate pair
    else n += 3;
  }
  return n;
}

/**
 * createTasteModel(doc?, { clock }) → the in-memory taste model.
 *  - like(track) / dislike(track) / clearRating(track) / ban(track) / unban(track): explicit signals
 *  - skipped(track) / playedThrough(track): implicit signals
 *  - liked(id) → true | false | null; isBanned(id), isDisliked(id)
 *  - score(track) → −1..1 (track value, artist and genre scores mixed; 0 = no opinion)
 *  - rateMix(moves, rating, previous) : good (true) / bad (false) / no (null) rating of a mix made of these DJ moves
 *  - moveWeight(slot, name) → 0.4..2.5: how much more (or less) often the DJ should use that move (1 = no opinion)
 *  - toJSON() → the document saved as data/taste.json; load(doc) replaces, merge(doc) adds entries not known yet
 *  - onChange(fn) → unsubscribe
 * `track` is a Track (ARCHITECTURE §3) or at least { id, artist?, title?, genres? }.
 */
export function createTasteModel(doc = null, { clock = { now: () => Date.now() } } = {}) {
  let tracks = new Map();
  let moves = new Map();
  let updatedAt = 0;
  let aggregates = null; // { artists: Map, genres: Map } (lazy)
  const listeners = new Set();

  /** `kind`: 'explicit' (Like / Dislike / Ban and their undo) or 'implicit' (skips, plays); listeners get it. */
  function changed(kind = 'implicit') {
    aggregates = null;
    updatedAt = clock.now();
    prune(tracks, MAX_TASTE_TRACKS);
    for (const fn of listeners) {
      try { fn(kind); } catch { /* a listener's bug must not break taste learning */ }
    }
  }

  function computeAggregates() {
    const sum = (map, key, v) => {
      const a = map.get(key) || { sum: 0, n: 0 };
      a.sum += v;
      a.n += 1;
      map.set(key, a);
    };
    const artistAcc = new Map();
    const genreAcc = new Map();
    for (const e of tracks.values()) {
      const v = trackValue(e);
      if (v === 0) continue;
      const a = artistKey(e.artist);
      if (a) sum(artistAcc, a, v);
      for (const g of e.genres) sum(genreAcc, g, v);
    }
    // Damped means: one rating moves an artist a little, several move it more; bounded to −1..1.
    const artists = new Map([...artistAcc].map(([k, { sum: s, n }]) => [k, round3(clamp((2 * s) / (n + 2), -1, 1))]));
    // Genres are broad: half the weight of an artist, and damped harder.
    const genres = new Map([...genreAcc].map(([k, { sum: s, n }]) => [k, round3(0.5 * clamp((2 * s) / (n + 3), -1, 1))]));
    return { artists, genres };
  }

  function agg() {
    if (!aggregates) aggregates = computeAggregates();
    return aggregates;
  }

  /** The entry for a track, created (with its metadata refreshed) for a signal. */
  function entryFor(track) {
    const id = validTrackId(track?.id);
    if (!id) throw new Error('A track id is needed');
    const prev = tracks.get(id);
    const e = prev || cleanEntry({});
    if (track.title) e.title = text(track.title);
    if (track.artist) e.artist = text(track.artist);
    const g = cleanGenres(track.genres);
    if (g.length) e.genres = g;
    e.at = clock.now();
    tracks.delete(id); // re-insert: Map order follows recency
    tracks.set(id, e);
    return e;
  }

  function dropIfEmpty(track) {
    const id = validTrackId(track?.id);
    const e = id && tracks.get(id);
    if (e && isEmptyEntry(e)) tracks.delete(id);
  }

  const get = (id) => {
    const key = validTrackId(id);
    return key ? tracks.get(key) || null : null;
  };

  const model = {
    get size() { return tracks.size; },
    get updatedAt() { return updatedAt; },

    like(track) { const e = entryFor(track); e.rating = 1; e.banned = false; changed('explicit'); return true; },
    dislike(track) { const e = entryFor(track); e.rating = -1; changed('explicit'); return false; },
    clearRating(track) { const e = entryFor(track); e.rating = 0; dropIfEmpty(track); changed('explicit'); return null; },
    ban(track) { const e = entryFor(track); e.banned = true; if (e.rating === 1) e.rating = 0; changed('explicit'); },
    unban(track) { const e = entryFor(track); e.banned = false; dropIfEmpty(track); changed('explicit'); },
    skipped(track) {
      const e = entryFor(track);
      e.skips += 1;
      e.implicit = round3(clamp(e.implicit + SKIP_STEP, -IMPLICIT_LIMIT, IMPLICIT_LIMIT));
      changed();
    },
    playedThrough(track) {
      const e = entryFor(track);
      e.plays += 1;
      e.implicit = round3(clamp(e.implicit + PLAY_STEP, -IMPLICIT_LIMIT, IMPLICIT_LIMIT));
      changed();
    },

    /**
     * A mix was good (true) or bad (false); null takes `previous`, the rating given to it before, back. The listener
     * rates the whole mix, so every move in it gets the mark: what they really (dis)like shows over several mixes.
     */
    rateMix(made, rating, previous = null) {
      for (const key of moveKeys(made)) {
        const count = moves.get(key) ?? (moves.size < MAX_MOVES ? [0, 0] : null);
        if (!count) continue;
        if (typeof previous === 'boolean') count[previous ? 0 : 1] = Math.max(0, count[previous ? 0 : 1] - 1);
        if (typeof rating === 'boolean') count[rating ? 0 : 1] += 1;
        if (count[0] || count[1]) moves.set(key, count); else moves.delete(key);
      }
      changed('explicit');
      return typeof rating === 'boolean' ? rating : null;
    },
    moveWeight(slot, name) {
      const [good, bad] = moves.get(`${slot}:${name}`) ?? [0, 0];
      return 2.5 ** ((good - bad) / (good + bad + 2));
    },

    /** true = liked, false = disliked, null = no explicit rating. */
    liked(id) {
      const e = get(id);
      return !e || e.rating === 0 ? null : e.rating === 1;
    },
    isBanned(id) { return get(id)?.banned === true; },
    isDisliked(id) { const e = get(id); return !!e && (e.rating === -1 || e.banned); },
    entry(id) { const e = get(id); return e ? { ...e, genres: e.genres.slice() } : null; },
    artistScore(name) { return agg().artists.get(artistKey(name)) ?? 0; },
    genreScore(genres) {
      const known = cleanGenres(genres).map((g) => agg().genres.get(g)).filter((v) => v !== undefined);
      return known.length ? known.reduce((s, v) => s + v, 0) / known.length : 0;
    },

    /** −1..1: how much the listener is expected to like this track (0 = nothing known). */
    score(track) {
      if (!track) return 0;
      const own = trackValue(get(track.id));
      const s = MIX.track * own + MIX.artist * model.artistScore(track.artist) + MIX.genre * model.genreScore(track.genres);
      return round3(clamp(s, -1, 1));
    },

    /** Ids the session must not pick: banned always, disliked unless nothing else is left. */
    bannedIds() { return new Set([...tracks].filter(([, e]) => e.banned).map(([id]) => id)); },
    dislikedIds() { return new Set([...tracks].filter(([, e]) => e.rating === -1 || e.banned).map(([id]) => id)); },

    /**
     * The document saved as data/taste.json. Its JSON stays below `maxBytes` (UTF-8): when it would not, the oldest
     * entries are pruned (implicit-only first, bans last, same order as the count limit) until it fits.
     */
    toJSON({ maxBytes = TASTE_BYTES_BUDGET } = {}) {
      const build = () => {
        const { artists, genres } = agg();
        return {
          version: TASTE_VERSION,
          updatedAt,
          tracks: Object.fromEntries([...tracks].map(([id, e]) => [id, { ...e, genres: e.genres.slice() }])),
          artists: Object.fromEntries(artists),
          genres: Object.fromEntries(genres),
          ...(moves.size ? { moves: Object.fromEntries([...moves].map(([k, v]) => [k, [...v]])) } : {}),
        };
      };
      let doc = build();
      for (let round = 0; round < 50; round++) {
        const bytes = utf8Length(JSON.stringify(doc));
        if (bytes <= maxBytes || tracks.size === 0) break;
        // Drop about as many entries as the excess needs (average entry size), plus a little slack.
        const perEntry = bytes / tracks.size;
        const drop = Math.max(1, Math.ceil(((bytes - maxBytes) / perEntry) * 1.05));
        prune(tracks, Math.max(0, tracks.size - drop));
        aggregates = null;
        doc = build();
      }
      return doc;
    },

    /** Replaces everything with a (validated) document. */
    load(raw, { maxTracks = MAX_TASTE_TRACKS } = {}) {
      tracks = new Map();
      const src = raw && typeof raw === 'object' && raw.tracks && typeof raw.tracks === 'object' && !Array.isArray(raw.tracks) ? raw.tracks : {};
      const entries = [];
      for (const [k, v] of Object.entries(src)) {
        const id = validTrackId(k);
        const e = id && cleanEntry(v);
        if (e && !isEmptyEntry(e)) entries.push([id, e]);
      }
      entries.sort((a, b) => a[1].at - b[1].at);
      for (const [id, e] of entries) tracks.set(id, e);
      prune(tracks, Math.max(0, Math.min(MAX_TASTE_TRACKS, maxTracks)));
      moves = cleanMoves(raw?.moves);
      updatedAt = finite(raw?.updatedAt) && raw.updatedAt > 0 ? Math.floor(raw.updatedAt) : 0;
      aggregates = null;
    },

    /** Adds entries from `raw` for tracks this model has no entry for (signals given before loading win). */
    merge(raw) {
      const other = createTasteModel();
      other.load(raw);
      const mine = tracks;
      tracks = new Map();
      const theirs = other.toJSON().tracks;
      for (const [id, e] of Object.entries(theirs)) if (!mine.has(id)) tracks.set(id, cleanEntry(e));
      for (const [id, e] of mine) tracks.set(id, e);
      for (const [key, [good, bad]] of cleanMoves(raw?.moves)) {
        const count = moves.get(key) ?? [0, 0];
        moves.set(key, [count[0] + good, count[1] + bad]);
      }
      prune(tracks, MAX_TASTE_TRACKS);
      updatedAt = Math.max(updatedAt, other.updatedAt);
      aggregates = null;
    },

    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  if (doc) model.load(doc);
  return model;
}

/**
 * createTasteStore({ load, save, clock, timers, debounceMs, log }) → a taste model that loads itself once
 * (`load()` → Promise<doc|null>, e.g. GET /api/taste) and saves debounced after every change (`save(doc, opts)` →
 * Promise, e.g. PUT /api/taste): `debounceMs` after implicit signals, `explicitDebounceMs` after Like / Dislike / Ban.
 * Signals given before the load finished are kept (merged over the loaded file). While the file could not be read,
 * nothing is saved (an empty model must not overwrite a good file); the load is retried before the next save.
 * Extra members: `ready` (Promise), `loaded` (bool), `flush()` → Promise, `flushNow()` → Promise (page hide/close:
 * starts the save synchronously with `opts.keepalive = true`), `dispose()`.
 */
export function createTasteStore({
  load, save, clock = { now: () => Date.now() },
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) },
  debounceMs = 1500, explicitDebounceMs = 150, log = null,
} = {}) {
  const model = createTasteModel(null, { clock });
  let loaded = false;
  let timer = null;
  let saving = null;
  let dirty = false;
  let disposed = false;
  const warn = (m) => { try { log?.('warn', m); } catch { /* ignore */ } };

  async function tryLoad() {
    if (loaded || typeof load !== 'function') { loaded = loaded || typeof load !== 'function'; return loaded; }
    try {
      const doc = await load();
      model.merge(doc || null);
      loaded = true;
    } catch (e) {
      warn(`Could not load your taste profile: ${e?.message || e}`);
    }
    return loaded;
  }

  function clearTimer() {
    if (timer !== null) { timers.clearTimeout(timer); timer = null; timerMs = 0; }
  }

  async function flush() {
    clearTimer();
    if (saving) { await saving.catch(() => {}); }
    if (!dirty || typeof save !== 'function') return;
    saving = (async () => {
      if (!(await tryLoad())) return; // keep `dirty`: the next change or flush tries again
      dirty = false;
      try {
        await save(model.toJSON(), {});
      } catch (e) {
        dirty = true;
        warn(`Could not save your taste profile: ${e?.message || e}`);
      }
    })();
    try { await saving; } finally { saving = null; }
  }

  /**
   * The page is being hidden or closed: start the save synchronously (no awaits first), asking for a request that
   * outlives the page (`save(doc, { keepalive: true })`). Falls back to flush() while the file is not loaded yet.
   */
  function flushNow() {
    clearTimer();
    if (!dirty || typeof save !== 'function') return Promise.resolve();
    if (!loaded) return flush();
    dirty = false;
    let p;
    try { p = Promise.resolve(save(model.toJSON(), { keepalive: true })); } catch (e) { p = Promise.reject(e); }
    return p.catch((e) => {
      dirty = true;
      warn(`Could not save your taste profile: ${e?.message || e}`);
    });
  }

  let timerMs = 0;
  const unsub = model.onChange((kind) => {
    dirty = true;
    if (disposed) return;
    // Explicit signals (Like / Dislike / Ban) are saved almost at once, so closing the tab right after one keeps it.
    const ms = kind === 'explicit' ? Math.min(explicitDebounceMs, debounceMs) : debounceMs;
    if (timer !== null && timerMs <= ms) return;
    clearTimer();
    timerMs = ms;
    timer = timers.setTimeout(() => { timer = null; timerMs = 0; flush(); }, ms);
  });

  const ready = tryLoad();
  Object.defineProperty(model, 'loaded', { get: () => loaded, enumerable: true });
  return Object.assign(model, {
    ready,
    flush,
    flushNow,
    dispose() { disposed = true; unsub(); clearTimer(); },
  });
}
