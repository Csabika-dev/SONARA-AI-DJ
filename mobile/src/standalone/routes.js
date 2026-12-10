// SONARA on the phone: the React Native side of the desktop server's JSON API. The engine page asks for
// { method, path, body } over the bridge (mobile/standalone/apiShim.js) and gets the same JSON the SONARA server would
// answer, so the shared catalogs, analyzer and taste store run unchanged. Pure JavaScript: every store is injected.
//
// Routes (subset of server/api.js the host page needs):
//   GET  /api/health                     { ok, version, tracks, phone: true }
//   GET  /api/library?offset=&limit=     { tracks, total, offset, scanning, musicDir }  (paged: the bridge has a size limit)
//   GET  /api/analysis/<id>              stored analysis | 404
//   PUT  /api/analysis/<id>              { ok: true }
//   GET  /api/taste    PUT /api/taste    the taste profile document
//   GET  /api/yt/search?q=&limit=        [{ id, title, artist, album, duration, artwork, popularity }]
//   GET  /api/yt/radio?id=&limit=       the same results: YouTube Music's radio for a seed song (seed first)
//   POST /api/plan                       { spec, source } — the on-device AI (mobile/src/ai/localPlanner.js) or nulls
//   GET  /api/system                     { system: { tier } }
// Anything else answers 404. Errors are thrown as HttpError and cross the bridge as "HTTP <status> (<detail>)".

import { TRACK_ID_RE, checkAnalysis } from './library.js';

export const LIBRARY_PAGE_DEFAULT = 200;
export const LIBRARY_PAGE_MAX = 500;
export const MAX_TASTE_CHARS = 1024 * 1024;
export const MAX_PLAN_TEXT = 500;
const ANALYSIS_ID_RE = /^(?:[0-9a-f]{16}|yt-[A-Za-z0-9_-]{11})$/;

export class HttpError extends Error {
  constructor(status, detail) {
    super(`HTTP ${status}${detail ? ` (${String(detail).slice(0, 200)})` : ''}`);
    this.name = 'HttpError';
    this.status = status;
  }
}

/** '/api/library?offset=0&limit=200' -> { pathname, query: Map } (no URL class: Hermes' URL support is partial). */
export function splitPath(path) {
  const text = String(path || '');
  const q = text.indexOf('?');
  const pathname = q < 0 ? text : text.slice(0, q);
  const query = new Map();
  if (q >= 0) {
    for (const part of text.slice(q + 1).split('&')) {
      if (!part) continue;
      const eq = part.indexOf('=');
      const decode = (s) => {
        try {
          return decodeURIComponent(s.replace(/\+/g, ' '));
        } catch {
          return s;
        }
      };
      query.set(decode(eq < 0 ? part : part.slice(0, eq)), decode(eq < 0 ? '' : part.slice(eq + 1)));
    }
  }
  return { pathname, query };
}

