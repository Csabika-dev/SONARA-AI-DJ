// YouTube discovery for YouTube mode. Two back ends:
//  • YouTube Data API v3 (official) when YOUTUBE_API_KEY is set: search.list + videos.list.
//  • Otherwise YouTube Music's own web search endpoint (unofficial, may change without notice).
// Both return [{ id, title, artist, album, duration, artwork, popularity }].

const YTM_SEARCH_URL = 'https://music.youtube.com/youtubei/v1/search?prettyPrint=false';
const YTM_CONTEXT = { client: { clientName: 'WEB_REMIX', clientVersion: '1.20241127.01.00', hl: 'en', gl: 'US' } };
const YTM_SONGS_FILTER = 'EgWKAQIIAWoMEA4QChADEAQQCRAF';
const DATA_API = 'https://www.googleapis.com/youtube/v3';

export const MIN_DURATION = 90; // shorter: intros, skits, previews
export const MAX_DURATION = 12 * 60; // longer: DJ mixes, compilations
const CACHE_TTL_MS = 60 * 60 * 1000;
const CACHE_MAX = 500;
const REQUEST_TIMEOUT_MS = 10_000;

/** "3:45" / "1:02:03" → seconds, or null. */
export function parseClock(text) {
  if (typeof text !== 'string' || !/^\d+(:\d{1,2}){1,2}$/.test(text.trim())) return null;
  return text.trim().split(':').reduce((acc, part) => acc * 60 + Number(part), 0);
}

/** ISO 8601 duration ("PT1H2M3S") → seconds, or null. */
export function parseIsoDuration(text) {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(text || ''));
  if (!m) return null;
  const [, d = 0, h = 0, min = 0, s = 0] = m;
  return Number(d) * 86400 + Number(h) * 3600 + Number(min) * 60 + Number(s);
}

