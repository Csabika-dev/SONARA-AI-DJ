// SONARA on the phone: the music library logic (pure JavaScript, no React Native imports, tested with node:test).
// The phone version of server/library.js + server/analysis-store.js: which files count as music, track ids, title /
// artist / genre guesses from the path and the tags, and the track fields an analysis adds. The file system glue
// (Storage Access Framework, copies in the cache) lives in ./phoneFiles.js.

/** Audio files SONARA lists (the same extensions as the desktop library, server/library.js AUDIO_TYPES). */
export const AUDIO_EXTENSIONS = Object.freeze(['mp3', 'flac', 'wav', 'ogg', 'm4a', 'aac', 'opus']);
export const MAX_FILES = 20_000; // a phone folder bigger than this is listed up to here
export const MAX_DEPTH = 8; // folders deeper than this are not walked
// Folder names that say nothing about the music's genre (server/library.js NON_GENRE_FOLDER).
const NON_GENRE_FOLDER = /^(music|my music|musik|zene|zenék|downloads?|letöltések|mp3s?|songs|tracks|audio|various( artists)?|unknown.*|singles|(cd|disc|disk)\s*\d+|\d{4})$/i;
export const TRACK_ID_RE = /^[0-9a-f]{16}$/;

/** "Song.FLAC" -> 'flac', "notes.txt" -> null, ".hidden.mp3" -> null (hidden files and partial downloads skipped). */
export function audioExtension(name) {
  if (typeof name !== 'string' || !name || name.startsWith('.')) return null;
  const m = /\.([A-Za-z0-9]{2,5})$/.exec(name);
  if (!m) return null;
  const ext = m[1].toLowerCase();
  return AUDIO_EXTENSIONS.includes(ext) ? ext : null;
}

/**
 * Stable 16-hex-digit id of a path inside the music folder (two 32-bit FNV-1a style hashes with different seeds).
 * Same path -> same id across rescans, so stored analyses stay attached to their file.
 */
export function trackIdFor(relPath) {
  const s = String(relPath).split('\\').join('/');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193 ^ 0x5bd1e995;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ c, 0x5bd1e995);
    h2 ^= h2 >>> 15;
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 0x85ebca6b) ^ Math.imul(h2 ^ (h2 >>> 13), 0xc2b2ae35);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 0x85ebca6b) ^ Math.imul(h1 ^ (h1 >>> 13), 0xc2b2ae35);
  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

/** Title/artist/album guessed from the path: "Artist - Title.mp3", "01 - Title.mp3", ".../Artist/Album/03 Title.mp3". */
export function metadataFromPath(relPath) {
  const parts = String(relPath).split(/[\\/]/);
  const base = parts[parts.length - 1].replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
  const withoutNumber = base.replace(/^\d{1,3}\s*[-.)]?\s+/, '').trim() || base;
  const dash = withoutNumber.split(/\s+[-–—]\s+/);
  const album = parts.length >= 3 ? parts[parts.length - 2] : null;
  let artist = null;
  let title = withoutNumber;
  if (dash.length >= 2) {
    artist = dash[0].trim();
    title = dash.slice(1).join(' - ').trim();
  } else if (parts.length >= 3) {
    artist = parts[parts.length - 3];
  }
  return { title, artist, album };
}

/** Genre tag from the parent folder name, when it plausibly is one ("Techno/track.mp3" -> ['techno']). */
export function folderGenre(relPath, meta = {}) {
  const parts = String(relPath).split(/[\\/]/);
  if (parts.length < 2) return [];
  const folder = parts[parts.length - 2].trim();
  const lower = folder.toLowerCase();
  if (!folder || NON_GENRE_FOLDER.test(folder)) return [];
  if (lower === meta.album?.toLowerCase() || lower === meta.artist?.toLowerCase()) return [];
  if (folder.split(/\s+/).length > 3) return [];
  return [lower];
}

/**
 * One library entry, shaped like the desktop's GET /api/library tracks (server/library.js buildTrack), from a
 * scanned file { relPath, ext, size, mtime, tags?, duration? } and its stored analysis fields (or null).
 */
export function buildTrack(file, fields = null) {
  const id = trackIdFor(file.relPath);
  const fromPath = metadataFromPath(file.relPath);
  const tags = file.tags || {};
  const base = {
    title: tags.title || fromPath.title || 'Unknown title',
    artist: tags.artist || fromPath.artist || 'Unknown artist',
    album: tags.album || fromPath.album || '',
  };
  const genres = [...new Set([...(Array.isArray(tags.genres) ? tags.genres : []), ...folderGenre(file.relPath, base)])];
  const track = {
    id,
    provider: 'local',
    ...base,
    duration: Number.isFinite(file.duration) && file.duration > 0 ? Math.round(file.duration * 100) / 100 : null,
    artwork: null,
    genres,
    bpm: Number.isFinite(tags.bpm) && tags.bpm > 0 ? tags.bpm : null,
    key: typeof tags.key === 'string' && tags.key ? tags.key : null, // normalised by src/providers/common.js
    energy: null,
    danceability: null,
    popularity: null,
    estimated: false,
    analyzed: false,
    structure: null,
    ext: file.ext,
  };
  return fields ? { ...track, ...fields } : track;
}

const fin = (v) => Number.isFinite(v);

/**
 * Track fields derived from a stored analysis (the phone copy of server/analysis-store.js trackFieldsFromAnalysis):
 * small enough to list the whole library over the bridge (no waveform).
 */
