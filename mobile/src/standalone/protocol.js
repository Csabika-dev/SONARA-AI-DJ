// SONARA standalone bridge protocol: React Native <-> the engine WebView (window.ReactNativeWebView.postMessage one
// way, webView.postMessage / injectJavaScript the other). Both sides speak it, so this module is pure JavaScript
// with no React Native or DOM imports: the RN app imports it, mobile/standalone/main.js bundles it into the page,
// and the Node tests run it directly.
//
// Envelope (one JSON string per message):
//   { sonara: 1, kind: 'req', id, type, payload }            a request; the other side answers once
//   { sonara: 1, kind: 'res', id, ok: true, payload }         the answer
//   { sonara: 1, kind: 'res', id, ok: false, error }          a failed request (error is a short English string)
//   { sonara: 1, kind: 'evt', type, payload }                 fire and forget (DJState, progress, logs)
// Requests time out (DEFAULT_TIMEOUT_MS, or per type) and messages above MAX_MESSAGE_CHARS are refused before they
// are sent: big data (audio) never crosses the bridge, it moves as files (see mobile/src/standalone/trackCache.js).

export const PROTOCOL_VERSION = 1;
export const MAX_MESSAGE_CHARS = 2 * 1024 * 1024; // 2 M characters: a page of the library, an analysis, a plan
export const MAX_ERROR_CHARS = 300;
export const DEFAULT_TIMEOUT_MS = 20_000;

export class BridgeError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'BridgeError';
    this.code = code; // 'TIMEOUT' | 'TOO_LARGE' | 'REMOTE' | 'CLOSED' | 'NO_HANDLER' | 'BAD_MESSAGE'
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const short = (v) => String(v ?? '').slice(0, MAX_ERROR_CHARS);

/** Message object -> JSON string, or throws BridgeError('TOO_LARGE'). */
export function encodeMessage(msg, maxChars = MAX_MESSAGE_CHARS) {
  const text = JSON.stringify({ sonara: PROTOCOL_VERSION, ...msg });
  if (text.length > maxChars) {
    throw new BridgeError(`Bridge message too large (${text.length} characters, limit ${maxChars})`, 'TOO_LARGE');
  }
  return text;
}

/** JSON string (or an already parsed object) -> a valid envelope, or null for anything else (other scripts' messages). */
export function decodeMessage(data, maxChars = MAX_MESSAGE_CHARS) {
  let msg = data;
  if (typeof data === 'string') {
    if (data.length > maxChars) return null;
    try {
      msg = JSON.parse(data);
    } catch {
      return null;
    }
  }
  if (!isObj(msg) || msg.sonara !== PROTOCOL_VERSION) return null;
  if (msg.kind === 'req') return typeof msg.type === 'string' && msg.id != null ? msg : null;
  if (msg.kind === 'res') return msg.id != null && typeof msg.ok === 'boolean' ? msg : null;
  if (msg.kind === 'evt') return typeof msg.type === 'string' ? msg : null;
  return null;
}

/**
 * createBridgeEndpoint({ post, handlers, onEvent, timers, timeoutFor, idPrefix })
 *  - post(text): sends one encoded message to the other side
 *  - handlers: { [type]: async (payload) => result } for requests from the other side
 *  - onEvent(type, payload): events from the other side
 *  - timeoutFor(type): ms before a request of that type gives up (default DEFAULT_TIMEOUT_MS; 0 = never)
 * Returns { request(type, payload, { timeoutMs }), emit(type, payload), receive(data), close(reason), pending() }.
 * receive() is fed every raw message; it never throws.
 */
export function createBridgeEndpoint({
  post,
  handlers = {},
  onEvent = () => {},
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) },
  timeoutFor = () => DEFAULT_TIMEOUT_MS,
  idPrefix = 'm',
  maxChars = MAX_MESSAGE_CHARS,
} = {}) {
  if (typeof post !== 'function') throw new TypeError('createBridgeEndpoint needs post(text)');
  const waiting = new Map(); // id -> { resolve, reject, timer, type }
  let seq = 0;
  let closed = false;

  function send(msg) {
    post(encodeMessage(msg, maxChars));
  }

  function request(type, payload = null, { timeoutMs } = {}) {
    if (closed) return Promise.reject(new BridgeError('The bridge is closed', 'CLOSED'));
    seq += 1;
    const id = `${idPrefix}${seq}`;
    const limit = timeoutMs ?? timeoutFor(type) ?? DEFAULT_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = limit > 0
        ? timers.setTimeout(() => {
          if (!waiting.has(id)) return;
          waiting.delete(id);
          reject(new BridgeError(`${type} got no answer within ${Math.round(limit / 1000)} s`, 'TIMEOUT'));
        }, limit)
        : null;
      waiting.set(id, { resolve, reject, timer, type });
      try {
        send({ kind: 'req', id, type, payload });
      } catch (err) {
        if (timer !== null) timers.clearTimeout(timer);
        waiting.delete(id);
        reject(err instanceof BridgeError ? err : new BridgeError(short(err?.message || err), 'CLOSED'));
      }
    });
  }

  function emit(type, payload = null) {
    if (closed) return false;
    try {
      send({ kind: 'evt', type, payload });
      return true;
    } catch {
      return false; // too large or the other side is gone: events are best effort
    }
  }

  function answer(id, result) {
    try {
      send({ kind: 'res', id, ok: true, payload: result === undefined ? null : result });
    } catch (err) {
      // The answer itself was too large: tell the caller instead of leaving it to time out.
      try { send({ kind: 'res', id, ok: false, error: short(err?.message || err) }); } catch { /* gone */ }
    }
  }

  async function handle(msg) {
    const fn = Object.hasOwn(handlers, msg.type) ? handlers[msg.type] : null;
    if (typeof fn !== 'function') {
      try { send({ kind: 'res', id: msg.id, ok: false, error: `No handler for ${short(msg.type)}` }); } catch { /* gone */ }
      return;
    }
    try {
      answer(msg.id, await fn(msg.payload ?? null));
    } catch (err) {
      try { send({ kind: 'res', id: msg.id, ok: false, error: short(err?.message || err || 'failed') }); } catch { /* gone */ }
    }
  }

  function receive(data) {
    const msg = decodeMessage(data, maxChars);
    if (!msg || closed) return;
    if (msg.kind === 'req') {
      handle(msg);
    } else if (msg.kind === 'res') {
      const w = waiting.get(msg.id);
      if (!w) return; // late answer after a timeout
      waiting.delete(msg.id);
      if (w.timer !== null) timers.clearTimeout(w.timer);
      if (msg.ok) w.resolve(msg.payload ?? null);
      else w.reject(new BridgeError(short(msg.error || `${w.type} failed`), 'REMOTE'));
    } else {
      try { onEvent(msg.type, msg.payload ?? null); } catch { /* a listener's own problem */ }
    }
  }

  /** Rejects everything still waiting (the WebView reloaded or the app is leaving standalone mode). */
  function close(reason = 'The bridge closed') {
    closed = true;
    for (const [id, w] of waiting) {
      if (w.timer !== null) timers.clearTimeout(w.timer);
      waiting.delete(id);
      w.reject(new BridgeError(reason, 'CLOSED'));
    }
  }

  return { request, emit, receive, close, pending: () => waiting.size };
}
