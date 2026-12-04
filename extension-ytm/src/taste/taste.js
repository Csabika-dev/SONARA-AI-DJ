// Taste model: per-track and per-artist weights learned from skips, likes, dislikes and completed plays,
// artist → genre counts learned from mood searches, and the user's seeds. Pure core + a small persistent store.
//
// Taste = { v: 1, tracks: { [videoId]: { w, plays, skips, likes, last } }, artists: { [artistKey]: { name, w, liked? } },
//           artistGenres: { [artistKey]: { [genre]: count } }, seeds: { artists: [name], playlists: [id] },
//           likedImportedAt, updatedAt }

export const TASTE_KEY = 'sonara.ytm.taste';
const MAX_W = 3;
const SHORT_SKIP_S = 30;
const MAX_TRACKS = 5000;
const MAX_GENRES_PER_ARTIST = 8;
const MAX_GENRE_COUNT = 50;
const DAY_MS = 24 * 3600 * 1000;

const clampW = (w) => Math.max(-MAX_W, Math.min(MAX_W, Math.round(w * 1000) / 1000));

export function emptyTaste() {
  return { v: 1, tracks: {}, artists: {}, artistGenres: {}, seeds: { artists: [], playlists: [] }, likedImportedAt: 0, updatedAt: 0 };
}

