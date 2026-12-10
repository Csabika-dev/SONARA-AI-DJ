// YouTube Music search on the phone: the keyless path of server/youtube.js (YouTube Music's own web search endpoint,
// unofficial, may change without notice), run with React Native's fetch so it needs no computer and no API key.
// The parsing is a copy of server/youtube.js (kept in step by mobile/test/standalone-youtube.test.js, which runs both
// on the same response). Pure JavaScript: fetch is injected.
// Results: [{ id, title, artist, album, duration, artwork, popularity }] — what GET /api/yt/search answers, and what
// GET /api/yt/radio answers for a seed song's YouTube Music radio.

const YTM_SEARCH_URL = 'https://music.youtube.com/youtubei/v1/search?prettyPrint=false';
const YTM_NEXT_URL = 'https://music.youtube.com/youtubei/v1/next?prettyPrint=false';
const YTM_CONTEXT = { client: { clientName: 'WEB_REMIX', clientVersion: '1.20241127.01.00', hl: 'en', gl: 'US' } };
const YTM_SONGS_FILTER = 'EgWKAQIIAWoMEA4QChADEAQQCRAF';

export const MIN_DURATION = 90;
export const MAX_DURATION = 12 * 60;
export const MAX_QUERY_LENGTH = 200;
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX = 200;
const REQUEST_TIMEOUT_MS = 10_000;

export function parseClock(text) {
  if (typeof text !== 'string' || !/^\d+(:\d{1,2}){1,2}$/.test(text.trim())) return null;
  return text.trim().split(':').reduce((acc, part) => acc * 60 + Number(part), 0);
}