/** "1.2M plays", "350K views", "12,345" → number, or null. */
export function parseCount(text) {
  const m = /([\d.,]+)\s*([KMB])?/i.exec(String(text || ''));
  if (!m) return null;
  const base = Number.parseFloat(m[1].replace(/,/g, ''));
  if (!Number.isFinite(base)) return null;
  const mult = { K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1;
  return Math.round(base * mult);
}

/**
 * Popularity 0..1 on a log scale: 1k plays → 0, 1B plays → 1.
 * Play counts span six orders of magnitude, so a linear scale would flatten everything but hits.
 */
export function popularityFromCount(count) {
  if (!Number.isFinite(count) || count <= 0) return null;
  const p = (Math.log10(count) - 3) / 6;
  return Math.round(Math.min(1, Math.max(0, p)) * 1000) / 1000;
}

/** Largest thumbnail; googleusercontent art is re-requested at 544 px for the big artwork view. */
export function pickArtwork(thumbnails) {
  if (!Array.isArray(thumbnails) || !thumbnails.length) return null;
  const best = thumbnails.reduce((a, b) => ((b.width || 0) * (b.height || 0) > (a.width || 0) * (a.height || 0) ? b : a));
  if (typeof best.url !== 'string') return null;
  return best.url.replace(/=w\d+-h\d+(-[^/?#]*)?$/, '=w544-h544-l90-rj');
}

const inRange = (seconds) => seconds !== null && seconds >= MIN_DURATION && seconds <= MAX_DURATION;

// ---------------------------------------------------------------- YouTube Music web search

function columnRuns(item, index) {
  const col = item.flexColumns?.[index]?.musicResponsiveListItemFlexColumnRenderer;
  return col?.text?.runs?.map((r) => r.text ?? '') ?? [];
}

/** Splits the subtitle runs on the ' • ' separators. */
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

/** Parses one musicResponsiveListItemRenderer into a result, or null. */
export function parseMusicItem(item) {
  const id = videoIdOf(item);
  const title = columnRuns(item, 0).join('').trim();
  if (!id || !title) return null;
  let groups = subtitleGroups(columnRuns(item, 1));
  if (groups[0] === 'Song' || groups[0] === 'Video') groups = groups.slice(1);
  const last = groups[groups.length - 1];
  const duration = parseClock(last);
  if (duration !== null) groups = groups.slice(0, -1);
  // Plays sit in a later column ("1.2M plays"); older layouts put them in the subtitle.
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

/** Finds every musicResponsiveListItemRenderer in a search response, in order. */
function findItems(node, out = []) {
  if (Array.isArray(node)) {
    for (const v of node) findItems(v, out);
  } else if (node && typeof node === 'object') {
    if (node.musicResponsiveListItemRenderer) out.push(node.musicResponsiveListItemRenderer);
    for (const [k, v] of Object.entries(node)) if (k !== 'musicResponsiveListItemRenderer') findItems(v, out);
  }
  return out;
}

/** Parses a YouTube Music search response; drops duplicates and anything outside 90 s–12 min. */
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

// ---------------------------------------------------------------- Data API v3

const TITLE_NOISE = /\s*[([](official\s*(music\s*)?(video|audio|visualizer|lyric video)|lyrics?|audio|hd|hq|4k|visualizer|music video)[)\]]/gi;

/** Removes "(Official Video)" style noise and decodes the few HTML entities the API returns. */
export function cleanTitle(text) {
  return String(text || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(TITLE_NOISE, '')
    .trim();
}

/** Builds a result from a videos.list item: "Artist - Title" titles, or the "Artist - Topic" channel. */
export function parseDataApiVideo(video) {
  const snippet = video.snippet || {};
  const title = cleanTitle(snippet.title);
  const channel = String(snippet.channelTitle || '').replace(/\s+-\s+Topic$/, '').trim();
  const split = title.split(/\s+[-–—]\s+/);
  const hasArtistInTitle = split.length >= 2 && !snippet.channelTitle?.endsWith(' - Topic');
  const thumbs = Object.values(snippet.thumbnails || {});
  return {
    id: video.id,
    title: hasArtistInTitle ? split.slice(1).join(' - ') : title,
    artist: hasArtistInTitle ? split[0] : channel,
    album: '',
    duration: parseIsoDuration(video.contentDetails?.duration),
    artwork: pickArtwork(thumbs),
    popularity: popularityFromCount(Number(video.statistics?.viewCount)),
  };
}

// ---------------------------------------------------------------- service

async function fetchJson(fetchImpl, url, init = {}) {
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!res.ok) {
    const err = new Error(`YouTube request failed with HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return res.json();
}

/**
 * createYouTubeSearch({ fetchImpl, apiKey }) → { search(query, limit), mode }
 * Results are cached in memory for an hour per (mode, query, limit).
 */
export function createYouTubeSearch({ fetchImpl = globalThis.fetch, apiKey = null, now = Date.now } = {}) {
  const cache = new Map();

  async function searchMusic(query, limit) {
    const json = await fetchJson(fetchImpl, YTM_SEARCH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://music.youtube.com' },
      body: JSON.stringify({ context: YTM_CONTEXT, query, params: YTM_SONGS_FILTER }),
    });
    return parseMusicSearch(json).slice(0, limit);
  }

  async function searchDataApi(query, limit) {
    const params = new URLSearchParams({
      part: 'snippet', type: 'video', videoCategoryId: '10', maxResults: String(Math.min(50, limit * 2)),
      q: query, key: apiKey,
    });
    const found = await fetchJson(fetchImpl, `${DATA_API}/search?${params}`);
    const ids = (found.items || []).map((i) => i.id?.videoId).filter(Boolean);
    if (!ids.length) return [];
    const details = await fetchJson(fetchImpl, `${DATA_API}/videos?${new URLSearchParams({
      part: 'snippet,contentDetails,statistics', id: ids.join(','), key: apiKey,
    })}`);
    const byId = new Map((details.items || []).map((v) => [v.id, parseDataApiVideo(v)]));
    // Keep search ranking order; drop videos outside the song-length window.
    return ids.map((id) => byId.get(id)).filter((r) => r && inRange(r.duration)).slice(0, limit);
  }

  return {
    mode: apiKey ? 'data-api' : 'music-web',
    async search(query, limit = 20) {
      const q = String(query).trim();
      const key = `${apiKey ? 'api' : 'web'}:${q.toLowerCase()}:${limit}`;
      const hit = cache.get(key);
      if (hit && now() - hit.at < CACHE_TTL_MS) return hit.results;
      const results = apiKey ? await searchDataApi(q, limit) : await searchMusic(q, limit);
      cache.set(key, { at: now(), results });
      if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
      return results;
    },
  };
}
