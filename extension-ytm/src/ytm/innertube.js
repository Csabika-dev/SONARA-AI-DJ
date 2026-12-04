// YouTube Music InnerTube request builder: client context from the page's ytcfg, headers, SAPISIDHASH auth.
// Runs in the music.youtube.com MAIN world, so requests are same-origin and carry the user's cookies.

const DEFAULT_CLIENT_VERSION = '1.20251201.01.00';
const ORIGIN = 'https://music.youtube.com';
const TIMEOUT_MS = 15000;

function cfgGet(win, key) {
  const yc = win?.ytcfg;
  if (!yc) return undefined;
  try {
    if (typeof yc.get === 'function') {
      const v = yc.get(key);
      if (v !== undefined) return v;
    }
  } catch {
    /* fall through to data_ */
  }
  return yc.data_ ? yc.data_[key] : undefined;
}

/** Client context and session ids from the page's `ytcfg`. Falls back to a generic WEB_REMIX context. */
export function readConfig(win = globalThis.window) {
  const rawContext = cfgGet(win, 'INNERTUBE_CONTEXT');
  const context = rawContext && typeof rawContext === 'object' ? JSON.parse(JSON.stringify(rawContext)) : null;
  const clientVersion =
    cfgGet(win, 'INNERTUBE_CLIENT_VERSION') || context?.client?.clientVersion || DEFAULT_CLIENT_VERSION;
  const clientName = String(cfgGet(win, 'INNERTUBE_CONTEXT_CLIENT_NAME') ?? 67);
  const visitorData = cfgGet(win, 'VISITOR_DATA') || context?.client?.visitorData || null;
  const loggedIn = cfgGet(win, 'LOGGED_IN') === true || cfgGet(win, 'LOGGED_IN') === 'true';
  const sessionIndex = cfgGet(win, 'SESSION_INDEX');
  const dataSyncId = String(cfgGet(win, 'DATASYNC_ID') || '');
  // DATASYNC_ID is "<delegated>||<user>" for brand accounts, "<user>||" otherwise (yt-dlp's reading).
  const [first = '', second = ''] = dataSyncId.split('||');
  const userSessionId = cfgGet(win, 'USER_SESSION_ID') || (second ? second : first) || null;
  const delegatedSessionId = cfgGet(win, 'DELEGATED_SESSION_ID') || (second && first ? first : null) || null;
  const ctx = context || {
    client: { clientName: 'WEB_REMIX', clientVersion, hl: win?.navigator?.language?.split('-')[0] || 'en' },
  };
  if (!ctx.client) ctx.client = { clientName: 'WEB_REMIX', clientVersion };
  if (visitorData && !ctx.client.visitorData) ctx.client.visitorData = visitorData;
  return {
    context: ctx,
    clientName,
    clientVersion,
    visitorData,
    loggedIn,
    sessionIndex: sessionIndex === undefined || sessionIndex === null ? null : String(sessionIndex),
    userSessionId,
    delegatedSessionId,
    apiKey: cfgGet(win, 'INNERTUBE_API_KEY') || null,
  };
}

/** Parse a `document.cookie` string into a map. */
export function parseCookies(cookies) {
  const out = {};
  for (const part of String(cookies || '').split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) out[k] = part.slice(i + 1).trim();
  }
  return out;
}

/**
 * Authorization header value per yt-dlp's `_get_sid_authorization_header`:
 *   "<SCHEME> <ts>_<sha1(['<userSessionId>'] ts sid origin joined by ' ')>[_u]" for each of
 *   SAPISIDHASH (SAPISID, falling back to __Secure-3PAPISID), SAPISID1PHASH (__Secure-1PAPISID),
 *   SAPISID3PHASH (__Secure-3PAPISID), joined by spaces. Null when no SID cookie exists (signed out).
 */
export async function sapisidHeader({ cookies, origin = ORIGIN, userSessionId = null, nowSec, sha1 = subtleSha1 } = {}) {
  const jar = parseCookies(cookies);
  const ts = String(Math.round(Number.isFinite(nowSec) ? nowSec : Date.now() / 1000));
  const schemes = [
    ['SAPISIDHASH', jar.SAPISID || jar['__Secure-3PAPISID']],
    ['SAPISID1PHASH', jar['__Secure-1PAPISID']],
    ['SAPISID3PHASH', jar['__Secure-3PAPISID']],
  ];
  const parts = [];
  for (const [scheme, sid] of schemes) {
    if (!sid) continue;
    const hashParts = [];
    if (userSessionId) hashParts.push(String(userSessionId));
    hashParts.push(ts, sid, origin);
    const hash = await sha1(hashParts.join(' '));
    parts.push(`${scheme} ${[ts, hash, ...(userSessionId ? ['u'] : [])].join('_')}`);
  }
  return parts.length ? parts.join(' ') : null;
}

