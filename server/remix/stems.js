// Stem cache (docs/REMIX.md): data/stems/<trackId>/<model>-<fingerprint>/{vocals,drums,bass,other}.flac + meta.json.
// The fingerprint is the source file's size + modification time, so an edited or replaced file gets new stems (and
// the remixes made from the old ones are marked stale). The user's music files are only ever read, never written.
// Least-recently-used entries are evicted when the cache grows past its cap (default 10 GB, config.remix.stemCacheGB).

import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { STEMS } from '../../src/remix/recipes.js';
import { TRACK_ID_RE } from '../analysis-store.js';

export const DEFAULT_STEM_CACHE_BYTES = 10 * 1024 ** 3;
export const MODEL_RE = /^[a-z0-9_]{1,40}$/;
const FINGERPRINT_RE = /^[0-9a-z]{1,16}-[0-9a-z]{1,16}$/;

/** size + mtime of a file, as a short stable string ("<size36>-<mtime36>"). */
export async function fingerprintFile(file) {
  const info = await stat(file);
  return `${info.size.toString(36)}-${Math.floor(info.mtimeMs).toString(36)}`;
}

/** createStemCache({ dataDir, capBytes, now }) → see the methods below. */
export function createStemCache({ dataDir, capBytes = DEFAULT_STEM_CACHE_BYTES, now = Date.now } = {}) {
  const root = path.join(dataDir, 'stems');
  let cap = capBytes;
  const inUse = new Map(); // "trackId/key" → count (never evicted while a job uses it)

  function check(trackId, model, fingerprint) {
    if (!TRACK_ID_RE.test(trackId)) throw new Error('Invalid track id');
    if (!MODEL_RE.test(model)) throw new Error('Invalid model');
    if (!FINGERPRINT_RE.test(fingerprint)) throw new Error('Invalid fingerprint');
  }
  const keyOf = (model, fingerprint) => `${model}-${fingerprint}`;
  const dirFor = (trackId, model, fingerprint) => {
    check(trackId, model, fingerprint);
    return path.join(root, trackId, keyOf(model, fingerprint));
  };
  const files = (dir) => Object.fromEntries(STEMS.map((s) => [s, path.join(dir, `${s}.flac`)]));

  async function readMeta(dir) {
    try {
      const m = JSON.parse(await readFile(path.join(dir, 'meta.json'), 'utf8'));
      return m && typeof m === 'object' ? m : null;
    } catch {
      return null;
    }
  }

  async function writeMeta(dir, meta) {
    const file = path.join(dir, 'meta.json');
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(meta));
    await rename(tmp, file);
  }

  /** → { dir, files, meta } when complete stems exist for this source version, else null. */
  async function lookup(trackId, model, fingerprint) {
    const dir = dirFor(trackId, model, fingerprint);
    const meta = await readMeta(dir);
    if (!meta?.complete) return null;
    for (const f of Object.values(files(dir))) {
      try { if (!(await stat(f)).isFile()) return null; } catch { return null; }
    }
    return { dir, files: files(dir), meta };
  }

  /** Where the worker writes new stems (an empty scratch folder next to the final one). */
  async function prepare(trackId, model, fingerprint) {
    const dir = dirFor(trackId, model, fingerprint);
    const partial = `${dir}.partial`;
    await rm(partial, { recursive: true, force: true });
    await mkdir(partial, { recursive: true });
    return partial;
  }

  /** Moves finished stems from the scratch folder into place and records them. → lookup() result. */
  async function commit(trackId, model, fingerprint, info = {}) {
    const dir = dirFor(trackId, model, fingerprint);
    const partial = `${dir}.partial`;
    let bytes = 0;
    for (const f of Object.values(files(partial))) bytes += (await stat(f)).size; // throws when a stem is missing
    await rm(dir, { recursive: true, force: true });
    await rename(partial, dir);
    const t = now();
    await writeMeta(dir, {
      complete: true, trackId, model, fingerprint, bytes, createdAt: t, lastUsed: t,
      sampleRate: Number(info.sampleRate) || null, duration: Number(info.duration) || null, device: info.device || null,
    });
    // An older version of the same track's stems (the file changed since) is no longer useful.
    await removeOtherVersions(trackId, model, keyOf(model, fingerprint));
    return lookup(trackId, model, fingerprint);
  }

  async function removeOtherVersions(trackId, model, keepKey) {
    let names = [];
    try { names = await readdir(path.join(root, trackId)); } catch { return; }
    for (const name of names) {
      if (name === keepKey || name.endsWith('.partial') || !name.startsWith(`${model}-`)) continue;
      if (inUse.get(`${trackId}/${name}`)) continue;
      await rm(path.join(root, trackId, name), { recursive: true, force: true });
    }
  }

  /** Marks an entry used now (LRU) and protects it from eviction until release(). */
  async function acquire(trackId, model, fingerprint) {
    const k = `${trackId}/${keyOf(model, fingerprint)}`;
    inUse.set(k, (inUse.get(k) || 0) + 1);
    const dir = dirFor(trackId, model, fingerprint);
    const meta = await readMeta(dir);
    if (meta?.complete) await writeMeta(dir, { ...meta, lastUsed: now() }).catch(() => {});
    return () => {
      const n = (inUse.get(k) || 1) - 1;
      if (n <= 0) inUse.delete(k); else inUse.set(k, n);
    };
  }

  /** Every complete entry: [{ trackId, key, dir, bytes, lastUsed }]. Leftover scratch folders are removed. */
  async function entries() {
    const out = [];
    let tracks = [];
    try { tracks = await readdir(root); } catch { return out; }
    for (const trackId of tracks) {
      if (!TRACK_ID_RE.test(trackId)) continue;
      let names = [];
      try { names = await readdir(path.join(root, trackId)); } catch { continue; }
      for (const name of names) {
        const dir = path.join(root, trackId, name);
        if (name.endsWith('.partial')) {
          if (!inUse.get(`${trackId}/${name.slice(0, -'.partial'.length)}`)) await rm(dir, { recursive: true, force: true }).catch(() => {});
          continue;
        }
        const meta = await readMeta(dir);
        if (!meta?.complete) continue;
        out.push({ trackId, key: name, dir, bytes: Number(meta.bytes) || 0, lastUsed: Number(meta.lastUsed) || 0 });
      }
    }
    return out;
  }

  /** → { bytes, entries, capBytes } */
  async function usage() {
    const list = await entries();
    return { bytes: list.reduce((a, e) => a + e.bytes, 0), entries: list.length, capBytes: cap };
  }

  /** Evicts least-recently-used entries (never ones in use) until the cache fits its cap. → { removed, bytes } */
  async function prune() {
    const list = (await entries()).sort((a, b) => a.lastUsed - b.lastUsed);
    let bytes = list.reduce((a, e) => a + e.bytes, 0);
    let removed = 0;
    for (const e of list) {
      if (bytes <= cap) break;
      if (inUse.get(`${e.trackId}/${e.key}`)) continue;
      await rm(e.dir, { recursive: true, force: true });
      bytes -= e.bytes;
      removed += 1;
    }
    return { removed, bytes };
  }

  /** Deletes every cached stem of one track. */
  async function removeTrack(trackId) {
    if (!TRACK_ID_RE.test(trackId)) throw new Error('Invalid track id');
    await rm(path.join(root, trackId), { recursive: true, force: true });
  }

  return {
    dirFor, lookup, prepare, commit, acquire, entries, usage, prune, removeTrack,
    get capBytes() { return cap; },
    setCap(bytes) { if (Number.isFinite(bytes) && bytes > 0) cap = bytes; },
  };
}
