// Catalog over the user's own music library (served by the local server).
// Discovery only narrows the library down to plausible candidates; choosing the next track is the engine's job.

import { estimateFromGenres } from '../engine/moods.js';
import { trackMatchesTheme } from '../ai/themes.js';
import { unplayable, normalizeGenres, normalizeKey, isAnalysed, mergeAnalysis } from './common.js';

const LIBRARY_TTL_MS = 60_000;
const BPM_TOLERANCE = 0.15; // pre-filter accepts target range ± 15 %

/**
 * @param {{ api, analyzer, now?: () => number, rng?: () => number, log?: (level, message) => void }} deps
 */
export function createLocalCatalog({ api, analyzer, now = Date.now, rng = Math.random, log = () => {} }) {
  if (!api) throw new Error('createLocalCatalog: api is required');
  let cache = null; // { at, tracks: Map<id, Track> }
  let inflight = null;

  async function fetchLibrary() {
    const body = await api.get('/api/library');
    const list = Array.isArray(body) ? body : body?.tracks;
    if (!Array.isArray(list)) throw new Error('Library response has no track list');
    const tracks = new Map();
    for (const raw of list) {
      if (raw && raw.id != null) tracks.set(String(raw.id), toTrack(raw, api));
    }
    return tracks;
  }

  /** Library as a Map, refreshed at most every 60 s; a failed refresh falls back to the stale copy. */
  async function library() {
    if (cache && now() - cache.at < LIBRARY_TTL_MS) return cache.tracks;
    if (!inflight) {
      inflight = fetchLibrary()
        .then((tracks) => {
          cache = { at: now(), tracks };
          return tracks;
        })
        .catch((err) => {
          if (!cache) throw err;
          log('warn', `Library refresh failed, using cached list: ${err.message}`);
          cache.at = now(); // don't hammer the server; retry after the next TTL
          return cache.tracks;
        })
        .finally(() => {
          inflight = null;
        });
    }
    return inflight;
  }

  async function discover(target = {}, { exclude = new Set(), limit = 40 } = {}) {
    // Remix Studio assets (`remix` field) play only when queued on purpose ("Add to set"): an acapella or an
    // instrumental picked on its own, or the original and its edit back to back, would sound like a mistake.
    const all = [...(await library()).values()].filter((t) => !exclude.has(t.id) && !t.unplayable && !t.remix);
    return prefilter(all, target, limit, rng);
  }

  async function prepare(track) {
    if (!track || track.id == null) throw unplayable('Track has no id');
    const id = String(track.id);
    const known = cache?.tracks.get(id);
    // The cached copy wins when it has been analysed since `track` was discovered.
    const base = isAnalysed(known) ? { ...track, ...known, id } : { ...(known || {}), ...track, id };
    if (isAnalysed(base)) return base.analysis ? mergeAnalysis(base, base.analysis) : { ...base, estimated: false };

    const analysis = (await fetchCachedAnalysis(id)) || (await analyse(base));
    const prepared = mergeAnalysis(base, analysis);
    if (cache) cache.tracks.set(id, prepared);
    return prepared;
  }

  async function fetchCachedAnalysis(id) {
    try {
      const a = await api.get(`/api/analysis/${encodeURIComponent(id)}`);
      return a && Number.isFinite(a.bpm) ? a : null;
    } catch {
      return null; // 404 = not analysed yet
    }
  }

  async function analyse(track) {
    if (!analyzer) throw unplayable(`No analyzer available for "${track.title}"`);
    let analysis;
    try {
      analysis = await analyzer.analyze(track);
    } catch (err) {
      throw unplayable(`Could not analyse "${track.title || track.id}": ${err.message}`, err);
    }
    if (!analysis || !Number.isFinite(analysis.duration) || analysis.duration <= 0) {
      throw unplayable(`Analysis of "${track.title || track.id}" returned no audio`);
    }
    try {
      await api.put(`/api/analysis/${encodeURIComponent(track.id)}`, analysis);
    } catch (err) {
      log('warn', `Could not cache analysis for ${track.id}: ${err.message}`);
    }
    return analysis;
  }

  /** Forget the cached library (e.g. after the music folder changed). */
  function invalidate() {
    cache = null;
  }

  return {
    id: 'local',
    capabilities: { tempo: true, eq: true, fx: true },
    discover,
    prepare,
    invalidate,
    library: async () => [...(await library()).values()],
    /**
     * Ready Remix Studio assets (Track-shaped, `remix.status === 'ready'`) for the remix director. They stay out of
     * discover(): the director decides when one plays instead of its original.
     */
    async remixes() {
      return [...(await library()).values()].filter((t) => t.remix && t.remix.status === 'ready' && !t.unplayable);
    },
    /** Library tracks for specific ids (DJSession.enqueue); unknown ids are left out. */
    async lookup(refs) {
      const tracks = await library();
      return (Array.isArray(refs) ? refs : []).map((r) => tracks.get(String(r?.id))).filter((t) => t && !t.unplayable);
    },
  };
}

