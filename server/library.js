// Local music library: recursive scan, tag reading, track lookup by id, artwork, analysis merge.
// Files are only ever reached through an id → path map built by the scan, never from a
// client-supplied path, so the track and artwork routes can't escape the music folder.

import { createHash } from 'node:crypto';
import { open, readdir, readFile, rename, stat, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { keyNameToCamelot, parseCamelot } from '../src/engine/camelot.js';
import { createAnalysisStore, trackFieldsFromAnalysis } from './analysis-store.js';
import { flacMetadataEnd, id3TagSize, mp3Duration, parseFlac, parseId3, wavDuration } from './tags.js';

export const AUDIO_TYPES = {
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.opus': 'audio/ogg; codecs=opus',
};
const COVER_NAMES = ['cover.jpg', 'folder.jpg', 'front.jpg', 'album.jpg', 'cover.jpeg', 'folder.jpeg', 'cover.png', 'folder.png', 'front.png'];
const IMAGE_TYPES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png' };
const HEAD_BYTES = 64 * 1024;
const MAX_TAG_BYTES = 20 * 1024 * 1024;
const MAX_FILES = 100_000;
const SCAN_CONCURRENCY = 8;
const CACHE_VERSION = 1;
// Folder names that say nothing about the music's genre.
const NON_GENRE_FOLDER = /^(music|my music|musik|downloads?|mp3s?|songs|tracks|audio|various( artists)?|unknown.*|singles|(cd|disc|disk)\s*\d+|\d{4})$/i;

// Drop folder: audio files put into "<music folder>/SONARA Inbox" get a clean file name and move to
// "<music folder>/Added" on the next scan (checked every INBOX_POLL_MS too).
export const INBOX_DIR = 'SONARA Inbox';
export const ADDED_DIR = 'Added';
const INBOX_POLL_MS = 60_000;
const INBOX_SETTLE_MS = 30_000; // a file must be unchanged this long before it is moved
const SITE_PREFIX = /^\s*(?:[\w-]+\.(?:com|net|org|io|cc|to|is|me|biz|info|app|cloud|top|xyz)|savemp3|y2mate|ytmp3)\s*[-_–—:|]+\s*/i;
const NOISE = /\s*[([](?:official(?:\s+(?:music|lyric|hd))?\s*(?:video|audio|visuali[sz]er)?|lyrics?(?:\s+video)?|audio|video|hd|hq|4k|visuali[sz]er|mv|\d{2,3}\s*kbps|free download|explicit|clean)[)\]]/gi;

/** "savemp3.net - Wham! - Last Christmas (Official Video) [128 kbps]" → "Wham! - Last Christmas". */
export function cleanSongName(base) {
  let out = String(base || '').replace(/_/g, ' ');
  for (let i = 0; i < 3; i++) out = out.replace(SITE_PREFIX, '');
  out = out.replace(NOISE, '').replace(NOISE, '');
  out = out.replace(/[<>:"/\|?*\u0000-\u001f]/g, '').replace(/\s+/g, ' ').replace(/^[\s\-–—.]+|[\s\-–—.]+$/g, '');
  return out || 'Untitled';
}

export function trackId(relPath) {
  return createHash('sha1').update(relPath.split(path.sep).join('/')).digest('hex').slice(0, 16);
}

/** "Am", "A minor", "C#maj", "Dbm", "8A" → Camelot code, or null. */
export function normalizeKey(value) {
  if (!value) return null;
  const raw = String(value).trim();
  const camelot = parseCamelot(raw);
  if (camelot) return `${camelot.number}${camelot.letter}`;
  const compact = raw.replace(/\s+/g, '').replace(/major$|maj$/i, '').replace(/minor$|min$/i, 'm');
  const m = /^([A-Ga-g])([#b♯♭]?)(m?)$/.exec(compact);
  if (!m) return null;
  const accidental = m[2] === '♯' ? '#' : m[2] === '♭' ? 'b' : m[2];
  try {
    return keyNameToCamelot(`${m[1].toUpperCase()}${accidental}${m[3]}`);
  } catch {
    return null;
  }
}

/**
 * Title/artist/album guessed from the path: "Artist - Title.mp3", "01 - Title.mp3",
 * ".../Artist/Album/03 Title.mp3".
 */
export function metadataFromPath(relPath) {
  const parts = relPath.split(/[\\/]/);
  const base = parts[parts.length - 1].replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
  const withoutNumber = base.replace(/^\d{1,3}\s*[-.)]?\s+/, '').trim() || base;
  const dash = withoutNumber.split(/\s+[-–—]\s+/);
  // Only an Artist/Album/file layout makes the parent folder an album; a single folder level
  // is more often a genre or playlist folder (see folderGenre).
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

/** Genre tags from the parent folder name, when it plausibly is one. */
export function folderGenre(relPath, meta) {
  const parts = relPath.split(/[\\/]/);
  if (parts.length < 2) return [];
  const folder = parts[parts.length - 2].trim();
  const lower = folder.toLowerCase();
  if (!folder || NON_GENRE_FOLDER.test(folder)) return [];
  if (lower === meta.album?.toLowerCase() || lower === meta.artist?.toLowerCase()) return [];
  if (folder.split(/\s+/).length > 3) return [];
  return [lower];
}

async function readRange(handle, position, length) {
  const buf = Buffer.alloc(length);
  const { bytesRead } = await handle.read(buf, 0, length, position);
  return buf.subarray(0, bytesRead);
}

/** Reads tags and duration of one file. → { tags, duration, hasPicture } */
export async function readFileMetadata(file, size) {
  const ext = path.extname(file).toLowerCase();
  const handle = await open(file, 'r');
  try {
    let head = await readRange(handle, 0, Math.min(size, HEAD_BYTES));
    if (ext === '.flac' && head.toString('latin1', 0, 4) === 'fLaC') {
      const end = flacMetadataEnd(head);
      if (end === null || end > head.length) head = await readRange(handle, 0, Math.min(size, MAX_TAG_BYTES));
      const flac = parseFlac(head);
      return { tags: flac, duration: flac?.duration ?? null, hasPicture: !!flac?.picture };
    }
    const tagSize = id3TagSize(head);
    let tags = null;
    if (tagSize) {
      const tagBuf = tagSize > head.length ? await readRange(handle, 0, Math.min(tagSize, MAX_TAG_BYTES)) : head;
      tags = parseId3(tagBuf);
    }
    let duration = null;
    if (ext === '.mp3') {
      const audio = await readRange(handle, tagSize, Math.min(HEAD_BYTES, Math.max(0, size - tagSize)));
      duration = mp3Duration(audio, 0, size - tagSize);
    } else if (ext === '.wav') {
      duration = wavDuration(head, size);
    }
    return { tags, duration, hasPicture: !!tags?.picture };
  } finally {
    await handle.close();
  }
}

/** Embedded picture of a file, or null. */
async function readEmbeddedPicture(file) {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const head = await readRange(handle, 0, Math.min(size, HEAD_BYTES));
    if (head.toString('latin1', 0, 4) === 'fLaC') {
      const end = flacMetadataEnd(head) ?? MAX_TAG_BYTES;
      const buf = end > head.length ? await readRange(handle, 0, Math.min(end, size, MAX_TAG_BYTES)) : head;
      return parseFlac(buf)?.picture ?? null;
    }
    const tagSize = id3TagSize(head);
    if (!tagSize) return null;
    const buf = tagSize > head.length ? await readRange(handle, 0, Math.min(tagSize, MAX_TAG_BYTES)) : head;
    return parseId3(buf)?.picture ?? null;
  } finally {
    await handle.close();
  }
}

/** Runs `fn` over items with at most `limit` in flight. */
async function mapPool(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

/** Recursively lists audio files (skipping hidden folders and symlinks) plus per-folder cover images. */
async function walk(root) {
  const files = [];
  const covers = new Map(); // dir → cover file path
  const stack = [root];
  while (stack.length && files.length < MAX_FILES) {
    const dir = stack.pop();
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const lowerNames = new Map(entries.filter((e) => e.isFile()).map((e) => [e.name.toLowerCase(), e.name]));
    const cover = COVER_NAMES.find((n) => lowerNames.has(n));
    if (cover) covers.set(dir, path.join(dir, lowerNames.get(cover)));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!(dir === root && entry.name === INBOX_DIR)) stack.push(full); }
      else if (entry.isFile() && AUDIO_TYPES[path.extname(entry.name).toLowerCase()]) files.push(full);
    }
  }
  return { files, covers };
}

export function createLibrary({ dataDir, musicDir = null, log = () => {} }) {
  const analysis = createAnalysisStore({ dataDir });
  const cacheFile = path.join(dataDir, 'library-cache.json');
  let root = musicDir ? path.resolve(musicDir) : null;
  let entries = new Map(); // id → { track, file, mime, embeddedArt, coverFile }
  // Files SONARA made itself (Remix Studio assets under the data folder): id → { track, file, mime, artworkOf }.
  // Listed and streamed like scanned tracks, never written into the music folder, kept across rescans.
  const virtuals = new Map();
  let scanning = null;
  const scanListeners = new Set(); // called after every finished scan (Remix Studio re-checks its sources)
  let fileCache = {}; // relPath → { size, mtimeMs, meta }
  const artCache = new Map(); // small LRU of artwork buffers

  async function loadCache() {
    try {
      const data = JSON.parse(await readFile(cacheFile, 'utf8'));
      if (data.version === CACHE_VERSION && data.root === root) fileCache = data.files || {};
    } catch {
      fileCache = {};
    }
  }

  async function saveCache() {
    await mkdir(dataDir, { recursive: true });
    const tmp = `${cacheFile}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ version: CACHE_VERSION, root, files: fileCache }));
    await rename(tmp, cacheFile);
  }

  async function describe(file) {
    const relPath = path.relative(root, file);
    const info = await stat(file);
    const cached = fileCache[relPath];
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return { relPath, meta: cached.meta };
    let meta;
    try {
      const { tags, duration, hasPicture } = await readFileMetadata(file, info.size);
      meta = { tags: tags && { ...tags, picture: undefined }, duration, hasPicture };
    } catch (err) {
      log('warn', `Could not read tags of ${relPath}: ${err.message}`);
      meta = { tags: null, duration: null, hasPicture: false };
    }
    fileCache[relPath] = { size: info.size, mtimeMs: info.mtimeMs, meta };
    return { relPath, meta };
  }

  function buildTrack(relPath, meta, coverFile) {
    const id = trackId(relPath);
    const fromPath = metadataFromPath(relPath);
    const tags = meta.tags || {};
    const base = {
      title: tags.title || fromPath.title,
      artist: tags.artist || fromPath.artist || 'Unknown artist',
      album: tags.album || fromPath.album || '',
    };
    const genres = [...new Set([...(tags.genres || []), ...folderGenre(relPath, base)])];
    return {
      id,
      provider: 'local',
      ...base,
      duration: meta.duration ? Math.round(meta.duration * 100) / 100 : null,
      artwork: meta.hasPicture || coverFile ? `/api/artwork/${id}` : null,
      genres,
      bpm: tags.bpm ?? null,
      key: normalizeKey(tags.key),
      energy: null,
      danceability: null,
      popularity: null,
      estimated: false,
      analyzed: false,
      structure: null,
    };
  }

  async function runScan() {
    if (!root) {
      entries = new Map();
      return;
    }
    const started = Date.now();
    await sortInbox().catch((err) => log('warn', `Inbox: ${err.message}`));
    await loadCache();
    const { files, covers } = await walk(root);
    const next = new Map();
    const seen = new Set();
    await mapPool(files, SCAN_CONCURRENCY, async (file) => {
      try {
        const { relPath, meta } = await describe(file);
        seen.add(relPath);
        const coverFile = covers.get(path.dirname(file)) || null;
        const track = buildTrack(relPath, meta, coverFile);
        next.set(track.id, { track, file, mime: AUDIO_TYPES[path.extname(file).toLowerCase()], embeddedArt: meta.hasPicture, coverFile });
      } catch (err) {
        log('warn', `Skipped a file during scan: ${err.message}`);
      }
    });
    for (const rel of Object.keys(fileCache)) if (!seen.has(rel)) delete fileCache[rel];
    entries = next;
    artCache.clear();
    await saveCache().catch((err) => log('warn', `Could not save library cache: ${err.message}`));
    log('info', `Library: ${entries.size} tracks in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    for (const fn of scanListeners) {
      try {
        Promise.resolve(fn()).catch((err) => log('warn', `After-scan task failed: ${err.message}`));
      } catch (err) {
        log('warn', `After-scan task failed: ${err.message}`);
      }
    }
  }

  /** Moves the audio files of the inbox folder to Added/ with clean names; returns how many moved. */
  async function sortInbox() {
    if (!root) return 0;
    const inbox = path.join(root, INBOX_DIR);
    const added = path.join(root, ADDED_DIR);
    await mkdir(inbox, { recursive: true });
    let names;
    try { names = await readdir(inbox, { withFileTypes: true }); } catch { return 0; }
    let moved = 0;
    const lower = new Set(names.map((e) => e.name.toLowerCase()));
    const partial = (n) => ['.part', '.crdownload', '.tmp', '.download'].some((x) => lower.has(`${n.toLowerCase()}${x}`));
    for (const entry of names) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!entry.isFile() || !AUDIO_TYPES[ext] || entry.name.startsWith('.')) continue;
      // Still downloading or copying: empty, changed in the last 30 s, or a .part / .crdownload next to it.
      if (partial(entry.name)) continue;
      let info;
      try { info = await stat(path.join(inbox, entry.name)); } catch { continue; }
      if (info.size === 0 || Date.now() - info.mtimeMs < INBOX_SETTLE_MS) continue;
      await mkdir(added, { recursive: true });
      const clean = cleanSongName(entry.name.slice(0, -ext.length));
      let target = path.join(added, `${clean}${ext}`);
      let free = false;
      for (let n = 2; n < 1000 && !free; n++) {
        try { await stat(target); } catch { free = true; break; } // free name
        target = path.join(added, `${clean} (${n})${ext}`);
      }
      if (!free) { try { await stat(target); continue; } catch { /* free */ } }
      try {
        await rename(path.join(inbox, entry.name), target);
        moved++;
      } catch (err) {
        log('warn', `Inbox: could not move ${entry.name}: ${err.message}`); // still downloading or locked: next time
      }
    }
    if (moved) log('info', `Inbox: ${moved} file(s) added to ${ADDED_DIR}`);
    return moved;
  }

  async function inboxHasFiles() {
    if (!root) return false;
    try {
      const names = await readdir(path.join(root, INBOX_DIR));
      return names.some((n) => !n.startsWith('.') && AUDIO_TYPES[path.extname(n).toLowerCase()]);
    } catch {
      return false;
    }
  }
  const inboxTimer = setInterval(() => {
    if (scanning) return;
    inboxHasFiles().then((yes) => { if (yes) scan(); }).catch(() => {});
  }, INBOX_POLL_MS);
  inboxTimer.unref?.();

  /** Starts (or joins) a scan. */
  function scan() {
    if (!scanning) {
      scanning = runScan().finally(() => { scanning = null; });
    }
    return scanning;
  }

  async function setMusicDir(dir) {
    const resolved = path.resolve(dir);
    const info = await stat(resolved);
    if (!info.isDirectory()) throw new Error('Not a directory');
    if (scanning) await scanning;
    root = resolved;
    fileCache = {};
    await scan();
  }

  function mergedTrack(entry) {
    const a = analysis.get(entry.track.id);
    return a ? { ...entry.track, ...trackFieldsFromAnalysis(a) } : entry.track;
  }

  async function getArtwork(id) {
    const virtual = virtuals.get(id);
    if (virtual) return virtual.artworkOf && entries.has(virtual.artworkOf) ? getArtwork(virtual.artworkOf) : null;
    const entry = entries.get(id);
    if (!entry) return null;
    if (artCache.has(id)) return artCache.get(id);
    let art = null;
    if (entry.embeddedArt) art = await readEmbeddedPicture(entry.file).catch(() => null);
    if (!art && entry.coverFile) {
      const mime = IMAGE_TYPES[path.extname(entry.coverFile).toLowerCase()];
      art = mime ? { mime, data: await readFile(entry.coverFile) } : null;
    }
    if (art) {
      artCache.set(id, art);
      if (artCache.size > 32) artCache.delete(artCache.keys().next().value);
    }
    return art;
  }

  return {
    analysis,
    /** Loads the analysis cache; call once before serving. */
    init: () => analysis.load(),
    scan,
    /** fn() runs after every finished scan (not awaited). → an unsubscribe function. */
    onScan(fn) {
      scanListeners.add(fn);
      return () => scanListeners.delete(fn);
    },
    setMusicDir,
    get musicDir() { return root; },
    get scanning() { return scanning !== null; },
    get size() { return entries.size; },
    tracks: () => [...entries.values(), ...virtuals.values()].map(mergedTrack),
    getTrack: (id) => {
      const entry = entries.get(id) ?? virtuals.get(id);
      return entry ? mergedTrack(entry) : null;
    },
    /** { file, mime } for streaming, or null. */
    getFile: (id) => {
      const entry = entries.get(id) ?? virtuals.get(id);
      return entry ? { file: entry.file, mime: entry.mime } : null;
    },
    /** True for a scanned file in the music folder (not a virtual entry). */
    isScanned: (id) => entries.has(id),
    getArtwork,
    /**
     * Lists a file SONARA made (a Remix Studio asset) as a track: `track` is its Track (id included), `file` an
     * absolute path under the data folder, `artworkOf` the library track whose cover it shows. Replaces an earlier one.
     */
    registerVirtual(id, { file, mime, track, artworkOf = null }) {
      if (entries.has(id)) throw new Error('A library track already has this id');
      virtuals.set(id, { track: { ...track, id }, file, mime, artworkOf });
    },
    unregisterVirtual: (id) => virtuals.delete(id),
    get virtualCount() { return virtuals.size; },
  };
}
