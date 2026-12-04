// Catalog adapter for YouTube Music (CONTRACTS §1 Catalog interface).
// Candidates come from the user's chosen source (mood search, a library playlist, Liked songs, a pasted link or
// favourite artists), optionally widened with YouTube Music radio, ranked by taste + fit to the journey target.
// `prepare` attaches a real analysis: from the cache, or from a 2x pre-listen on the idle deck.
//
// Source = { kind: 'mood'|'playlist'|'liked'|'link'|'artists', playlistId?, link?, artists?: [name], mode: 'stick'|'similar' }

import { buildQueries, genresInText } from '../../../src/providers/youtubeCatalog.js';
import { estimateFromGenres } from '../../../src/engine/moods.js';
import { unplayable, normalizeGenres } from '../../../src/providers/common.js';
import { toTrack, rankPool, sourceKey } from './pool.js';
import { trackWeight } from '../taste/taste.js';
import { parseSourceUrl } from '../ytm/urls.js';

const POOL_TTL_MS = 30 * 60 * 1000;
const MOOD_QUERIES = 4;
const MOOD_PER_QUERY = 30; // genre searches return many long DJ mixes; 30 leaves ~20-30 song-length hits
const MOOD_POOL_MAX = 600;
const MIN_SURVIVORS = 8;
const RADIO_SEEDS = 5;
const RADIO_SHARE = 0.4;
// Song length window: shorter results are snippets, longer ones are DJ mixes / compilations, not songs.
const MIN_SONG_S = 60;
const MAX_SEARCH_SONG_S = 900;
const MAX_SOURCE_SONG_S = 1200;

// English titles (logs, tests) travel with the i18n key the panel shows instead (ui/format.js sourceSummary), so
// generic titles never reach a Hungarian panel in English. titleKey null = a real name (playlist, artists), shown as is.
const SOURCE_TITLES = { mood: 'Mood search', liked: 'Liked songs', artists: 'Artists I like' };
const GENERIC_TITLE = 'Playlist';

function genericTitle(kind) {
  if (SOURCE_TITLES[kind]) return { title: SOURCE_TITLES[kind], titleKey: `source.kind.${kind}`, titleVars: null };
  return { title: GENERIC_TITLE, titleKey: `source.kind.${kind === 'link' ? 'link' : 'playlist'}`, titleVars: null };
}
const realTitle = (title) => ({ title, titleKey: null, titleVars: null });

/** The title fields of a pool (the generic ones when it has no title yet). */
function titleOf(pool, kind) {
  if (!pool?.title) return genericTitle(kind);
  return { title: pool.title, titleKey: pool.titleKey ?? null, titleVars: pool.titleVars ?? null };
}

/** Error fields for sourceInfo: the English message (logs) + an i18n key / code the panel translates. */
function errorFields(e) {
  return { error: e?.message || String(e), errorKey: typeof e?.i18nKey === 'string' ? e.i18nKey : null, errorCode: e?.code || null };
}
const NO_ERROR = { error: null, errorKey: null, errorCode: null };

const coded = (message, code, i18nKey) => Object.assign(new Error(message), { code, i18nKey });

function songLengthOk(item, maxS) {
  const d = item?.duration;
  if (!Number.isFinite(d) || d <= 0) return true; // unknown: let it through, the deck reports the real length
  return d >= MIN_SONG_S && d <= maxS;
}

/**
 * @param {{
 *   api: ReturnType<import('../ytm/api.js').createYtmApi>,
 *   taste: { get(): object, learnGenres(track, genres): void, importLiked?(items): void },
 *   cache: { load?(): Promise, get(id): Promise, put(id, a): Promise, has(id): boolean },
 *   prelistener: { analyze(track, { signal }): Promise<object|null> } | null,
 *   getSource: () => object,
 *   log?: (level, message) => void,
 *   now?: () => number, rng?: () => number,
 *   canPrelisten?: () => boolean,   // false while nothing is playing yet (first track starts on estimates)
 * }} deps
 */
