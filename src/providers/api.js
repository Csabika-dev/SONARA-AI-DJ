// Thin client for the SONARA server's JSON API. Every request carries `Authorization: Bearer <token>`.
// Media URLs (<audio src>, <img src>) can't send headers, so `withToken` appends `?token=` for those.

const DEFAULT_TIMEOUT_MS = 20000;

/**
 * @param {{ base?: string, token?: string, fetch?: typeof fetch, timeoutMs?: number }} opts
 * @returns {{ get, put, post, raw, url, withToken, token, base }}
 */
export function createApi({ base = '', token, fetch: fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (typeof fetchImpl !== 'function') throw new Error('createApi: no fetch implementation available');
  const root = String(base).replace(/\/+$/, '');

  const url = (path) => (/^https?:\/\//i.test(path) ? path : `${root}${path.startsWith('/') ? '' : '/'}${path}`);

  function headers(extra = {}) {
    const h = { Accept: 'application/json', ...extra };
    if (token) h.Authorization = `Bearer ${token}`;
    return h;
  }

  /** Fetch with the auth header; returns the Response (used for binary downloads). No timeout unless given. */
  async function raw(path, { method = 'GET', body, signal, timeout = 0, headers: extra } = {}) {
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort(signal.reason);
    if (signal) signal.aborted ? ctrl.abort(signal.reason) : signal.addEventListener('abort', onAbort, { once: true });
    const timer = timeout > 0 ? setTimeout(() => ctrl.abort(new Error('timeout')), timeout) : null;
    try {
      const res = await fetchImpl(url(path), { method, body, headers: headers(extra), signal: ctrl.signal });
      if (!res.ok) throw httpError(method, path, res.status, await safeText(res));
      return res;
    } catch (err) {
      if (ctrl.signal.aborted && timer && !signal?.aborted) throw codedError(`${method} ${path} timed out after ${timeout} ms`, 'TIMEOUT');
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  async function json(method, path, body) {
    const init = { method, timeout: timeoutMs };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { 'Content-Type': 'application/json' };
    }
    const res = await raw(path, init);
    if (res.status === 204) return null;
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw codedError(`${method} ${path}: response is not JSON`, 'BAD_RESPONSE');
    }
  }

  /** Same-origin media URL with the token in the query string (for <audio>/<img>). */
  function withToken(path) {
    if (!token) return url(path);
    const sep = path.includes('?') ? '&' : '?';
    return url(`${path}${sep}token=${encodeURIComponent(token)}`);
  }

  return {
    base: root,
    token,
    url,
    withToken,
    raw,
    get: (path) => json('GET', path),
    put: (path, body) => json('PUT', path, body),
    post: (path, body) => json('POST', path, body),
  };
}

function codedError(message, code, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

function httpError(method, path, status, detail) {
  const msg = `${method} ${path} failed: HTTP ${status}${detail ? ` (${detail.slice(0, 200)})` : ''}`;
  return codedError(msg, 'HTTP_ERROR', { status });
}

async function safeText(res) {
  try {
    const text = await res.text();
    try {
      const body = JSON.parse(text);
      return typeof body?.error === 'string' ? body.error : text;
    } catch {
      return text;
    }
  } catch {
    return '';
  }
}
