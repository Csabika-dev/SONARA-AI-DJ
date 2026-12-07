// SONARA on the phone: the native file glue for ./core.js (expo-file-system's File / Directory API). Not imported
// by the Node tests: core.js, trackCache.js and library.js take these functions injected.
//
// - The music folder is picked with the Storage Access Framework (Directory.pickDirectoryAsync): SONARA reads only
//   that folder and needs no "all files" permission.
// - Tags come from the first 64 KB of each new file (a FileHandle read; the file is never loaded whole).
// - Tracks the page plays are copied into the app's cache by native code (File.copy streams, no JavaScript memory).
// - Analyses, the taste profile and the library index are JSON files in the app's documents folder.
import { Directory, File, Paths } from 'expo-file-system';
import { nameFromUri } from './library.js';

const withSlash = (uri) => (uri.endsWith('/') ? uri : `${uri}/`);
const STORE_DIR = 'sonara-phone/';
const SAFE_DOC = /^[a-z]+(?:\/[A-Za-z0-9_-]{1,40})?$/;

export function cacheDirUri() {
  return withSlash(Paths.cache.uri);
}

/** Opens the system folder picker. -> { uri, name } or null when the user backs out. */
export async function pickMusicFolder() {
  let dir;
  try {
    dir = await Directory.pickDirectoryAsync();
  } catch (err) {
    if (/cancel/i.test(String(err?.message || err))) return null;
    throw err;
  }
  if (!dir?.uri) return null;
  return { uri: dir.uri, name: nameFromUri(dir.uri) || dir.name || '' };
}

export const phoneFs = {
  async listDir(uri) {
    const out = [];
    for (const item of new Directory(uri).list()) {
      const isDirectory = item instanceof Directory;
      let size = null;
      let mtime = null;
      if (!isDirectory) {
        try {
          size = Number.isFinite(item.size) ? item.size : null;
          mtime = Number.isFinite(item.modificationTime) ? item.modificationTime : null;
        } catch {
          /* some providers do not report them */
        }
      }
      out.push({ name: nameFromUri(item.uri) || item.name, uri: item.uri, isDirectory, size, mtime });
    }
    return out;
  },

  async readHead(entry, bytes) {
    let handle = null;
    try {
      handle = new File(entry.uri).open();
      return await handle.readBytes(bytes);
    } catch {
      return null;
    } finally {
      try {
        handle?.close();
      } catch {
        /* already closed */
      }
    }
  },
};

export const cacheFiles = {
  exists: (uri) => new File(uri).exists,
  copy: (from, to) => new File(from).copy(new File(to), { overwrite: true }),
  move: (from, to) => new File(from).move(new File(to), { overwrite: true }),
  remove: (uri) => {
    const f = new File(uri);
    if (f.exists) f.delete();
  },
  ensureDir: (uri) => {
    const d = new Directory(uri);
    if (!d.exists) d.create({ intermediates: true, idempotent: true });
  },
};

/** The JSON document store core.js uses: documents/sonara-phone/<name>.json ('analysis/<id>' lands in a subfolder). */
export function createPhoneStore() {
  const root = `${withSlash(Paths.document.uri)}${STORE_DIR}`;
  const fileFor = (name) => {
    if (!SAFE_DOC.test(name)) throw new Error('Invalid document name');
    return new File(`${root}${name}.json`);
  };
  const ensure = (file) => {
    const dir = file.parentDirectory;
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  };
  return {
    async read(name) {
      const f = fileFor(name);
      if (!f.exists) return null;
      try {
        return JSON.parse(await f.text());
      } catch {
        return null;
      }
    },
    async write(name, value) {
      const f = fileFor(name);
      ensure(f);
      await f.write(JSON.stringify(value));
    },
    async remove(name) {
      const f = fileFor(name);
      if (f.exists) f.delete();
    },
  };
}