/** Lower-case, trimmed, diacritics stripped, whitespace collapsed. */
export function artistKey(name) {
  return String(name ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** Artist names of a YtmItem / Track (artists array preferred, else the joined `artist` string). */
export function artistNames(item) {
  if (!item) return [];
  if (Array.isArray(item.artists) && item.artists.length) {
    return item.artists.map((a) => (typeof a === 'string' ? a : a?.name)).filter((n) => typeof n === 'string' && n.trim());
  }
  if (typeof item.artist === 'string' && item.artist.trim()) {
    return item.artist.split(/\s*(?:,|&|\bfeat\.?|\bft\.?)\s*/i).map((s) => s.trim()).filter(Boolean);
  }
  return [];
}

const trackIdOf = (item) => item?.videoId || item?.id || null;

/** Defensive copy that also repairs a damaged/foreign stored value. */
export function normalizeTaste(raw) {
  const t = emptyTaste();
  if (!raw || typeof raw !== 'object' || raw.v !== 1) return t;
  for (const [id, e] of Object.entries(raw.tracks || {})) {
    if (!e || typeof e !== 'object') continue;
    t.tracks[id] = {
      w: Number.isFinite(e.w) ? clampW(e.w) : 0,
      plays: Number.isFinite(e.plays) ? e.plays : 0,
      skips: Number.isFinite(e.skips) ? e.skips : 0,
      likes: Number.isFinite(e.likes) ? e.likes : 0,
      last: Number.isFinite(e.last) ? e.last : 0,
    };
  }
  for (const [k, e] of Object.entries(raw.artists || {})) {
    if (!e || typeof e !== 'object') continue;
    t.artists[k] = { name: typeof e.name === 'string' ? e.name : k, w: Number.isFinite(e.w) ? clampW(e.w) : 0 };
    if (Number.isFinite(e.liked) && e.liked) t.artists[k].liked = e.liked;
  }
  for (const [k, g] of Object.entries(raw.artistGenres || {})) {
    if (!g || typeof g !== 'object') continue;
    const clean = {};
    for (const [genre, n] of Object.entries(g)) if (Number.isFinite(n) && n > 0) clean[genre] = n;
    if (Object.keys(clean).length) t.artistGenres[k] = clean;
  }
  const seeds = raw.seeds || {};
  t.seeds.artists = Array.isArray(seeds.artists) ? seeds.artists.filter((s) => typeof s === 'string') : [];
  t.seeds.playlists = Array.isArray(seeds.playlists) ? seeds.playlists.filter((s) => typeof s === 'string') : [];
  t.likedImportedAt = Number.isFinite(raw.likedImportedAt) ? raw.likedImportedAt : 0;
  t.updatedAt = Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;
  return t;
}

function cloneShallow(taste) {
  return {
    ...taste,
    tracks: { ...taste.tracks },
    artists: { ...taste.artists },
    artistGenres: { ...taste.artistGenres },
    seeds: { artists: [...(taste.seeds?.artists || [])], playlists: [...(taste.seeds?.playlists || [])] },
  };
}

const FEEDBACK = {
  // [track delta, artist delta]
  shortSkip: [-1, -0.3],
  skip: [-0.3, 0],
  like: [1, 0.5],
  dislike: [-2, -0.6],
  complete: [0.2, 0.1],
  play: [0, 0],
};

/** Apply one feedback event. Pure: returns a new Taste. */
export function applyFeedback(taste, { type, track, playedSec } = {}, now = Date.now()) {
  const id = trackIdOf(track);
  if (!id) return taste;
  let kind = type;
  if (type === 'skip') kind = Number.isFinite(playedSec) && playedSec >= SHORT_SKIP_S ? 'skip' : 'shortSkip';
  const deltas = FEEDBACK[kind];
  if (!deltas) return taste;
  const [dTrack, dArtist] = deltas;

  const t = cloneShallow(taste);
  const prev = t.tracks[id] || { w: 0, plays: 0, skips: 0, likes: 0, last: 0 };
  const e = { ...prev, last: now };
  e.w = clampW(e.w + dTrack);
  if (kind === 'dislike') e.w = Math.min(e.w, -2); // a dislike always excludes the track
  if (kind === 'skip' || kind === 'shortSkip') e.skips += 1;
  if (kind === 'like') e.likes += 1;
  if (kind === 'dislike') e.likes = 0;
  if (kind === 'play') e.plays += 1; // 'play' counts starts; 'complete' only guarantees the track counts as played
  if (kind === 'complete') e.plays = Math.max(e.plays, 1);
  t.tracks[id] = e;

  if (dArtist) {
    for (const name of artistNames(track)) {
      const k = artistKey(name);
      if (!k) continue;
      const a = t.artists[k] || { name, w: 0 };
      t.artists[k] = { ...a, name: a.name || name, w: clampW(a.w + dArtist) };
    }
  }
  t.updatedAt = now;
  return pruneTracks(t);
}

function pruneTracks(t) {
  const ids = Object.keys(t.tracks);
  if (ids.length <= MAX_TRACKS) return t;
  // Forget the least informative entries first: small weight, then oldest.
  ids.sort((a, b) => Math.abs(t.tracks[a].w) - Math.abs(t.tracks[b].w) || t.tracks[a].last - t.tracks[b].last);
  for (const id of ids.slice(0, ids.length - MAX_TRACKS)) delete t.tracks[id];
  return t;
}

/** Fade old opinions a little (once per session start). Drops entries that carry no information any more. */
export function decay(taste, factor = 0.98) {
  const f = Number.isFinite(factor) ? Math.max(0, Math.min(1, factor)) : 0.98;
  const t = cloneShallow(taste);
  for (const [id, e] of Object.entries(t.tracks)) {
    const w = Math.round(e.w * f * 1000) / 1000;
    if (Math.abs(w) < 0.01 && !e.plays && !e.skips && !e.likes) delete t.tracks[id];
    else t.tracks[id] = { ...e, w: Math.abs(w) < 0.001 ? 0 : w };
  }
  for (const [k, a] of Object.entries(t.artists)) {
    // The Liked-songs boost is re-applied daily by importLiked, so only the learned part decays.
    const liked = a.liked || 0;
    const learned = (a.w - liked) * f;
    const w = clampW(learned + liked);
    if (Math.abs(w) < 0.01 && !liked) delete t.artists[k];
    else t.artists[k] = { ...a, w };
  }
  return t;
}

/** Count genres per artist from a mood-search hit. Pure. */
export function learnGenres(taste, track, genres) {
  const list = (Array.isArray(genres) ? genres : [genres]).map((g) => String(g || '').trim().toLowerCase()).filter(Boolean);
  const names = artistNames(track);
  if (!list.length || !names.length) return taste;
  const t = cloneShallow(taste);
  for (const name of names) {
    const k = artistKey(name);
    if (!k) continue;
    const counts = { ...(t.artistGenres[k] || {}) };
    for (const g of list) counts[g] = Math.min(MAX_GENRE_COUNT, (counts[g] || 0) + 1);
    const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, MAX_GENRES_PER_ARTIST);
    t.artistGenres[k] = Object.fromEntries(top);
  }
  return t;
}

/** Top learned genres for these artists (names or { name }): at most 3, each with ≥ 1/3 of the top count. */
export function genresFor(taste, artists) {
  const names = (Array.isArray(artists) ? artists : [artists]).map((a) => (typeof a === 'string' ? a : a?.name)).filter(Boolean);
  const total = {};
  for (const name of names) {
    const counts = taste?.artistGenres?.[artistKey(name)];
    if (!counts) continue;
    for (const [g, n] of Object.entries(counts)) total[g] = (total[g] || 0) + n;
  }
  const sorted = Object.entries(total).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (!sorted.length) return [];
  const floor = Math.max(1, sorted[0][1] / 3);
  return sorted.filter(([, n]) => n >= floor).slice(0, 3).map(([g]) => g);
}

/** Track weight + mean artist weight, clamped to [−3, 3]. */
export function trackWeight(taste, item) {
  const id = trackIdOf(item);
  const tw = (id && taste?.tracks?.[id]?.w) || 0;
  const names = artistNames(item);
  let aw = 0;
  if (names.length) {
    let sum = 0;
    for (const n of names) sum += taste?.artists?.[artistKey(n)]?.w || 0;
    aw = sum / names.length;
  }
  return clampW(tw + aw);
}

/** Disliked track, or any credited artist the user clearly doesn't want. */
export function isExcluded(taste, item) {
  const id = trackIdOf(item);
  if (id && (taste?.tracks?.[id]?.w ?? 0) <= -2) return true;
  return artistNames(item).some((n) => (taste?.artists?.[artistKey(n)]?.w ?? 0) <= -1.5);
}

/**
 * Liked songs → artist boost of +0.3 per liked track, capped at +1.5 per artist. Idempotent: the previous
 * boost is replaced, not added again. Runs at most once per day (unless `force`).
 */
export function importLiked(taste, items, now = Date.now(), { force = false } = {}) {
  if (!force && taste.likedImportedAt && now - taste.likedImportedAt < DAY_MS) return taste;
  const counts = new Map();
  for (const it of items || []) {
    for (const name of artistNames(it)) {
      const k = artistKey(name);
      if (!k) continue;
      const c = counts.get(k) || { name, n: 0 };
      c.n++;
      counts.set(k, c);
    }
  }
  const t = cloneShallow(taste);
  // Remove yesterday's boosts first.
  for (const [k, a] of Object.entries(t.artists)) {
    if (a.liked) {
      const { liked, ...rest } = a;
      t.artists[k] = { ...rest, w: clampW(a.w - liked) };
    }
  }
  for (const [k, { name, n }] of counts) {
    const boost = Math.min(1.5, 0.3 * n);
    const a = t.artists[k] || { name, w: 0 };
    t.artists[k] = { ...a, name: a.name || name, w: clampW(a.w + boost), liked: boost };
  }
  t.likedImportedAt = now;
  t.updatedAt = now;
  return t;
}

/** Replace the seeds (artists and playlists the user picked). Pure. */
export function setSeeds(taste, seeds = {}, now = Date.now()) {
  const t = cloneShallow(taste);
  if (Array.isArray(seeds.artists)) t.seeds.artists = [...new Set(seeds.artists.map((s) => String(s).trim()).filter(Boolean))].slice(0, 50);
  if (Array.isArray(seeds.playlists)) t.seeds.playlists = [...new Set(seeds.playlists.map((s) => String(s).trim()).filter(Boolean))].slice(0, 50);
  t.updatedAt = now;
  return t;
}

/**
 * Persistent taste store over the storage client's sync API (`get`/`set` of JSON strings). Writes are debounced
 * by 2 s; `flush()` writes immediately.
 */
export function createTasteStore({ storage, now = Date.now, timers = globalThis, debounceMs = 2000, log = () => {} } = {}) {
  let taste = emptyTaste();
  try {
    const raw = storage?.get?.(TASTE_KEY);
    if (raw) taste = normalizeTaste(typeof raw === 'string' ? JSON.parse(raw) : raw);
  } catch (e) {
    log('warn', `Saved taste was unreadable, starting fresh (${e?.message || e})`);
  }
  let timer = null;
  let dirty = false;

  function write() {
    timer = null;
    if (!dirty) return Promise.resolve();
    dirty = false;
    const fail = (e) => log('warn', `Could not save taste: ${e?.message || e}`);
    try {
      const text = JSON.stringify(taste);
      // setAsync (storage client) updates the sync mirror too and tells us when the write landed.
      if (typeof storage?.setAsync === 'function') return Promise.resolve(storage.setAsync(TASTE_KEY, text)).catch(fail);
      storage?.set?.(TASTE_KEY, text);
    } catch (e) {
      fail(e);
    }
    return Promise.resolve();
  }

  function update(next) {
    if (next === taste) return taste;
    taste = next;
    dirty = true;
    if (!timer) timer = timers.setTimeout(write, debounceMs);
    return taste;
  }

  return {
    get: () => taste,
    feedback: (evt) => update(applyFeedback(taste, evt, now())),
    setSeeds: (seeds) => update(setSeeds(taste, seeds, now())),
    learnGenres: (track, genres) => update(learnGenres(taste, track, genres)),
    importLiked: (items, opts) => update(importLiked(taste, items, now(), opts)),
    decay: (factor) => update(decay(taste, factor)),
    reset: () => update({ ...emptyTaste(), updatedAt: now() }),
    flush() {
      if (timer) {
        timers.clearTimeout(timer);
        timer = null;
      }
      return write();
    },
  };
}