const intParam = (v, fallback, lo, hi) => {
  const n = Number(v);
  return Number.isInteger(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
};

/**
 * createApiRouter({ library, analysis, taste, youtube, planner, system, version })
 *  - library:  { list() -> tracks[], scanning() -> bool, folderName() -> string|null, has(id) -> bool, noteAnalysis?(id, analysis) }
 *  - analysis: { get(id) -> Promise<object|null>, put(id, analysis) -> Promise }
 *  - taste:    { load() -> Promise<object|null>, save(doc) -> Promise }
 *  - youtube:  { search(q, limit) -> Promise<results[]>, radio?(videoId, limit) -> Promise<results[]> }
 *  - planner:  () => the contract planner ({ plan(request) -> Promise<object|null> }) or null
 *  - system:   () => { tier }
 * -> { handle({ method, path, body }) -> Promise<json> }
 */
export function createApiRouter({ library, analysis, taste, youtube, planner = () => null, system = () => ({ tier: 'balanced' }), version = 'phone' }) {
  async function getLibrary(query) {
    const all = library.list();
    const offset = intParam(query.get('offset'), 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = intParam(query.get('limit'), LIBRARY_PAGE_DEFAULT, 1, LIBRARY_PAGE_MAX);
    return {
      tracks: all.slice(offset, offset + limit),
      total: all.length,
      offset,
      scanning: library.scanning(),
      musicDir: library.folderName(),
    };
  }

  async function getAnalysis(id) {
    if (!ANALYSIS_ID_RE.test(id)) throw new HttpError(400, 'Invalid track id');
    const a = await analysis.get(id);
    if (!a) throw new HttpError(404, 'Not analysed yet');
    return a;
  }

  async function putAnalysis(id, body) {
    if (!ANALYSIS_ID_RE.test(id)) throw new HttpError(400, 'Invalid track id');
    if (TRACK_ID_RE.test(id) && !library.has(id)) throw new HttpError(404, 'Unknown track');
    const checked = checkAnalysis(body);
    if (!checked.ok) throw new HttpError(400, checked.error);
    await analysis.put(id, checked.value);
    library.noteAnalysis?.(id, checked.value);
    return { ok: true };
  }

  async function putTaste(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'The taste profile must be an object');
    if (body.tracks !== undefined && (typeof body.tracks !== 'object' || body.tracks === null || Array.isArray(body.tracks))) {
      throw new HttpError(400, 'tracks must be an object keyed by track id');
    }
    const text = JSON.stringify(body);
    if (text.length > MAX_TASTE_CHARS) throw new HttpError(413, 'The taste profile is too large');
    await taste.save(body);
    return { ok: true, tracks: Object.keys(body.tracks || {}).length };
  }

  async function ytSearch(query) {
    const q = String(query.get('q') || '').trim();
    if (!q || q.length > 200) throw new HttpError(400, 'q must be 1-200 characters');
    const limit = intParam(query.get('limit') || 20, 20, 1, 50);
    try {
      return await youtube.search(q, limit);
    } catch (err) {
      throw new HttpError(502, `YouTube search failed: ${err?.message || err}`);
    }
  }

  async function ytRadio(query) {
    const id = String(query.get('id') || '').trim();
    if (!/^[A-Za-z0-9_-]{11}$/.test(id)) throw new HttpError(400, 'id must be a YouTube video id');
    const limit = intParam(query.get('limit') || 50, 50, 1, 50);
    if (typeof youtube.radio !== 'function') throw new HttpError(501, 'YouTube radio is not available');
    try {
      return await youtube.radio(id, limit);
    } catch (err) {
      throw new HttpError(502, `YouTube radio failed: ${err?.message || err}`);
    }
  }

  /** Same body and answer as POST /api/plan on the desktop; a missing or failing AI answers { spec: null }. */
  async function plan(body) {
    const b = body && typeof body === 'object' ? body : {};
    const request = {
      moodId: typeof b.moodId === 'string' ? b.moodId.slice(0, 40) : 'custom',
      text: typeof b.text === 'string' ? b.text.slice(0, MAX_PLAN_TEXT) : '',
    };
    const p = planner();
    if (!p || typeof p.plan !== 'function') return { spec: null, source: null };
    let out = null;
    try {
      out = await p.plan(request);
    } catch {
      out = null; // the contract says plan() resolves null on failure; be safe if it throws anyway
    }
    const spec = out && typeof out === 'object' && out.spec && typeof out.spec === 'object' ? out.spec : null;
    return { spec, source: spec ? (typeof out.source === 'string' ? out.source : 'phone') : null };
  }

  async function handle(req) {
    const method = String(req?.method || 'GET').toUpperCase();
    const { pathname, query } = splitPath(req?.path);
    const body = req?.body;
    if (method === 'GET' && pathname === '/api/health') {
      return { ok: true, version, tracks: library.list().length, scanning: library.scanning(), phone: true };
    }
    if (method === 'GET' && pathname === '/api/library') return getLibrary(query);
    const analysisMatch = /^\/api\/analysis\/([^/]+)$/.exec(pathname);
    if (analysisMatch) {
      const id = analysisMatch[1];
      if (method === 'GET') return getAnalysis(id);
      if (method === 'PUT') return putAnalysis(id, body);
    }
    if (pathname === '/api/taste') {
      if (method === 'GET') return (await taste.load()) ?? null;
      if (method === 'PUT') return putTaste(body);
    }
    if (method === 'GET' && pathname === '/api/yt/search') return ytSearch(query);
    if (method === 'GET' && pathname === '/api/yt/radio') return ytRadio(query);
    if (method === 'POST' && pathname === '/api/plan') return plan(body);
    if (method === 'GET' && pathname === '/api/system') return { system: system() };
    throw new HttpError(404, `No route for ${method} ${pathname}`);
  }

  return { handle };
}