export function trackFieldsFromAnalysis(a) {
  if (!a || typeof a !== 'object' || !fin(a.duration)) return null;
  const s = a.structure || null;
  return {
    duration: a.duration,
    bpm: a.bpm ?? null,
    key: a.key?.camelot ?? null,
    energy: a.energy ?? null,
    danceability: a.danceability ?? null,
    structure: s && {
      beatOffset: a.beatOffset ?? 0,
      ...(a.beatInterval > 0 ? { beatInterval: a.beatInterval } : {}),
      introEnd: s.introEnd ?? null,
      outroStart: s.outroStart ?? null,
      drops: s.drops ?? [],
      breakdowns: s.breakdowns ?? [],
      phraseBeats: s.phraseBeats ?? 32,
      sections: s.sections ?? [],
    },
    meter: a.meter?.beats ?? 4,
    meterConfidence: a.meter?.confidence ?? null,
    sectionLabels: a.sectionLabels ?? [],
    vocalRegions: a.vocalRegions ?? null,
    analysisVersion: Number.isInteger(a.version) && a.version > 0 ? a.version : 1,
    estimated: false,
    analyzed: true,
  };
}

export const MAX_ANALYSIS_CHARS = 256 * 1024;

/**
 * Light check of an analysis body before it is stored (the desktop validates the full shape with zod; the phone
 * keeps the essentials and a size cap). -> { ok: true, value } | { ok: false, error }
 */
export function checkAnalysis(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Invalid analysis: not an object' };
  if (!fin(body.duration) || body.duration <= 0 || body.duration > 24 * 3600) return { ok: false, error: 'Invalid analysis: duration' };
  if (body.bpm != null && (!fin(body.bpm) || body.bpm < 20 || body.bpm > 400)) return { ok: false, error: 'Invalid analysis: bpm' };
  let text;
  try {
    text = JSON.stringify(body);
  } catch {
    return { ok: false, error: 'Invalid analysis: not JSON' };
  }
  if (text.length > MAX_ANALYSIS_CHARS) return { ok: false, error: 'Invalid analysis: too large' };
  return { ok: true, value: JSON.parse(text) };
}

const yieldNow = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * Walks the picked folder. Pure over two injected functions so it runs in Node tests and on the phone:
 *   listDir(uri) -> Promise<[{ name, uri, isDirectory, size?, mtime? }]>
 *   readTags(entry, ext) -> Promise<{ tags, duration } | null>   (cheap: the file's first bytes; may be omitted)
 * previous: Map relPath -> earlier file record; unchanged files (same size and mtime) keep their tags without a read.
 * onProgress({ found, dirs }) is called now and then. Returns { files: [{ relPath, uri, ext, size, mtime, tags,
 * duration }], truncated }. Unreadable folders are skipped.
 */
export async function scanFolder({ rootUri, listDir, readTags = null, previous = new Map(), onProgress = () => {}, signal = null, maxFiles = MAX_FILES, maxDepth = MAX_DEPTH }) {
  const files = [];
  let dirs = 0;
  let truncated = false;
  const queue = [{ uri: rootUri, rel: '', depth: 0 }];
  while (queue.length) {
    if (signal?.aborted) throw Object.assign(new Error('Scan cancelled'), { code: 'ABORTED' });
    const dir = queue.shift();
    let entries;
    try {
      entries = await listDir(dir.uri);
    } catch {
      continue; // a folder we may not read: skip it
    }
    dirs += 1;
    const sorted = [...(Array.isArray(entries) ? entries : [])].sort((a, b) => String(a.name).localeCompare(String(b.name)));
    for (const e of sorted) {
      if (!e || typeof e.name !== 'string' || !e.name || e.name.startsWith('.')) continue;
      const rel = dir.rel ? `${dir.rel}/${e.name}` : e.name;
      if (e.isDirectory) {
        if (dir.depth + 1 <= maxDepth) queue.push({ uri: e.uri, rel, depth: dir.depth + 1 });
        continue;
      }
      const ext = audioExtension(e.name);
      if (!ext) continue;
      if (files.length >= maxFiles) {
        truncated = true;
        break;
      }
      const size = fin(e.size) ? e.size : null;
      const mtime = fin(e.mtime) ? e.mtime : null;
      const before = previous.get(rel);
      let tags = null;
      let duration = null;
      if (before && before.size === size && before.mtime === mtime && before.uri === e.uri) {
        tags = before.tags ?? null;
        duration = before.duration ?? null;
      } else if (readTags) {
        try {
          const read = await readTags(e, ext);
          tags = read?.tags ?? null;
          duration = read?.duration ?? null;
        } catch {
          /* unreadable tags: the path gives title and artist */
        }
      }
      files.push({ relPath: rel, uri: e.uri, ext, size, mtime, tags, duration });
    }
    if (truncated) break;
    onProgress({ found: files.length, dirs });
    if (dirs % 8 === 0) await yieldNow(); // keep the UI responsive on big trees
  }
  return { files, truncated };
}

/** Text search over the library (Library screen filter): every word must appear in title, artist, album or genres. */
export function filterTracks(tracks, query) {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return tracks;
  return tracks.filter((t) => {
    const hay = `${t.title} ${t.artist} ${t.album || ''} ${(t.genres || []).join(' ')}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

/** { total, analysed } of a library list. */
export function libraryCounts(tracks) {
  const list = Array.isArray(tracks) ? tracks : [];
  return { total: list.length, analysed: list.filter((t) => t && t.analyzed === true).length };
}

/**
 * Display name of a Storage Access Framework uri's last path part:
 * 'content://…/tree/primary%3AMusic%2FTechno' -> 'Techno', 'content://…/document/primary%3AMusic%2Fa.mp3' -> 'a.mp3'.
 */
export function nameFromUri(uri) {
  let s = String(uri || '').replace(/\/+$/, '');
  s = s.slice(s.lastIndexOf('/') + 1);
  try {
    s = decodeURIComponent(s);
  } catch {
    /* keep it encoded */
  }
  const parts = s.split(/[/:]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}
