// "Save this set": turns a session's played tracklist (DJSession.getSetlist()) into text, .m3u8, .json, YouTube
// "watch_videos" links and the body of a YouTube Music playlist/create request. Pure functions, no DOM or network,
// shared by the desktop app (web/ui/saveSetDialog.js) and the YouTube Music extension (extension-ytm/src).

export const SETLIST_FORMAT = 'sonara-setlist';
export const SETLIST_VERSION = 1;
/** YouTube's anonymous watch_videos playlist plays at most 50 videos: longer sets get one link per 50. */
export const WATCH_VIDEOS_MAX = 50;
export const WATCH_VIDEOS_BASE = 'https://www.youtube.com/watch_videos?video_ids=';
export const YTM_TITLE_MAX = 150;        // YouTube playlist title limit
export const YTM_DESCRIPTION_MAX = 5000; // YouTube playlist description limit
export const YTM_CREATE_MAX = 100;       // video ids sent with playlist/create; the rest go through edit_playlist
export const SETLIST_MAX_TRACKS = 1000;

export const STYLE_NAMES = Object.freeze({
  blend: 'Blend', bassSwap: 'Bass swap', filter: 'Filter sweep', echoOut: 'Echo out', cut: 'Cut',
  crossfade: 'Crossfade', restart: 'Fresh start',
});

const VIDEO_ID_RE = /^[\w-]{11}$/;
const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const str = (x, max = 300) => (typeof x === 'string' ? x.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max) : '');

/** True for a YouTube video id (11 characters of [A-Za-z0-9_-]). */
export const isVideoId = (id) => typeof id === 'string' && VIDEO_ID_RE.test(id);

/** Seconds → "MM:SS", or "H:MM:SS" from one hour on. Bad input → "00:00". */
export function formatStamp(seconds) {
  const s = finite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}

/** The YouTube video id of an entry, or null (local files, bad ids). */
export function videoIdOf(entry) {
  if (!entry) return null;
  if (isVideoId(entry.videoId)) return entry.videoId;
  const provider = String(entry.provider || '');
  if ((provider.startsWith('youtube')) && isVideoId(entry.id)) return entry.id;
  return null;
}

/**
 * Cleans a setlist (DJSession.getSetlist() or a parsed .json export) into
 * { title, startedAt, endedAt?, provider, mood, journey, elapsed, tracks: [{ n, id, provider, videoId, title, artist,
 *   album, bpm, key, energy, estimated, duration, at, played, transition }] }.
 * `at` = seconds from when the first track started (the first is always 0), `played` = seconds until the next track took over (last: until `elapsed`).
 */
export function normalizeSetlist(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const list = Array.isArray(src.tracks) ? src.tracks.slice(0, SETLIST_MAX_TRACKS) : [];
  const tracks = [];
  for (const t of list) {
    if (!t || typeof t !== 'object') continue;
    const entry = {
      n: tracks.length + 1,
      id: t.id === undefined || t.id === null ? '' : String(t.id).slice(0, 200),
      provider: str(t.provider, 40) || 'local',
      videoId: null,
      title: str(t.title) || 'Unknown title',
      artist: str(t.artist) || 'Unknown artist',
      album: str(t.album),
      bpm: finite(t.bpm) && t.bpm > 0 ? Math.round(t.bpm) : null,
      key: str(t.key, 8) || null,
      energy: finite(t.energy) ? Math.round(Math.min(1, Math.max(0, t.energy)) * 100) / 100 : null,
      estimated: t.estimated === true,
      duration: finite(t.duration) && t.duration > 0 ? Math.round(t.duration) : null,
      at: finite(t.at) && t.at > 0 ? Math.round(t.at) : 0,
      played: null,
      transition: tracks.length ? (str(t.transition, 20) || null) : null,
    };
    entry.videoId = videoIdOf({ ...t, provider: entry.provider });
    tracks.push(entry);
  }
  // Times count from the first track (00:00), as YouTube chapters need: shift a list whose first track starts later.
  const base = tracks.length ? tracks[0].at : 0;
  if (base > 0) for (const t of tracks) t.at = Math.max(0, t.at - base);
  const total = finite(src.elapsed) ? src.elapsed : src.durationS; // durationS: a .json export read back
  const elapsed = finite(total) && total - base > 0 ? Math.round(total - base) : null;
  for (let i = 0; i < tracks.length; i++) {
    const next = tracks[i + 1];
    const end = next ? next.at : elapsed;
    tracks[i].played = finite(end) && end >= tracks[i].at ? end - tracks[i].at : null;
  }
  const mood = src.mood && typeof src.mood === 'object' ? src.mood : {};
  const journey = typeof src.journey === 'object' && src.journey ? src.journey.label : src.journey;
  return {
    [NORMALIZED]: true,
    title: str(src.title, YTM_TITLE_MAX) || null,
    startedAt: finite(src.startedAt) ? src.startedAt
      : typeof src.startedAt === 'string' && finite(Date.parse(src.startedAt)) ? Date.parse(src.startedAt) : null,
    provider: str(src.provider, 40) || (tracks[0]?.provider ?? null),
    mood: { id: str(mood.id, 40) || null, label: str(mood.label, 80) || null, ...(str(mood.text, 500) ? { text: str(mood.text, 500) } : {}) },
    journey: str(journey, 80) || null,
    elapsed,
    tracks,
  };
}

