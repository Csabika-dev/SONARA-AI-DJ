// SONARA on the phone, engine page side: the desktop's api object (src/providers/api.js createApi) answered by the
// React Native app over the postMessage bridge instead of the SONARA server. The shared catalogs, analyzer,
// performer and taste store call it exactly as they call the server: get / put / post / raw / url / withToken.
//
// Music files never cross the bridge. The app copies a track into its cache (mobile/src/standalone/trackCache.js)
// and answers with a file:// URL: the <audio> element streams it from disk, the analyzer reads it once and lets
// it go. Pure JavaScript (no DOM): readFile is injected (XMLHttpRequest on the page, a fake in mobile/test).

export const API_TIMEOUT_MS = 20_000;
/** /api/plan may load the on-device model first (mobile/src/ai/localPlanner.js PLAN_TIMEOUT_MS) plus a margin. */
export const PLAN_TIMEOUT_MS = 130_000;
/** Copying a long FLAC out of a picked folder into the cache can take a while on a slow card. */
export const PREPARE_TIMEOUT_MS = 60_000;
export const LIBRARY_PAGE = 500;
const TRACK_PATH_RE = /^\/api\/track\/([^/?#]+)/;

const codedError = (message, code, extra = {}) => Object.assign(new Error(message), { code }, extra);

/** A minimal fetch Response for the callers of api.raw (they use ok, status, arrayBuffer(), json(), text()). */
export function makeResponse(body, status = 200) {
  const isBuffer = body instanceof ArrayBuffer;
  const text = () => (isBuffer ? '' : body == null ? '' : typeof body === 'string' ? body : JSON.stringify(body));
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => (isBuffer ? body : new TextEncoder().encode(text()).buffer),
    json: async () => (isBuffer ? null : typeof body === 'string' ? JSON.parse(body) : body),
    text: async () => text(),
  };
}

/** "HTTP 404 (Not analysed yet)" from the app -> an Error with .status like the desktop api client's httpError. */
function fromBridgeError(method, path, err) {
  const m = /^HTTP (\d{3})(?: \((.*)\))?$/.exec(String(err?.message || ''));
  if (m) return codedError(`${method} ${path} failed: HTTP ${m[1]}${m[2] ? ` ${m[2]}` : ''}`, 'HTTP', { status: Number(m[1]) });
  if (err?.code === 'TIMEOUT') return codedError(`${method} ${path} timed out`, 'TIMEOUT');
  return codedError(`${method} ${path} failed: ${err?.message || err}`, 'NETWORK');
}

/**
 * createBridgeApi({ request, readFile })
 *  - request(type, payload, { timeoutMs }) -> Promise   the bridge endpoint (protocol.js createBridgeEndpoint)
 *  - readFile(url, { signal }) -> Promise<ArrayBuffer>  reads a prepared file:// track
 * -> the createApi() shape plus prepareTrack(id) (await before a deck loads a track).
 */
export function createBridgeApi({ request, readFile }) {
  if (typeof request !== 'function') throw new TypeError('createBridgeApi needs request()');
  const prepared = new Map(); // id -> file:// url of the copy the decks play

  async function call(method, path, body) {
    const timeoutMs = path.startsWith('/api/plan') ? PLAN_TIMEOUT_MS : API_TIMEOUT_MS;
    try {
      return await request('api', { method, path, ...(body === undefined ? {} : { body }) }, { timeoutMs });
    } catch (err) {
      throw fromBridgeError(method, path, err);
    }
  }

  /** The app pages the library (the bridge has a message size limit); the catalogs want the whole list. */
  async function wholeLibrary() {
    const tracks = [];
    let first = null;
    for (let offset = 0; ; offset += LIBRARY_PAGE) {
      const page = await call('GET', `/api/library?offset=${offset}&limit=${LIBRARY_PAGE}`);
      if (!first) first = page;
      const list = Array.isArray(page?.tracks) ? page.tracks : [];
      tracks.push(...list);
      if (!list.length || tracks.length >= (page?.total ?? 0)) break;
    }
    return { ...(first || {}), tracks, total: tracks.length, offset: 0 };
  }

  async function get(path) {
    if (path === '/api/library') return wholeLibrary();
    return call('GET', path);
  }

  async function prepareTrack(id, purpose = 'play') {
    let res;
    try {
      res = await request('track.prepare', { id: String(id), purpose }, { timeoutMs: PREPARE_TIMEOUT_MS });
    } catch (err) {
      throw fromBridgeError('GET', `/api/track/${id}`, err);
    }
    if (!res || typeof res.url !== 'string') throw codedError('The phone did not prepare the track', 'NETWORK');
    if (purpose === 'play') prepared.set(String(id), res.url);
    return res.url;
  }

  async function raw(path, { method = 'GET', body, signal } = {}) {
    const m = TRACK_PATH_RE.exec(path);
    if (m && method === 'GET') {
      const id = decodeURIComponent(m[1]);
      const url = await prepareTrack(id, 'analysis');
      try {
        if (signal?.aborted) throw codedError('Aborted', 'ABORTED', { name: 'AbortError' });
        return makeResponse(await readFile(url, { signal }));
      } finally {
        request('track.release', { id }).catch(() => {});
      }
    }
    let parsed = body;
    if (typeof body === 'string') {
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = body;
      }
    }
    return makeResponse(await call(method, path, parsed));
  }

  function url(path) {
    const m = TRACK_PATH_RE.exec(path);
    if (m) return prepared.get(decodeURIComponent(m[1])) || '';
    return path;
  }

  return {
    base: '',
    token: null,
    url,
    withToken: url,
    raw,
    get,
    put: (path, body) => call('PUT', path, body),
    post: (path, body) => call('POST', path, body),
    prepareTrack,
    preparedUrl: (id) => prepared.get(String(id)) || null,
  };
}
