// SONARA on the phone: the app-side "server" for the engine page. It owns the music library (a folder the user
// picked with the Storage Access Framework), the stored analyses and taste, the track cache and the planner, and
// answers the page's bridge requests: 'api' { method, path, body }, 'track.prepare' { id, purpose },
// 'track.release' { id }. Pure JavaScript: every native piece is injected, so node:test runs it with fakes.
//
// Stored on the phone (a JSON document store, see ./phoneFiles.js):
//   library            { folder: { uri, name }, files: [{ relPath, uri, ext, size, mtime, tags, duration }], truncated }
//   fields             { [id]: track fields from its analysis }  (small: the library list needs no full analyses)
//   analysis/<id>      the full analysis of one track (local id or yt-<videoId>)
//   taste              the taste profile document (src/engine/taste.js)

import { buildTrack, libraryCounts, scanFolder, trackFieldsFromAnalysis } from './library.js';
import { HEAD_BYTES, readHeadTags } from './tags.js';
import { createApiRouter } from './routes.js';
import { createTrackCache } from './trackCache.js';

export const DOC_LIBRARY = 'library';
export const DOC_FIELDS = 'fields';
export const DOC_TASTE = 'taste';
export const analysisDoc = (id) => `analysis/${id}`;

/**
 * createStandaloneCore({ store, fs, cache, youtube, planner, version, log })
 *  - store:   { read(name) -> Promise<object|null>, write(name, obj) -> Promise, remove(name) -> Promise }
 *  - fs:      { listDir(uri) -> Promise<entries>, readHead(entry, bytes) -> Promise<Uint8Array|null> }
 *  - cache:   { dir, files } for createTrackCache (copies of tracks the page plays or analyses)
 *  - youtube: { search(q, limit) }   (./youtubeSearch.js)
 *  - planner: () => the on-device planner or null   (../ai/localPlanner.js)
 * -> { init(), setFolder({ uri, name }), rescan(), cancelScan(), forgetFolder(), state(), subscribe(fn), handlers }
 */
