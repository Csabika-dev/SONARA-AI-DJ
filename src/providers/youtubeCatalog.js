// Catalog over YouTube Music search results (via the server's /api/yt/search).
// YouTube audio can't be analysed (Terms of Service + cross-origin player), so every track carries attributes
// estimated from the genre of the query that found it, flagged `estimated: true`.

import { estimateFromGenres, GENRE_PROFILES } from '../engine/moods.js';
import { unplayable, normalizeGenres } from './common.js';

const MAX_QUERIES = 3;
const MIN_SONG_S = 90; // shorter results are usually snippets/intros
const MAX_SONG_S = 900; // longer results are usually full DJ mixes, not songs

/**
 * @param {{ api, maxQueries?: number, log?: (level, message) => void }} deps
 */
export function createYouTubeCatalog({ api, maxQueries = MAX_QUERIES, log = () => {} }) {
  if (!api) throw new Error('createYouTubeCatalog: api is required');
  let rotation = 0; // rotates through journey.searchQueries so repeated discovery finds new music

  async function discover(target = {}, { journey, exclude = new Set(), limit = 40 } = {}) {
    const queries = buildQueries(target, journey, { max: maxQueries, offset: rotation++ });
    if (!queries.length) return [];
    const perQuery = Math.min(50, Math.max(10, Math.ceil((limit * 1.5) / queries.length)));
    const settled = await Promise.allSettled(queries.map((q) => search(q.text, perQuery)));

    const lists = [];
    settled.forEach((s, i) => {
      if (s.status === 'fulfilled') lists.push(s.value.map((r) => toTrack(r, queries[i])));
      else log('warn', `YouTube search "${queries[i].text}" failed: ${s.reason?.message}`);
    });
    if (!lists.length) throw settled[0].reason; // every query failed: let the session back off and retry
    return mergeResults(lists, exclude).slice(0, limit);
  }

  async function search(q, limit) {
    const body = await api.get(`/api/yt/search?q=${encodeURIComponent(q)}&limit=${limit}`);
    const list = Array.isArray(body) ? body : body?.results;
    return Array.isArray(list) ? list.filter((r) => r && r.id && isSongLength(r.duration)) : [];
  }

  async function prepare(track) {
    if (!track || !(track.videoId || track.id)) throw unplayable('YouTube track has no video id');
    if (track.unplayable) throw unplayable(`"${track.title}" was refused by YouTube earlier`);
    const est = estimateFromGenres(track.genres || []);
    return {
      ...track,
      provider: 'youtube',
      videoId: track.videoId || track.id,
      bpm: track.bpm ?? est.bpm,
      energy: track.energy ?? est.energy,
      danceability: track.danceability ?? est.danceability,
      key: track.key ?? null,
      estimated: true,
      structure: null,
    };
  }

  return { id: 'youtube', capabilities: { tempo: false, eq: false, fx: false }, discover, prepare, lookup: lookupYouTube };
}

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/**
 * Tracks for specific YouTube video ids (DJSession.enqueue, e.g. picked by the Claude app): { id, title?, artist? }
 * refs become Tracks with the same genre estimates discovery gives (genres named in the title). Ids that are not
 * YouTube video ids are left out.
 */
export async function lookupYouTube(refs) {
  const out = [];
  for (const ref of Array.isArray(refs) ? refs : []) {
    const id = typeof ref?.id === 'string' ? ref.id.trim() : '';
    if (!VIDEO_ID_RE.test(id)) continue;
    const title = typeof ref.title === 'string' ? ref.title.slice(0, 200) : '';
    const artist = typeof ref.artist === 'string' ? ref.artist.slice(0, 200) : '';
    out.push(toTrack({ id, title, artist, duration: 0 }, { text: '', genres: [] }));
  }
  return out;
}

/**
 * Search queries for a target: one per target genre (most specific first), then journey queries.
 * Each query remembers which genres it stands for so results can be tagged.
 * @returns {{ text: string, genres: string[] }[]}
 */