/** Request headers for a youtubei call. */
export async function buildHeaders(cfg, { cookies = '', sha1 = subtleSha1, nowSec, origin = ORIGIN } = {}) {
  const headers = {
    'Content-Type': 'application/json',
    'X-Youtube-Client-Name': String(cfg.clientName || 67),
    'X-Youtube-Client-Version': String(cfg.clientVersion || DEFAULT_CLIENT_VERSION),
  };
  if (cfg.visitorData) headers['X-Goog-Visitor-Id'] = cfg.visitorData;
  const auth = await sapisidHeader({ cookies, origin, userSessionId: cfg.userSessionId, nowSec, sha1 });
  if (auth) {
    headers.Authorization = auth;
    headers['X-Origin'] = origin;
    headers['X-Goog-AuthUser'] = cfg.sessionIndex ?? '0';
    if (cfg.delegatedSessionId) headers['X-Goog-PageId'] = cfg.delegatedSessionId;
    if (cfg.loggedIn) headers['X-Youtube-Bootstrap-Logged-In'] = 'true';
  }
  return headers;
}

/** Hex SHA-1 via WebCrypto. */
export async function subtleSha1(text) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('WebCrypto is not available');
  const buf = await subtle.digest('SHA-1', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  err.code = status === 401 || status === 403 ? 'AUTH' : status >= 500 ? 'SERVER' : 'HTTP';
  return err;
}

/**
 * @returns {{ call(endpoint: 'search'|'browse'|'next'|'playlist/create'|'browse/edit_playlist'|'like/like', body: object, opts?: { retry?: boolean }) => Promise<object>, config() => object }}
 */
export function createInnertube({
  win = globalThis.window,
  fetchImpl,
  sha1 = subtleSha1,
  timeoutMs = TIMEOUT_MS,
  timers = globalThis,
  retryDelayMs = 600,
} = {}) {
  const doFetch = fetchImpl || (win?.fetch ? win.fetch.bind(win) : globalThis.fetch);
  const origin = win?.location?.origin && /^https:\/\/music\.youtube\.com$/.test(win.location.origin) ? win.location.origin : ORIGIN;

  async function once(endpoint, body) {
    const cfg = readConfig(win);
    const headers = await buildHeaders(cfg, { cookies: win?.document?.cookie || '', sha1, origin });
    const payload = JSON.stringify({ ...body, context: cfg.context });
    const url = `${origin}/youtubei/v1/${endpoint}?prettyPrint=false${cfg.apiKey ? `&key=${encodeURIComponent(cfg.apiKey)}` : ''}`;
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    let timedOut = false;
    const timer = timers.setTimeout(() => {
      timedOut = true;
      ctrl?.abort();
    }, timeoutMs);
    let res;
    try {
      res = await doFetch(url, { method: 'POST', headers, body: payload, credentials: 'include', signal: ctrl?.signal });
    } catch (e) {
      const err = new Error(timedOut ? `YouTube Music did not answer (${endpoint})` : `Network error (${endpoint}): ${e?.message || e}`);
      err.code = timedOut ? 'TIMEOUT' : 'NETWORK';
      err.retryable = true;
      throw err;
    } finally {
      timers.clearTimeout(timer);
    }
    if (!res.ok) {
      const err = httpError(res.status, `YouTube Music ${endpoint} failed (HTTP ${res.status})`);
      err.retryable = res.status >= 500;
      throw err;
    }
    try {
      return await res.json();
    } catch (e) {
      const err = new Error(`YouTube Music ${endpoint} returned invalid JSON`);
      err.code = 'BAD_RESPONSE';
      throw err;
    }
  }

  /** `retry: false` for calls that change something (playlist/create): a retry after a timeout could do it twice. */
  async function call(endpoint, body = {}, { retry = true } = {}) {
    if (!/^[a-z_/]+$/i.test(endpoint)) throw new Error(`Unknown endpoint ${endpoint}`);
    try {
      return await once(endpoint, body);
    } catch (e) {
      if (!e.retryable || !retry) throw e;
      await new Promise((r) => timers.setTimeout(r, retryDelayMs));
      return once(endpoint, body);
    }
  }

  return { call, config: () => readConfig(win) };
}