export function createStandaloneCore({ store, fs, cache, youtube, planner = () => null, version = 'phone', log = () => {} }) {
  let folder = null; // { uri, name }
  let files = [];
  let truncated = false;
  let fields = {};
  let byId = new Map(); // id -> file
  let scanning = null; // { controller, promise, found }
  let lastError = null;
  const listeners = new Set();
  let fieldsTimer = null;

  function index() {
    byId = new Map(files.map((f) => [buildTrack(f).id, f]));
  }

  function tracks() {
    return files.map((f) => {
      const base = buildTrack(f);
      return fields[base.id] ? { ...base, ...fields[base.id] } : base;
    });
  }

  // The library summary. React's useSyncExternalStore needs the same object back until something changed (a new
  // object on every call re-renders forever and closes the app), so it is built once per change: emit() drops it.
  let snapshot = null;

  function state() {
    if (!snapshot) snapshot = computeState();
    return snapshot;
  }

  function computeState() {
    const list = tracks();
    return {
      folder: folder ? { name: folder.name } : null,
      scanning: !!scanning,
      found: scanning ? scanning.found : null,
      truncated,
      error: lastError,
      ...libraryCounts(list),
    };
  }

  function emit() {
    snapshot = null;
    const s = state();
    for (const fn of [...listeners]) {
      try {
        fn(s);
      } catch {
        /* a UI listener's own problem */
      }
    }
  }

  async function init() {
    const lib = await store.read(DOC_LIBRARY).catch(() => null);
    if (lib && lib.folder && typeof lib.folder.uri === 'string') {
      folder = { uri: lib.folder.uri, name: String(lib.folder.name || '') };
      files = Array.isArray(lib.files) ? lib.files.filter((f) => f && typeof f.relPath === 'string' && typeof f.uri === 'string') : [];
      truncated = !!lib.truncated;
    }
    const f = await store.read(DOC_FIELDS).catch(() => null);
    fields = f && typeof f === 'object' && !Array.isArray(f) ? f : {};
    index();
    emit();
  }

  async function saveLibrary() {
    await store.write(DOC_LIBRARY, { folder, files, truncated });
  }

  /** Field updates come one analysis at a time: write the small index at most every few seconds. */
  function saveFieldsSoon() {
    if (fieldsTimer !== null) return;
    fieldsTimer = setTimeout(() => {
      fieldsTimer = null;
      store.write(DOC_FIELDS, fields).catch((err) => log('warn', `Saving analysis index: ${err?.message || err}`));
    }, 3000);
  }

  async function readTags(entry, ext) {
    const head = await fs.readHead(entry, HEAD_BYTES);
    return head ? readHeadTags(head, ext) : null;
  }

  function rescan() {
    if (!folder) return Promise.resolve(state());
    if (scanning) return scanning.promise;
    const controller = new AbortController();
    const run = { controller, found: 0, promise: null };
    scanning = run;
    lastError = null;
    emit();
    const previous = new Map(files.map((f) => [f.relPath, f]));
    run.promise = (async () => {
      try {
        const result = await scanFolder({
          rootUri: folder.uri,
          listDir: fs.listDir,
          readTags,
          previous,
          signal: controller.signal,
          onProgress: ({ found }) => {
            run.found = found;
            emit();
          },
        });
        files = result.files;
        truncated = result.truncated;
        index();
        await saveLibrary();
      } catch (err) {
        if (err?.code !== 'ABORTED') {
          lastError = 'scan-failed';
          log('warn', `Library scan failed: ${err?.message || err}`);
        }
      } finally {
        scanning = null;
        emit();
      }
      return state();
    })();
    return run.promise;
  }

  function cancelScan() {
    scanning?.controller.abort();
  }

  async function setFolder(next) {
    if (!next || typeof next.uri !== 'string' || !next.uri) throw new TypeError('setFolder needs { uri, name }');
    cancelScan();
    if (scanning) await scanning.promise.catch(() => {});
    const changed = !folder || folder.uri !== next.uri;
    folder = { uri: next.uri, name: String(next.name || '') };
    if (changed) {
      files = [];
      truncated = false;
      index();
      trackCache.clear();
    }
    await saveLibrary();
    return rescan();
  }

  async function forgetFolder() {
    cancelScan();
    if (scanning) await scanning.promise.catch(() => {});
    folder = null;
    files = [];
    truncated = false;
    index();
    trackCache.clear();
    await saveLibrary();
    emit();
  }

  const trackCache = createTrackCache({
    dir: cache.dir,
    files: cache.files,
    lookup: (id) => {
      const f = byId.get(id);
      return f ? { uri: f.uri, ext: f.ext } : null;
    },
  });

  const router = createApiRouter({
    version,
    library: {
      list: tracks,
      scanning: () => !!scanning,
      folderName: () => folder?.name || null,
      has: (id) => byId.has(id),
      noteAnalysis: (id, analysis) => {
        if (!byId.has(id)) return; // YouTube analyses do not belong in the library list
        const f = trackFieldsFromAnalysis(analysis);
        if (!f) return;
        fields[id] = f;
        saveFieldsSoon();
        emit();
      },
    },
    analysis: {
      get: (id) => store.read(analysisDoc(id)).catch(() => null),
      put: (id, a) => store.write(analysisDoc(id), a),
    },
    taste: {
      load: () => store.read(DOC_TASTE).catch(() => null),
      save: (doc) => store.write(DOC_TASTE, doc),
    },
    youtube,
    planner,
    system: () => ({ tier: 'balanced', phone: true }),
  });

  const handlers = {
    api: (req) => router.handle(req),
    'track.prepare': async ({ id, purpose } = {}) => {
      const key = String(id || '');
      if (!byId.has(key)) throw new Error('Unknown track');
      return trackCache.prepare(key, purpose === 'analysis' ? 'analysis' : 'play');
    },
    'track.release': async ({ id } = {}) => {
      trackCache.release(String(id || ''));
      return { ok: true };
    },
  };

  return {
    init,
    setFolder,
    forgetFolder,
    rescan,
    cancelScan,
    state,
    tracks,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    handlers,
    flush: async () => {
      if (fieldsTimer !== null) {
        clearTimeout(fieldsTimer);
        fieldsTimer = null;
        await store.write(DOC_FIELDS, fields);
      }
    },
  };
}
