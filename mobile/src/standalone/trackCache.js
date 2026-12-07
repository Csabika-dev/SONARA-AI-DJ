// SONARA on the phone: how music files reach the engine page. Files picked with the Storage Access Framework have
// content:// addresses the WebView can not stream reliably, and pushing audio bytes through the postMessage bridge
// would copy a 10-minute FLAC (40-80 MB) through JavaScript strings several times. Instead the native side copies
// the file into the app's cache (a streaming copy in native code: no JavaScript memory) and the page loads it from
// file:// like any media URL. The <audio> element then streams it from disk, and the analyzer reads it once.
//
// Copies are kept for the decks (the last MAX_PLAY_FILES played or prepared tracks) and deleted after an analysis
// has read them. Pure JavaScript: the file operations are injected (expo-file-system on the phone, a fake in tests).

export const MAX_PLAY_FILES = 4; // two decks, the prepared next track and one spare

/**
 * createTrackCache({ dir, files, lookup, maxPlayFiles })
 *  - dir:    'file:///…/cache/sonara-tracks/' (ends with '/')
 *  - files:  { exists(uri) -> bool, copy(fromUri, toUri) -> Promise, remove(uri) -> void, ensureDir(uri) -> void }
 *  - lookup: (id) -> { uri, ext } of a library track, or null
 * -> { prepare(id, purpose: 'play'|'analysis') -> Promise<{ url }>, release(id), urlFor(id), clear(), held() }
 */
export function createTrackCache({ dir, files, lookup, maxPlayFiles = MAX_PLAY_FILES }) {
  if (!dir || !dir.endsWith('/')) throw new TypeError('createTrackCache needs a directory uri ending with /');
  const play = []; // ids, oldest first
  const analysing = new Map(); // id -> hold count
  const copying = new Map(); // id -> Promise
  let dirReady = false;

  function urlFor(id) {
    const entry = lookup(id);
    if (!entry) return null;
    return `${dir}${id}.${entry.ext}`;
  }

  function drop(id) {
    const url = urlFor(id);
    if (!url) return;
    try {
      files.remove(url);
    } catch {
      /* already gone */
    }
  }

  function evict() {
    while (play.length > maxPlayFiles) {
      const old = play.shift();
      if (!analysing.has(old) && !copying.has(old)) drop(old);
    }
  }

  async function ensureCopy(id) {
    const entry = lookup(id);
    if (!entry) throw new Error('Unknown track');
    const url = `${dir}${id}.${entry.ext}`;
    if (!dirReady) {
      files.ensureDir(dir);
      dirReady = true;
    }
    if (files.exists(url)) return url;
    if (!copying.has(id)) {
      const tmp = `${dir}${id}.part`;
      const job = (async () => {
        try {
          await files.copy(entry.uri, tmp);
          await files.move(tmp, url);
        } catch (err) {
          try { files.remove(tmp); } catch { /* nothing to clean */ }
          throw err;
        }
      })().finally(() => copying.delete(id));
      copying.set(id, job);
    }
    await copying.get(id);
    return url;
  }

  async function prepare(id, purpose = 'play') {
    if (purpose === 'analysis') analysing.set(id, (analysing.get(id) || 0) + 1);
    try {
      const url = await ensureCopy(id);
      if (purpose === 'play') {
        const at = play.indexOf(id);
        if (at >= 0) play.splice(at, 1);
        play.push(id);
        evict();
      }
      return { url };
    } catch (err) {
      if (purpose === 'analysis') release(id);
      throw err;
    }
  }

  /** The analysis is done with the file: delete it unless a deck may still need it. */
  function release(id) {
    const n = analysing.get(id) || 0;
    if (n > 1) {
      analysing.set(id, n - 1);
      return;
    }
    analysing.delete(id);
    if (!play.includes(id) && !copying.has(id)) drop(id);
  }

  function clear() {
    for (const id of [...play, ...analysing.keys()]) drop(id);
    play.length = 0;
    analysing.clear();
  }

  return { prepare, release, urlFor, clear, held: () => ({ play: [...play], analysing: [...analysing.keys()] }) };
}
