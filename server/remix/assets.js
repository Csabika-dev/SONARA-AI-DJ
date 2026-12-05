// Remix Studio asset store (docs/REMIX.md, plan D5): data/remix/assets/<rx-id>.flac + <rx-id>.json, the analysis in
// the normal analysis cache (data/analysis/<rx-id>.json). Ready assets are listed in /api/library as local tracks with a
// `remix` field and streamed by /api/track/rx-… through the library's virtual registry. Nothing is written into the
// music folder. Stems and remixes stay on this computer for personal use (there is no upload or share feature).

import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { RX_ID_RE } from '../analysis-store.js';
import { fingerprintFile } from './stems.js';

export const ASSET_STATUSES = Object.freeze(['ready', 'stale']);
export const LICENSE_NOTE = 'personal-use';

/** rx-<16hex> from a recipe key (src/remix/recipes.js recipeKey): the same recipe on the same file = the same id. */
export function rxId(recipeKey) {
  return `rx-${createHash('sha256').update(String(recipeKey)).digest('hex').slice(0, 16)}`;
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v, n = 200) => (typeof v === 'string' ? v.slice(0, n) : '');

/** createRemixAssets({ dataDir, library, log, now }) → the store (see the methods below). */
export function createRemixAssets({ dataDir, library, log = () => {}, now = Date.now }) {
  const dir = path.join(dataDir, 'remix', 'assets');
  const assets = new Map(); // id → asset
  const fileFor = (id) => {
    if (!RX_ID_RE.test(id)) throw new Error('Invalid remix id');
    return path.join(dir, `${id}.flac`);
  };
  const jsonFor = (id) => path.join(dir, `${id}.json`);

  /** The Track the library lists for an asset (analysis fields are merged in by the library). */
  function trackFor(a) {
    return {
      id: a.id,
      provider: 'local',
      title: a.title,
      artist: a.artist || 'Unknown artist',
      album: a.album || '',
      duration: Number.isFinite(a.duration) ? Math.round(a.duration * 100) / 100 : null,
      artwork: a.hasArtwork ? `/api/artwork/${a.id}` : null,
      genres: Array.isArray(a.genres) ? [...a.genres] : [],
      bpm: null,
      key: null,
      energy: null,
      danceability: null,
      popularity: null,
      estimated: false,
      analyzed: false,
      structure: null,
      remix: a.kind === 'mashup'
        ? {
          // a mashup names the role of each source (its vocals over the other's instrumental)
          kind: 'mashup', sources: (a.sources || []).map((s) => ({ trackId: s.trackId, role: s.role })), status: a.status,
          score: Number.isFinite(a.score) ? a.score : null,
        }
        : {
          kind: a.kind, preset: a.settings?.preset ?? null, ...(a.kind === 'vocal-remix' ? { style: a.settings?.style ?? null } : {}),
          sources: (a.sources || []).map((s) => s.trackId), status: a.status,
        },
    };
  }

  function register(a) {
    if (!ASSET_STATUSES.includes(a.status)) return;
    try {
      library.registerVirtual(a.id, { file: fileFor(a.id), mime: 'audio/flac', track: trackFor(a), artworkOf: a.sources?.[0]?.trackId ?? null });
    } catch (err) {
      log('warn', `Could not list the remix ${a.id}: ${err.message}`);
    }
  }

  async function save(a) {
    await mkdir(dir, { recursive: true });
    const file = jsonFor(a.id);
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(a, null, 2));
    await rename(tmp, file);
  }

  /** Reads every saved asset and lists the playable ones. Call once at boot. */
  async function load() {
    let names = [];
    try { names = await readdir(dir); } catch { return; }
    for (const name of names) {
      const id = name.replace(/\.json$/, '');
      if (!name.endsWith('.json') || !RX_ID_RE.test(id)) continue;
      try {
        const a = JSON.parse(await readFile(jsonFor(id), 'utf8'));
        if (!isObj(a) || a.id !== id || !ASSET_STATUSES.includes(a.status)) continue;
        const info = await stat(fileFor(id)).catch(() => null);
        if (!info?.isFile() || info.size === 0) continue; // the audio is gone: not playable
        assets.set(id, a);
        register(a);
      } catch {
        log('warn', `Skipped an unreadable remix description (${id})`);
      }
    }
  }

  /**
   * Stores a finished asset (its .flac is already complete and fsynced) and lists it. `asset` needs id, kind,
   * title, sources [{ trackId, fingerprint, title }], settings, engine; status defaults to 'ready'.
   */
  async function put(asset) {
    const info = await stat(fileFor(asset.id));
    if (!info.isFile() || info.size === 0) throw new Error('The remix file is missing');
    const a = { status: 'ready', license: LICENSE_NOTE, createdAt: now(), bytes: info.size, ...asset, title: text(asset.title, 240) || 'Remix' };
    await save(a);
    assets.set(a.id, a);
    register(a);
    return { ...a };
  }

  async function remove(id) {
    if (!RX_ID_RE.test(id)) throw new Error('Invalid remix id');
    const had = assets.delete(id);
    library.unregisterVirtual(id);
    await rm(fileFor(id), { force: true });
    await rm(`${fileFor(id)}.part`, { force: true });
    await rm(jsonFor(id), { force: true });
    await Promise.resolve().then(() => library.analysis?.remove?.(id)).catch(() => {});
    return had;
  }

  /**
   * Marks assets whose source file changed (other fingerprint) or disappeared as 'stale' (still playable; Create
   * again makes a fresh one), and stale ones whose source is back as 'ready'. → number of assets changed.
   */
  async function checkStale() {
    let changed = 0;
    for (const a of assets.values()) {
      let fresh = true;
      for (const s of a.sources || []) {
        const entry = library.getFile(s.trackId);
        const fp = entry ? await fingerprintFile(entry.file).catch(() => null) : null;
        if (!fp || fp !== s.fingerprint) fresh = false;
      }
      const status = fresh ? 'ready' : 'stale';
      if (status !== a.status) {
        a.status = status;
        changed += 1;
        register(a); // the library listing changes together with the asset, not after the file write
        await save(a).catch(() => {});
      }
    }
    return changed;
  }

  /** Total bytes of the rendered files. */
  const bytes = () => [...assets.values()].reduce((n, a) => n + (Number(a.bytes) || 0), 0);

  return {
    load, put, remove, checkStale, trackFor, fileFor, bytes,
    get: (id) => (assets.has(id) ? { ...assets.get(id) } : null),
    has: (id) => assets.has(id),
    list: () => [...assets.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).map((a) => ({ ...a })),
    get size() { return assets.size; },
  };
}
