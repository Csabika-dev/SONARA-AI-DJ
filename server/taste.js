// Taste profile file: data/taste.json, the listener's Like / Dislike / Ban and implicit signals (src/engine/taste.js).
// Read and written only by this computer's SONARA page (host token, loopback; server/api.js). Every write is
// validated with the engine's own sanitizer and replaces the file atomically (temp file + rename).

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MAX_TASTE_BYTES, emptyTaste, sanitizeTaste } from '../src/engine/taste.js';
import { HttpError } from './http-util.js';

export { MAX_TASTE_BYTES };

/** createTasteFile({ dataDir, log }) → { file, load() → doc, save(raw) → doc (sanitised) } */
export function createTasteFile({ dataDir, log = () => {} }) {
  const file = path.join(dataDir, 'taste.json');
  let writing = Promise.resolve();

  /**
   * The stored profile. A missing file is an empty profile. A file that exists but can't be read right now (locked
   * by a virus scanner or a sync tool, wrong permissions) is an HttpError 503: the page then keeps its "not loaded"
   * state and retries, instead of saving a near-empty profile over the real one. A file that isn't valid JSON is
   * moved aside (taste.json.corrupt-<time>) before an empty profile is returned, so the next save can't destroy it.
   */
  async function load() {
    let text;
    try {
      text = await readFile(file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return emptyTaste();
      log('warn', `Could not read the taste profile: ${err.message}`);
      throw new HttpError(503, 'The taste profile can not be read right now; try again shortly', { 'Retry-After': '5' });
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      const aside = `${file}.corrupt-${Date.now()}`;
      try {
        await rename(file, aside);
      } catch (err) {
        if (err.code === 'ENOENT') return emptyTaste(); // replaced or removed meanwhile
        log('warn', `The taste profile is not valid JSON and could not be moved aside: ${err.message}`);
        throw new HttpError(503, 'The taste profile is damaged and could not be set aside; try again shortly', { 'Retry-After': '5' });
      }
      log('warn', `The taste profile was not valid JSON; kept it as ${path.basename(aside)} and started a new one`);
      return emptyTaste();
    }
    return sanitizeTaste(parsed);
  }

  /** Writes are serialised, so two quick saves can't interleave their temp files. */
  function save(raw) {
    const doc = sanitizeTaste(raw);
    const run = writing.then(async () => {
      await mkdir(dataDir, { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, JSON.stringify(doc), 'utf8');
      await rename(tmp, file);
    });
    writing = run.catch(() => {});
    return run.then(() => doc);
  }

  return { file, load, save };
}