const NORMALIZED = Symbol('normalized setlist');
const toSet = (s) => (s && s[NORMALIZED] ? s : normalizeSetlist(s));

/** "(126 BPM, 8A)" or "" when neither is known. */
function metaText(t) {
  const parts = [];
  if (t.bpm) parts.push(`${t.bpm} BPM`);
  if (t.key) parts.push(t.key);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

/** Human name of a transition style ("Bass swap"), or the raw style. */
export const styleName = (style) => (style ? STYLE_NAMES[style] || String(style) : '');

/**
 * One line: "01. Artist - Title (126 BPM, 8A) 00:00", plus " [Bass swap]" (how it was mixed in) from the second
 * track on. `width` = digits of the track number (at least 2).
 */
export function formatLine(t, { width = 2, transitions = true } = {}) {
  const num = String(t.n).padStart(Math.max(2, width), '0');
  const how = transitions && t.transition ? ` [${styleName(t.transition)}]` : '';
  return `${num}. ${t.artist} - ${t.title}${metaText(t)} ${formatStamp(t.at)}${how}`;
}

/** A readable date for titles: "4 Dec 2026" (UTC-free: uses the local clock of the machine). */
export function shortDate(ms) {
  if (!finite(ms)) return '';
  const d = new Date(ms);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
}

/** "SONARA set · Club · 4 Dec 2026" (≤ 150 characters). */
export function setTitle(setlist) {
  const s = toSet(setlist);
  if (s.title) return s.title;
  const mood = s.mood.id === 'custom' ? (s.mood.text || s.journey || 'Custom') : (s.mood.label || s.journey || '');
  const parts = ['SONARA set', str(mood, 60), shortDate(s.startedAt)].filter(Boolean);
  return parts.join(' · ').slice(0, YTM_TITLE_MAX);
}

/** The whole tracklist as text: a title line, then one formatLine line per track. */
export function toText(setlist, { header = true, transitions = true } = {}) {
  const s = toSet(setlist);
  const width = String(s.tracks.length).length;
  const lines = s.tracks.map((t) => formatLine(t, { width, transitions }));
  if (header) lines.unshift(setTitle(s), '');
  return `${lines.join('\n')}\n`;
}

/**
 * Extended M3U (UTF-8). `locations` maps a track id to a file path or URL (local files: the absolute path from the
 * server's /api/setlist/paths). YouTube tracks without a location get their music.youtube.com watch URL. Tracks
 * with no location at all are left out (reported in `skipped`). → { text, count, skipped }
 */
export function toM3u8(setlist, { locations = {} } = {}) {
  const s = toSet(setlist);
  const out = ['#EXTM3U', `#PLAYLIST:${oneLine(setTitle(s))}`];
  let count = 0;
  let skipped = 0;
  for (const t of s.tracks) {
    const given = locations instanceof Map ? locations.get(t.id) : locations?.[t.id];
    const loc = typeof given === 'string' && given ? given : t.videoId ? `https://music.youtube.com/watch?v=${t.videoId}` : null;
    if (!loc) { skipped++; continue; }
    out.push(`#EXTINF:${t.duration ?? -1},${oneLine(`${t.artist} - ${t.title}`)}`, oneLine(loc));
    count++;
  }
  return { text: `${out.join('\n')}\n`, count, skipped };
}

const oneLine = (x) => String(x).replace(/[\r\n]+/g, ' ');

/** The .json export (stable, documented shape: { format, version, title, startedAt (ISO), ..., tracks }). */
export function toJson(setlist) {
  const s = toSet(setlist);
  return {
    format: SETLIST_FORMAT,
    version: SETLIST_VERSION,
    title: setTitle(s),
    startedAt: finite(s.startedAt) ? new Date(s.startedAt).toISOString() : null,
    durationS: s.elapsed,
    provider: s.provider,
    mood: s.mood,
    journey: s.journey,
    tracks: s.tracks.map((t) => ({
      n: t.n, at: t.at, stamp: formatStamp(t.at), played: t.played, transition: t.transition,
      artist: t.artist, title: t.title, album: t.album || null, bpm: t.bpm, key: t.key, energy: t.energy,
      estimated: t.estimated, duration: t.duration, provider: t.provider, id: t.id, videoId: t.videoId,
    })),
  };
}

/** YouTube video ids of the set in play order, duplicates (replays) removed. */
export function youtubeVideoIds(setlist) {
  const seen = new Set();
  const ids = [];
  for (const t of toSet(setlist).tracks) {
    if (t.videoId && !seen.has(t.videoId)) { seen.add(t.videoId); ids.push(t.videoId); }
  }
  return ids;
}

/**
 * "Open as YouTube playlist" links: https://www.youtube.com/watch_videos?video_ids=a,b,c makes an anonymous,
 * temporary playlist (YouTube redirects to watch?v=a&list=TLGG…). It takes at most 50 ids, so a longer set gets one
 * link per 50. → [{ url, from, to, count }] (from/to: 1-based positions among the video ids)
 */
export function watchVideosLinks(ids, { max = WATCH_VIDEOS_MAX } = {}) {
  const list = (Array.isArray(ids) ? ids : []).filter(isVideoId);
  const size = Math.max(1, Math.min(WATCH_VIDEOS_MAX, Math.floor(max) || WATCH_VIDEOS_MAX));
  const links = [];
  for (let i = 0; i < list.length; i += size) {
    const part = list.slice(i, i + size);
    links.push({ url: `${WATCH_VIDEOS_BASE}${part.join(',')}`, from: i + 1, to: i + part.length, count: part.length });
  }
  return links;
}

/** Safe download name: "sonara-set-2026-12-04-2130.txt". */
export function setlistFilename(setlist, ext = 'txt') {
  const s = toSet(setlist);
  const d = finite(s.startedAt) ? new Date(s.startedAt) : null;
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = d ? `-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}` : '';
  const safeExt = String(ext).replace(/[^a-z0-9]/gi, '').toLowerCase() || 'txt';
  return `sonara-set${stamp}.${safeExt}`;
}

/** Playlist description for YouTube Music: the text tracklist (no angle brackets, ≤ 5000 characters). */
export function ytmDescription(setlist) {
  const s = toSet(setlist);
  const text = `Mixed by SONARA, the autonomous AI DJ.\n\n${toText(s, { header: false })}`.replace(/[<>]/g, '');
  return text.length > YTM_DESCRIPTION_MAX ? `${text.slice(0, YTM_DESCRIPTION_MAX - 1)}…` : text;
}

/**
 * Body of YouTube Music's internal POST /youtubei/v1/playlist/create (the context is added by the InnerTube client):
 * { title, description, privacyStatus: 'PRIVATE', videoIds }. Always PRIVATE. Only the first YTM_CREATE_MAX ids go
 * here; see ytmAddVideosBody for the rest.
 */
export function ytmCreatePlaylistBody({ title, description = '', videoIds = [] } = {}) {
  const t = str(title, YTM_TITLE_MAX).replace(/[<>]/g, '') || 'SONARA set';
  const body = {
    title: t,
    description: String(description || '').replace(/[<>]/g, '').slice(0, YTM_DESCRIPTION_MAX),
    privacyStatus: 'PRIVATE',
  };
  const ids = (Array.isArray(videoIds) ? videoIds : []).filter(isVideoId).slice(0, YTM_CREATE_MAX);
  if (ids.length) body.videoIds = ids;
  return body;
}

/** Body of POST /youtubei/v1/browse/edit_playlist adding videos in order (ids are already de-duplicated). */
export function ytmAddVideosBody(playlistId, videoIds) {
  return {
    playlistId: String(playlistId).replace(/^VL/, ''),
    actions: (Array.isArray(videoIds) ? videoIds : []).filter(isVideoId).map((id) => ({ action: 'ACTION_ADD_VIDEO', addedVideoId: id })),
  };
}