/** Server library entry → Track. Unanalysed tracks get genre-based estimates flagged `estimated: true`. */
export function toTrack(raw, api) {
  const genres = normalizeGenres(raw.genres, raw.genre, raw.tags);
  const base = {
    ...raw,
    id: String(raw.id),
    provider: 'local',
    title: raw.title || 'Unknown title',
    artist: raw.artist || 'Unknown artist',
    album: raw.album || '',
    duration: Number.isFinite(raw.duration) ? raw.duration : 0,
    artwork: artworkUrl(raw.artwork, api),
    genres,
    key: normalizeKey(raw.key),
    popularity: Number.isFinite(raw.popularity) ? raw.popularity : 0.5,
    structure: raw.structure ?? null,
  };
  delete base.genre;
  delete base.tags;
  if (isAnalysed(base)) return base.analysis ? mergeAnalysis(base, base.analysis) : { ...base, estimated: false };

  const est = estimateFromGenres(genres);
  return {
    ...base,
    bpm: Number.isFinite(raw.bpm) && raw.bpm > 0 ? raw.bpm : est.bpm, // a BPM tag beats a genre guess
    energy: Number.isFinite(raw.energy) ? raw.energy : est.energy,
    danceability: Number.isFinite(raw.danceability) ? raw.danceability : est.danceability,
    estimated: true,
    structure: null,
  };
}

function artworkUrl(artwork, api) {
  if (!artwork || typeof artwork !== 'string') return null;
  if (artwork.startsWith('/api/') && !/[?&]token=/.test(artwork) && api?.withToken) return api.withToken(artwork);
  return artwork;
}

/** True when bpm (or its double/half, as DJs fold tempos) falls inside [lo, hi] widened by ±15 %. */
export function bpmInRange(bpm, range) {
  if (!Number.isFinite(bpm) || bpm <= 0 || !Array.isArray(range)) return true; // unknown passes
  const lo = range[0] * (1 - BPM_TOLERANCE);
  const hi = range[1] * (1 + BPM_TOLERANCE);
  return [bpm, bpm * 2, bpm / 2].some((b) => b >= lo && b <= hi);
}

/** Genre overlap allowing sub-genres: "melodic techno" matches target "techno" and vice versa. */
export function genreOverlap(trackGenres, targetGenres) {
  if (!targetGenres?.length) return true;
  return trackGenres.some((g) => targetGenres.some((t) => g === t || g.includes(t) || t.includes(g)));
}

/**
 * Narrow the pool: tracks matching tempo and genre first, then tempo only, then anything,
 * widening only while fewer than `enough` candidates exist. Returns a shuffled slice of `limit`.
 */
export function prefilter(tracks, target, limit, rng = Math.random) {
  const targetGenres = normalizeGenres(target.genres);
  const enough = Math.min(limit, 10);
  const tiers = [[], [], []];
  for (const t of tracks) {
    const tempoOk = bpmInRange(t.bpm, target.bpm);
    // Library files are rarely tagged "christmas pop": a title naming the theme counts as a genre match.
    const genreOk = genreOverlap(t.genres, targetGenres) || trackMatchesTheme(t, targetGenres);
    tiers[tempoOk && genreOk ? 0 : tempoOk ? 1 : 2].push(t);
  }
  const pool = [];
  for (const tier of tiers) {
    if (pool.length >= enough) break;
    pool.push(...shuffle(tier, rng));
  }
  return pool.slice(0, limit);
}

function shuffle(list, rng) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