export function buildQueries(target = {}, journey = null, { max = MAX_QUERIES, offset = 0 } = {}) {
  const targetGenres = normalizeGenres(target.genres);
  const journeyQueries = (journey?.searchQueries || []).map((q) => String(q).trim()).filter(Boolean);
  const out = [];
  const seen = new Set();
  const add = (text, genres) => {
    const key = text.toLowerCase();
    if (!text || seen.has(key) || out.length >= max) return;
    seen.add(key);
    out.push({ text, genres });
  };

  // Genre queries cover at most two thirds of the budget so journey queries (artists, vibes) still get a say.
  const genreBudget = journeyQueries.length ? Math.max(1, Math.ceil((max * 2) / 3)) : max;
  for (const g of targetGenres.slice(0, genreBudget)) add(g, [g]);
  for (let i = 0; i < journeyQueries.length && out.length < max; i++) {
    const text = journeyQueries[(i + offset) % journeyQueries.length];
    const tagged = genresInText(text);
    add(text, tagged.length ? tagged : targetGenres);
  }
  return out;
}

// Spellings common in video titles and search strings → the GENRE_PROFILES name.
const TEXT_ALIASES = [
  [/\bhip hop\b/g, 'hip-hop'], [/\brnb\b/g, 'r&b'], [/\br ?& ?b\b/g, 'r&b'], [/\b(dnb|drum ?(&|n) ?bass)\b/g, 'drum and bass'],
  [/\blo ?fi\b/g, 'lo-fi'], [/\bnu-disco\b/g, 'nu disco'], [/\bukg\b/g, 'uk garage'], [/\bchill out\b/g, 'chillout'],
];

/** Known genres mentioned in free text, longest first ("melodic techno" before "techno"). */
export function genresInText(text) {
  let lower = String(text).toLowerCase();
  for (const [re, name] of TEXT_ALIASES) lower = lower.replace(re, name);
  lower = ` ${lower.replace(/[^a-z0-9&+-]+/g, ' ')} `;
  const found = [];
  for (const g of knownGenres()) {
    const needle = ` ${g.replace(/[^a-z0-9&+-]+/g, ' ')} `;
    if (lower.includes(needle) && !found.some((f) => f.includes(g))) found.push(g);
  }
  return found;
}

let genreVocabulary = null;
function knownGenres() {
  if (!genreVocabulary) {
    genreVocabulary = Object.keys(GENRE_PROFILES || {})
      .map((g) => g.toLowerCase())
      .sort((a, b) => b.length - a.length);
  }
  return genreVocabulary;
}

/** Search result → Track, tagged with the query's genres plus any genre named in the title. */
export function toTrack(r, query) {
  const genres = normalizeGenres(query?.genres || [], genresInText(`${r.title} ${r.album || ''}`));
  const est = estimateFromGenres(genres);
  return {
    id: String(r.id),
    videoId: String(r.id),
    provider: 'youtube',
    title: r.title || 'Unknown title',
    artist: r.artist || 'Unknown artist',
    album: r.album || '',
    duration: Number.isFinite(r.duration) ? r.duration : 0,
    artwork: r.artwork || null,
    genres,
    bpm: est.bpm,
    key: null,
    energy: est.energy,
    danceability: est.danceability,
    popularity: Number.isFinite(r.popularity) ? Math.min(1, Math.max(0, r.popularity)) : 0.5,
    estimated: true,
    structure: null,
    source: { query: query?.text || '' },
  };
}

/** Round-robin merge so every query is represented; duplicates merge their genre tags. */
function mergeResults(lists, exclude) {
  const byId = new Map();
  const order = [];
  const longest = Math.max(...lists.map((l) => l.length));
  for (let i = 0; i < longest; i++) {
    for (const list of lists) {
      const t = list[i];
      if (!t || exclude.has(t.id)) continue;
      const prev = byId.get(t.id);
      if (prev) {
        prev.genres = normalizeGenres(prev.genres, t.genres);
        continue;
      }
      byId.set(t.id, t);
      order.push(t);
    }
  }
  // Re-estimate merged tracks whose genre list grew.
  return order.map((t) => ({ ...t, ...estimateFromGenres(t.genres) }));
}

function isSongLength(duration) {
  if (!Number.isFinite(duration) || duration <= 0) return true; // unknown: let it through
  return duration >= MIN_SONG_S && duration <= MAX_SONG_S;
}