export function parseCount(text) {
  const m = /([\d.,]+)\s*([KMB])?/i.exec(String(text || ''));
  if (!m) return null;
  const base = Number.parseFloat(m[1].replace(/,/g, ''));
  if (!Number.isFinite(base)) return null;
  const mult = { K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1;
  return Math.round(base * mult);
}

export function popularityFromCount(count) {
  if (!Number.isFinite(count) || count <= 0) return null;
  const p = (Math.log10(count) - 3) / 6;
  return Math.round(Math.min(1, Math.max(0, p)) * 1000) / 1000;
}

export function pickArtwork(thumbnails) {
  if (!Array.isArray(thumbnails) || !thumbnails.length) return null;
  const best = thumbnails.reduce((a, b) => ((b.width || 0) * (b.height || 0) > (a.width || 0) * (a.height || 0) ? b : a));
  if (typeof best.url !== 'string') return null;
  return best.url.replace(/=w\d+-h\d+(-[^/?#]*)?$/, '=w544-h544-l90-rj');
}

const inRange = (seconds) => seconds !== null && seconds >= MIN_DURATION && seconds <= MAX_DURATION;

function columnRuns(item, index) {
  const col = item.flexColumns?.[index]?.musicResponsiveListItemFlexColumnRenderer;
  return col?.text?.runs?.map((r) => r.text ?? '') ?? [];
}

function subtitleGroups(runs) {
  const groups = [[]];
  for (const text of runs) {
    if (text.trim() === '•') groups.push([]);
    else groups[groups.length - 1].push(text);
  }
  return groups.map((g) => g.join('').trim()).filter(Boolean);
}

function videoIdOf(item) {
  return item.playlistItemData?.videoId
    ?? item.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint?.watchEndpoint?.videoId
    ?? item.flexColumns?.[0]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs?.[0]?.navigationEndpoint?.watchEndpoint?.videoId
    ?? null;
}

export function parseMusicItem(item) {
  const id = videoIdOf(item);
  const title = columnRuns(item, 0).join('').trim();
  if (!id || !title) return null;
  let groups = subtitleGroups(columnRuns(item, 1));
  if (groups[0] === 'Song' || groups[0] === 'Video') groups = groups.slice(1);
  const last = groups[groups.length - 1];
  const duration = parseClock(last);
  if (duration !== null) groups = groups.slice(0, -1);
  const playsText = [2, 3].map((i) => columnRuns(item, i).join('')).concat(groups)
    .find((t) => /\b(plays|views)\b/i.test(t));
  if (playsText) groups = groups.filter((g) => g !== playsText);
  return {
    id,
    title,
    artist: groups[0] || '',
    album: groups[1] || '',
    duration,
    artwork: pickArtwork(item.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails),
    popularity: playsText ? popularityFromCount(parseCount(playsText)) : null,
  };
}

function findItems(node, out = []) {
  if (Array.isArray(node)) {
    for (const v of node) findItems(v, out);
  } else if (node && typeof node === 'object') {
    if (node.musicResponsiveListItemRenderer) out.push(node.musicResponsiveListItemRenderer);
    for (const [k, v] of Object.entries(node)) if (k !== 'musicResponsiveListItemRenderer') findItems(v, out);
  }
  return out;
}

/** A YouTube Music search response -> songs of 90 s to 12 min, no duplicates, in order. */
export function parseMusicSearch(json) {
  const seen = new Set();
  const results = [];
  for (const item of findItems(json)) {
    const r = parseMusicItem(item);
    if (!r || seen.has(r.id) || !inRange(r.duration)) continue;
    seen.add(r.id);
    results.push(r);
  }
  return results;
}

// ---------------------------------------------------------------- YouTube Music radio ("up next" for a seed song)
// The same request YouTube Music's own "Start radio" makes: POST youtubei/v1/next with the seed's video id and the
// radio playlist RDAMVM<id>. The answer is a playlistPanelRenderer whose rows are playlistPanelVideoRenderer
// (ytmusicapi's get_watch_playlist reads the same rows). The seed itself is the first row.

export const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const RADIO_PLAYLIST_PREFIX = 'RDAMVM';
const COUNT_GROUP = /\b(plays|views|likes)\b/i;
const YEAR_GROUP = /^(19|20)\d{2}$/;

/** The radio request body for a seed video id. */
export function radioRequestBody(videoId) {
  return {
    context: YTM_CONTEXT, videoId, playlistId: `${RADIO_PLAYLIST_PREFIX}${videoId}`,
    enablePersistentPlaylistPanel: true, isAudioOnly: true, tunerSettingValue: 'AUTOMIX_SETTING_NORMAL',
  };
}

function runsText(holder) {
  if (Array.isArray(holder?.runs)) return holder.runs.map((r) => r?.text ?? '');
  return typeof holder?.simpleText === 'string' ? [holder.simpleText] : [];
}

/** One playlistPanelVideoRenderer (a radio row) -> a result like the search's, or null. */
export function parsePanelVideo(p) {
  if (!p || typeof p !== 'object' || p.unplayableText) return null;
  const id = p.videoId ?? p.navigationEndpoint?.watchEndpoint?.videoId ?? null;
  const title = runsText(p.title).join('').trim();
  if (typeof id !== 'string' || !VIDEO_ID_RE.test(id) || !title) return null;
  // Byline: "Artist • Album • 2019" for songs, "Artist • 1.8B views • 19M likes" for videos.
  const groups = subtitleGroups(runsText(p.longBylineText ?? p.shortBylineText));
  const playsText = groups.find((g) => /\b(plays|views)\b/i.test(g));
  const named = groups.filter((g) => !COUNT_GROUP.test(g) && !YEAR_GROUP.test(g));
  return {
    id,
    title,
    artist: named[0] || '',
    album: named[1] || '',
    duration: parseClock(runsText(p.lengthText).join('')),
    artwork: pickArtwork(p.thumbnail?.thumbnails),
    popularity: playsText ? popularityFromCount(parseCount(playsText)) : null,
  };
}

/** Every playlistPanelVideoRenderer in order; a wrapper row counts once (its primary renderer, not the video twin). */
function findPanelVideos(node, out = []) {
  if (Array.isArray(node)) {
    for (const v of node) findPanelVideos(v, out);
  } else if (node && typeof node === 'object') {
    if (node.playlistPanelVideoRenderer) {
      out.push(node.playlistPanelVideoRenderer);
      return out;
    }
    if (node.playlistPanelVideoWrapperRenderer) return findPanelVideos(node.playlistPanelVideoWrapperRenderer.primaryRenderer, out);
    for (const v of Object.values(node)) findPanelVideos(v, out);
  }
  return out;
}

/** Parses a YouTube Music radio (next) response; drops duplicates and anything outside 90 s-12 min. */
export function parseMusicRadio(json) {
  const seen = new Set();
  const results = [];
  for (const row of findPanelVideos(json)) {
    const r = parsePanelVideo(row);
    if (!r || seen.has(r.id) || !inRange(r.duration)) continue;
    seen.add(r.id);
    results.push(r);
  }
  return results;
}

/** fetch with a timeout that does not need AbortSignal.timeout (missing on some React Native engines). */
async function fetchWithTimeout(fetchImpl, url, init, ms, timers) {
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = timers.setTimeout(() => {
      try { ctrl?.abort(); } catch { /* ignore */ }
      reject(new Error('YouTube did not answer in time'));
    }, ms);
  });
  try {
    return await Promise.race([fetchImpl(url, { ...init, ...(ctrl ? { signal: ctrl.signal } : {}) }), timeout]);
  } finally {
    timers.clearTimeout(timer);
  }
}

/**
 * createYouTubeSearch({ fetchImpl, now, timers }) -> { search(query, limit), radio(videoId, limit) }
 * Results are cached for an hour per (query, limit) and per radio seed. Errors carry a plain English message.
 */
export function createYouTubeSearch({
  fetchImpl = globalThis.fetch,
  now = Date.now,
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) },
} = {}) {
  const cache = new Map();
  function remember(key, results) {
    cache.set(key, { at: now(), results });
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
  }
  return {
    mode: 'music-web',
    /** The radio for a seed video id, seed first. */
    async radio(videoId, limit = 50) {
      const id = String(videoId ?? '').trim();
      if (!VIDEO_ID_RE.test(id)) throw new Error('id must be a YouTube video id');
      const n = Number.isInteger(limit) ? Math.min(50, Math.max(1, limit)) : 50;
      const key = `radio:${id}`;
      const hit = cache.get(key);
      if (hit && now() - hit.at < CACHE_TTL_MS) return hit.results.slice(0, n);
      const res = await fetchWithTimeout(fetchImpl, YTM_NEXT_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://music.youtube.com' },
        body: JSON.stringify(radioRequestBody(id)),
      }, REQUEST_TIMEOUT_MS, timers);
      if (!res || !res.ok) throw new Error(`YouTube radio failed with HTTP ${res?.status ?? 0}`);
      const results = parseMusicRadio(await res.json());
      remember(key, results);
      return results.slice(0, n);
    },
    async search(query, limit = 20) {
      const q = String(query ?? '').trim();
      if (!q || q.length > MAX_QUERY_LENGTH) throw new Error(`q must be 1-${MAX_QUERY_LENGTH} characters`);
      const n = Number.isInteger(limit) ? Math.min(50, Math.max(1, limit)) : 20;
      const key = `${q.toLowerCase()}:${n}`;
      const hit = cache.get(key);
      if (hit && now() - hit.at < CACHE_TTL_MS) return hit.results;
      const res = await fetchWithTimeout(fetchImpl, YTM_SEARCH_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://music.youtube.com' },
        body: JSON.stringify({ context: YTM_CONTEXT, query: q, params: YTM_SONGS_FILTER }),
      }, REQUEST_TIMEOUT_MS, timers);
      if (!res || !res.ok) throw new Error(`YouTube search failed with HTTP ${res?.status ?? 0}`);
      const results = parseMusicSearch(await res.json()).slice(0, n);
      remember(key, results);
      return results;
    },
  };
}