export function createYtmCatalog({ api, taste, cache, prelistener = null, getSource = () => ({ kind: 'mood' }), log = () => {}, now = Date.now, rng = Math.random, canPrelisten = () => true }) {
  if (!api) throw new Error('createYtmCatalog: api is required');
  const pools = new Map(); // sourceKey → { entries: [{ item, origin, genres }], fetchedAt, title, count, error, loading }
  const moodPool = new Map(); // videoId → { item, origin: 'source', genres }
  const preparing = new Map(); // videoId → Promise<Track>
  let rotation = 0;
  let info = { kind: 'mood', ...genericTitle('mood'), count: 0, loading: false, ...NO_ERROR };

  const currentSource = () => {
    const s = getSource?.() || { kind: 'mood' };
    return { mode: 'stick', ...s, kind: s.kind || 'mood' };
  };
  const tasteNow = () => taste?.get?.() ?? null;

  function setInfo(patch) {
    info = { ...info, ...patch };
  }

  // ---------------------------------------------------------------------------------------------------------
  // Mood search

  async function moodSearch(target, journey) {
    const queries = buildQueries(target || {}, journey || null, { max: MOOD_QUERIES, offset: rotation++ });
    if (!queries.length) queries.push({ text: 'dance music', genres: [] });
    const settled = await Promise.allSettled(queries.map((q) => api.search(q.text, { limit: MOOD_PER_QUERY })));
    let ok = 0;
    settled.forEach((s, i) => {
      const q = queries[i];
      if (s.status !== 'fulfilled') {
        log('warn', `Search "${q.text}" failed: ${s.reason?.message || s.reason}`);
        return;
      }
      ok++;
      const genres = normalizeGenres(q.genres, genresInText(q.text));
      for (const item of s.value) {
        if (!songLengthOk(item, MAX_SEARCH_SONG_S)) continue;
        const prev = moodPool.get(item.videoId);
        if (prev) prev.genres = normalizeGenres(prev.genres, genres);
        else moodPool.set(item.videoId, { item, origin: 'source', genres });
        if (genres.length) taste?.learnGenres?.(item, genres);
      }
    });
    if (!ok) throw settled[0]?.reason || coded('YouTube Music search failed', 'SEARCH', 'err.ytm.searchFailed');
    // Keep the pool bounded: oldest entries go first (Map keeps insertion order).
    while (moodPool.size > MOOD_POOL_MAX) moodPool.delete(moodPool.keys().next().value);
    return [...moodPool.values()];
  }

  // ---------------------------------------------------------------------------------------------------------
  // Source pools

  async function fetchRadio(seeds, perSeed, maxTotal, have) {
    const out = [];
    if (maxTotal <= 0) return out;
    const settled = await Promise.allSettled(seeds.map((s) => api.radio(s.videoId, { max: perSeed })));
    settled.forEach((s, i) => {
      if (s.status !== 'fulfilled') {
        log('warn', `Radio for "${seeds[i].title}" failed: ${s.reason?.message || s.reason}`);
        return;
      }
      for (const item of s.value) {
        if (out.length >= maxTotal) break;
        if (have.has(item.videoId) || !songLengthOk(item, MAX_SEARCH_SONG_S)) continue;
        have.add(item.videoId);
        out.push({ item, origin: 'radio', genres: [] });
      }
    });
    return out;
  }

  function bestSeeds(entries, n) {
    const t = tasteNow();
    return entries
      .map((e, i) => ({ e, w: t ? trackWeight(t, e.item) : 0, r: rng(), i }))
      .sort((a, b) => b.w - a.w || a.r - b.r)
      .slice(0, n)
      .map((x) => x.e.item);
  }

  async function buildSourcePool(src) {
    let title = genericTitle(src.kind);
    let items = [];
    let kind = src.kind;
    let ref = null;
    if (kind === 'link') {
      ref = parseSourceUrl(src.link || '');
      if (!ref) throw coded('That link is not a YouTube Music playlist or song', 'BAD_LINK', 'err.ytm.badLink');
    }
    if (kind === 'playlist' || ref?.kind === 'playlist') {
      const res = await api.playlist(ref?.id || src.playlistId);
      if (res.title && res.title !== GENERIC_TITLE) title = realTitle(res.title);
      items = res.items;
    } else if (kind === 'liked' || ref?.kind === 'liked') {
      const res = await api.liked();
      title = genericTitle('liked');
      items = res.items;
      try {
        taste?.importLiked?.(items);
      } catch (e) {
        log('warn', `Could not learn from Liked songs: ${e?.message || e}`);
      }
    } else if (ref?.kind === 'video') {
      const seed = await api.radio(ref.id, { max: 60 });
      title = seed[0]?.title
        ? { title: `Radio: ${seed[0].title}`, titleKey: 'source.radio', titleVars: { title: seed[0].title } }
        : { title: 'Song radio', titleKey: 'source.songRadio', titleVars: null };
      items = seed;
    } else if (kind === 'artists') {
      const names = (src.artists || []).map((a) => String(a).trim()).filter(Boolean).slice(0, 20);
      if (!names.length) throw coded('Add at least one artist', 'NO_ARTISTS', 'err.addArtist');
      const settled = await Promise.allSettled(names.map((n) => api.artistSongs(n, { limit: 20 })));
      const lists = [];
      settled.forEach((s, i) => {
        if (s.status === 'fulfilled') lists.push(s.value);
        else log('warn', `Songs by ${names[i]} could not be loaded: ${s.reason?.message || s.reason}`);
      });
      if (!lists.length) throw settled[0]?.reason || coded('No songs found for those artists', 'NO_SONGS', 'err.ytm.noArtistSongs');
      // Interleave so every artist is represented.
      const longest = Math.max(0, ...lists.map((l) => l.length));
      for (let i = 0; i < longest; i++) for (const l of lists) if (l[i]) items.push(l[i]);
      title = realTitle(names.length === 1 ? names[0] : `${names.slice(0, 2).join(', ')}${names.length > 2 ? ` +${names.length - 2}` : ''}`);
    } else {
      throw new Error(`Unknown source ${kind}`);
    }

    const have = new Set();
    const entries = [];
    for (const item of items) {
      if (!item?.videoId || have.has(item.videoId) || !songLengthOk(item, MAX_SOURCE_SONG_S)) continue;
      have.add(item.videoId);
      entries.push({ item, origin: 'source', genres: [] });
    }

    if (src.mode === 'similar' && entries.length) {
      const maxRadio = Math.floor((entries.length * RADIO_SHARE) / (1 - RADIO_SHARE)) || 4;
      let seeds;
      if (kind === 'artists') {
        // The top song of each artist (lists were interleaved, so the first N entries are the tops).
        seeds = entries.slice(0, Math.min(entries.length, (src.artists || []).length || 1, 10)).map((e) => e.item);
      } else {
        seeds = bestSeeds(entries, RADIO_SEEDS);
      }
      const perSeed = Math.max(10, Math.ceil(maxRadio / Math.max(1, seeds.length)) + 5);
      entries.push(...(await fetchRadio(seeds, perSeed, maxRadio, have)));
    }
    const sourceCount = entries.filter((e) => e.origin === 'source').length;
    return { entries, fetchedAt: now(), ...title, count: sourceCount };
  }

  async function ensureSourcePool(src, { force = false } = {}) {
    const key = sourceKey(src);
    const cached = pools.get(key);
    if (!force && cached?.entries && now() - cached.fetchedAt < POOL_TTL_MS) return cached;
    if (cached?.loading) return cached.loading;
    setInfo({ kind: src.kind, loading: true, ...NO_ERROR, ...titleOf(cached, src.kind) });
    const loading = buildSourcePool(src)
      .then((pool) => {
        pools.set(key, pool);
        if (sourceKey(currentSource()) === key) setInfo({ kind: src.kind, ...titleOf(pool, src.kind), count: pool.count, loading: false, ...NO_ERROR });
        return pool;
      })
      .catch((e) => {
        const stale = cached?.entries ? { ...cached, loading: null } : null;
        if (stale) pools.set(key, stale);
        else pools.delete(key);
        if (sourceKey(currentSource()) === key) setInfo({ kind: src.kind, loading: false, ...errorFields(e) });
        throw e;
      });
    pools.set(key, { ...(cached || {}), loading });
    return loading;
  }

  // ---------------------------------------------------------------------------------------------------------
  // Catalog interface

  function rank(entries, target, { exclude, limit, mode }) {
    const t = tasteNow();
    const tracks = entries.map((e) => toTrack(e.item, { taste: t, queryGenres: e.genres, origin: e.origin }));
    return rankPool(tracks, target, { taste: t, exclude, mode, limit, rng, now: now() });
  }

  /** Swap in cached analyses for the chosen tracks (measured bpm/key/structure beat estimates). */
  async function withCachedAnalyses(tracks) {
    if (!cache) return tracks;
    return Promise.all(
      tracks.map(async (tr) => {
        if (!cache.has?.(tr.videoId)) return tr;
        try {
          const a = await cache.get(tr.videoId);
          if (!a) return tr;
          return toTrack(itemOfTrack(tr), { taste: tasteNow(), cachedAnalysis: a, queryGenres: tr.genres, origin: tr.origin });
        } catch {
          return tr;
        }
      }),
    );
  }

  async function discover(target = {}, { journey = null, exclude = new Set(), limit = 40 } = {}) {
    await cache?.load?.();
    const src = currentSource();
    if (src.kind === 'mood') {
      setInfo({ kind: 'mood', ...genericTitle('mood'), loading: true, ...NO_ERROR });
      try {
        const entries = await moodSearch(target, journey);
        setInfo({ count: moodPool.size, loading: false });
        return withCachedAnalyses(rank(entries, target, { exclude, limit, mode: 'stick' }));
      } catch (e) {
        setInfo({ loading: false, ...errorFields(e) });
        throw e;
      }
    }

    let pool = null;
    try {
      pool = await ensureSourcePool(src);
    } catch (e) {
      const stale = pools.get(sourceKey(src));
      if (stale?.entries?.length) pool = stale;
      log('warn', `Your music source could not be loaded (${e?.message || e}); ${pool ? 'using the last copy' : 'using a mood search meanwhile'}`);
    }
    let ranked = pool?.entries?.length ? rank(pool.entries, target, { exclude, limit, mode: src.mode }) : [];
    const sourceFailed = !pool?.entries?.length;
    if (sourceFailed || (src.mode === 'similar' && ranked.length < MIN_SURVIVORS)) {
      // Not enough left: top up with a mood search for the target's genres (never in "stick" mode unless the
      // source itself is unavailable; there the session replays the source instead).
      try {
        const extra = await moodSearch(target, journey);
        log('info', sourceFailed ? 'Playing mood-search tracks while your source is unavailable' : 'Source nearly used up: adding similar tracks from a mood search');
        const more = rank(extra, target, { exclude: new Set([...exclude, ...ranked.map((t) => t.id)]), limit: limit - ranked.length, mode: 'stick' });
        ranked = [...ranked, ...more];
      } catch (e) {
        if (!ranked.length) throw e;
      }
    }
    return withCachedAnalyses(ranked.slice(0, limit));
  }

  function estimates(track) {
    const est = estimateFromGenres(track.genres || []);
    return {
      ...track,
      provider: 'youtube',
      videoId: track.videoId || track.id,
      bpm: Number.isFinite(track.bpm) ? track.bpm : est.bpm,
      energy: Number.isFinite(track.energy) ? track.energy : est.energy,
      danceability: Number.isFinite(track.danceability) ? track.danceability : est.danceability,
      key: track.key ?? null,
      estimated: true,
      structure: null,
    };
  }

  async function prepareOnce(track) {
    const videoId = track?.videoId || track?.id;
    if (!videoId) throw unplayable('YouTube Music track has no video id');
    if (track.unplayable) throw unplayable(`"${track.title}" was refused by YouTube earlier`);
    const base = { ...track, videoId, provider: 'youtube' };

    const cached = cache ? await cache.get(videoId).catch(() => null) : null;
    if (cached) return toTrack(itemOfTrack(base), { taste: tasteNow(), cachedAnalysis: cached, queryGenres: base.genres, origin: base.origin });

    if (!prelistener || !canPrelisten()) return estimates(base);
    let analysis = null;
    try {
      analysis = await prelistener.analyze(base, {});
    } catch (e) {
      if (e?.code === 'UNPLAYABLE') throw unplayable(`"${base.title}" can't be played here`, e);
      log('warn', `Could not analyse "${base.title}" (${e?.message || e}); using estimates`);
      return estimates(base);
    }
    if (!analysis) return estimates(base);
    try {
      await cache?.put(videoId, analysis);
    } catch (e) {
      log('warn', `Could not cache the analysis of "${base.title}": ${e?.message || e}`);
    }
    return toTrack(itemOfTrack(base), { taste: tasteNow(), cachedAnalysis: analysis, queryGenres: base.genres, origin: base.origin });
  }

  function prepare(track) {
    const id = track?.videoId || track?.id;
    if (id && preparing.has(id)) return preparing.get(id);
    const p = prepareOnce(track).finally(() => preparing.delete(id));
    if (id) preparing.set(id, p);
    return p;
  }

  async function refreshSource() {
    const src = currentSource();
    if (src.kind === 'mood') {
      setInfo({ kind: 'mood', ...genericTitle('mood'), count: moodPool.size, loading: false, ...NO_ERROR });
      return;
    }
    setInfo({ kind: src.kind, ...genericTitle(src.kind), count: 0 });
    await ensureSourcePool(src, { force: true });
  }

  function sourceInfo() {
    const src = currentSource();
    const key = sourceKey(src);
    const pool = src.kind === 'mood' ? { entries: [...moodPool.values()] } : pools.get(key);
    const ids = (pool?.entries || []).filter((e) => e.origin === 'source').map((e) => e.item.videoId);
    const analysed = cache?.has ? ids.filter((id) => cache.has(id)).length : 0;
    if (info.kind !== src.kind) return { kind: src.kind, ...titleOf(pool, src.kind), count: ids.length, loading: Boolean(pool?.loading), ...NO_ERROR, analysed };
    return { ...info, count: src.kind === 'mood' ? moodPool.size : info.count, analysed };
  }

  return { id: 'youtube-music', capabilities: { tempo: true, eq: true, fx: true }, discover, prepare, refreshSource, sourceInfo };
}

/** Rebuild the YtmItem a Track came from (for re-merging with an analysis). */
function itemOfTrack(t) {
  return {
    videoId: t.videoId || t.id,
    title: t.title,
    artist: t.artist,
    artists: (t.artists || []).map((a) => (typeof a === 'string' ? { name: a, id: null } : a)),
    album: t.album || null,
    duration: t.duration,
    thumbnail: t.artwork || null,
    videoType: t.videoType ?? null,
  };
}
