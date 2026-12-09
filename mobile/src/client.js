// SONARA Remote — protocol and connection logic.
//
// Pure JavaScript: no React Native imports. WebSocket, fetch and timers are injected so the
// module can be tested in Node (see test/client.test.js). Protocol: docs/ARCHITECTURE.md §4.
// User-facing text comes from src/i18n (English by default).
import { t } from './i18n/index.js';

export const DEFAULT_PORT = 4870;
export const DEFAULT_ACK_TIMEOUT_MS = 5000;
// The host acks only after a command has finished. `start`, `setMood` and `skip` can wait for a Claude plan,
// discovery and loading/analysing a track, so they get a longer timeout (below the hub's 60 s pending TTL).
// `dislike` may move on to the next track as well. radio.start / radio.stop prepare the next track, and radio.search
// waits for YouTube Music.
export const LONG_ACK_TIMEOUT_MS = 55000;
export const LONG_COMMANDS = new Set(['start', 'setMood', 'skip', 'dislike', 'radio.start', 'radio.stop', 'radio.search']);
// Liveness: with no message from the server for this long, send a probe; no answer within
// DEFAULT_PROBE_TIMEOUT_MS means the link is dead (half-open socket) and we reconnect.
export const DEFAULT_IDLE_PROBE_MS = 20000;
export const DEFAULT_PROBE_TIMEOUT_MS = 5000;
export const DEFAULT_BACKOFF = { minMs: 500, maxMs: 15000, factor: 2, jitter: 0.2 };

// WebSocket close codes the server uses to say "your token is not valid" (4001 = pairing revoked).
// 1008 is NOT here: the hub uses it for "Too many remotes connected", which is temporary.
const AUTH_CLOSE_CODES = new Set([4001, 4003, 4401, 4403]);
export const TOO_MANY_REMOTES_CLOSE_CODE = 1008;

// Any request with a token works for checking it; the server checks the token before the id.
const TOKEN_CHECK_PATH = '/api/analysis/0000000000000000';

/** True for commands whose ack can take long (see LONG_ACK_TIMEOUT_MS). */
export function isLongCommand(cmd) {
  return LONG_COMMANDS.has(cmd);
}

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

/**
 * Turn whatever the user typed ("192.168.1.20", "http://192.168.1.20:4870/", " pc.local:5000 ")
 * into "host:port". Returns '' for empty input.
 */
export function normalizeHost(input, defaultPort = DEFAULT_PORT) {
  let s = String(input == null ? '' : input).trim();
  if (!s) return '';
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, ''); // drop scheme
  s = s.replace(/[/?#].*$/, ''); // drop path, query, fragment
  if (!s) return '';
  // IPv6 literal: [::1] or [::1]:4870
  if (s.startsWith('[')) {
    if (/\]:\d+$/.test(s)) return s;
    return s.endsWith(']') ? `${s}:${defaultPort}` : s;
  }
  if (/:\d+$/.test(s)) return s;
  s = s.replace(/:$/, '');
  return `${s}:${defaultPort}`;
}

export function httpBase(host) {
  return `http://${normalizeHost(host)}`;
}

export function wsUrl(host, token) {
  return `ws://${normalizeHost(host)}/ws?role=remote&token=${encodeURIComponent(token)}`;
}

/** Set (or replace) the `token` query parameter of a path or URL, keeping any fragment. */
function withTokenParam(url, token) {
  const hashAt = url.indexOf('#');
  const hash = hashAt >= 0 ? url.slice(hashAt) : '';
  const noHash = hashAt >= 0 ? url.slice(0, hashAt) : url;
  const qAt = noHash.indexOf('?');
  const path = qAt >= 0 ? noHash.slice(0, qAt) : noHash;
  const params = (qAt >= 0 ? noHash.slice(qAt + 1).split('&') : []).filter((p) => p && !/^token(=|$)/.test(p));
  params.push(`token=${encodeURIComponent(token)}`);
  return `${path}?${params.join('&')}${hash}`;
}

/**
 * Artwork URLs may be relative to the server ("/api/artwork/x") or absolute ("https://i.ytimg.com/...").
 * Server URLs under /api/ need a token: the phone's own token is added (replacing any token already in
 * the URL, so the phone never relies on someone else's token). Returns null when there is no artwork.
 */
export function resolveArtwork(url, host, token) {
  if (url == null) return null;
  const s = String(url).trim();
  if (!s) return null;
  const base = host ? httpBase(host) : null;
  const authed = (full) => (token && /^\/api\//.test(full.slice(base.length)) ? base + withTokenParam(full.slice(base.length), token) : full);
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) {
    // Absolute URL: only add our token when it points at the paired computer.
    if (base && s.toLowerCase().startsWith(base.toLowerCase() + '/')) return authed(base + s.slice(base.length));
    return s; // http:, https:, data:, file: ...
  }
  if (s.startsWith('//')) return `http:${s}`;
  if (!base) return null;
  return authed(s.startsWith('/') ? base + s : `${base}/${s}`);
}

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------

export class PairingError extends Error {
  constructor(message, kind, status, key, vars) {
    super(message);
    this.name = 'PairingError';
    this.kind = kind; // 'invalid-code' | 'bad-input' | 'unreachable' | 'rate-limited' | 'server'
    this.status = status;
    this.key = key; // i18n key, so the screen can show it again in another language
    this.vars = vars;
  }
}

function pairingError(key, vars, kind, status) {
  return new PairingError(t(key, vars || undefined), kind, status, key, vars || undefined);
}

/**
 * POST /api/pair {code} -> {token}. Resolves to { host, token }, rejects with PairingError.
 */
export async function pair(hostInput, code, { fetch: fetchImpl, timeoutMs = 8000, setTimeout: st, clearTimeout: ct } = {}) {
  const doFetch = fetchImpl || globalThis.fetch;
  const setT = st || globalThis.setTimeout;
  const clearT = ct || globalThis.clearTimeout;
  const host = normalizeHost(hostInput);
  const cleanCode = String(code == null ? '' : code).replace(/\D/g, '');
  if (!host) throw pairingError('pair.noAddress', null, 'bad-input');
  if (cleanCode.length !== 6) throw pairingError('pair.codeDigits', null, 'bad-input');

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setT(() => {
      if (controller) controller.abort();
      reject(pairingError('pair.noAnswer', { host }, 'unreachable'));
    }, timeoutMs);
  });

  let res;
  try {
    res = await Promise.race([
      doFetch(`http://${host}/api/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ code: cleanCode }),
        signal: controller ? controller.signal : undefined,
      }),
      timeout,
    ]);
  } catch (err) {
    clearT(timer);
    if (err instanceof PairingError) throw err;
    throw pairingError('pair.unreachable', { host }, 'unreachable');
  }
  clearT(timer);

  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }

  if (res.ok && body && typeof body.token === 'string' && body.token) {
    return { host, token: body.token };
  }
  const status = res.status;
  if (status === 400 || status === 401 || status === 403) {
    throw pairingError('pair.invalidCode', null, 'invalid-code', status);
  }
  if (status === 429) {
    throw pairingError('pair.rateLimited', null, 'rate-limited', status);
  }
  if (res.ok) {
    throw pairingError('pair.noToken', null, 'server', status);
  }
  throw pairingError('pair.serverError', { status }, 'server', status);
}

// ---------------------------------------------------------------------------
// Throttle (leading + trailing, latest arguments win)
// ---------------------------------------------------------------------------

export function throttle(fn, intervalMs = 100, timers = {}) {
  const now = timers.now || (() => Date.now());
  const setT = timers.setTimeout || ((f, ms) => globalThis.setTimeout(f, ms));
  const clearT = timers.clearTimeout || ((t) => globalThis.clearTimeout(t));
  let last = -Infinity;
  let timer = null;
  let pendingArgs = null;

  const run = () => {
    timer = null;
    const args = pendingArgs;
    pendingArgs = null;
    last = now();
    fn(...args);
  };

  function throttled(...args) {
    const elapsed = now() - last;
    pendingArgs = args;
    if (elapsed >= intervalMs && timer == null) {
      run();
    } else if (timer == null) {
      timer = setT(run, Math.max(0, intervalMs - elapsed));
    }
  }
  throttled.flush = () => {
    if (timer != null) {
      clearT(timer);
      run();
    }
  };
  throttled.cancel = () => {
    if (timer != null) clearT(timer);
    timer = null;
    pendingArgs = null;
  };
  throttled.pending = () => timer != null;
  return throttled;
}

// ---------------------------------------------------------------------------
// Backoff
// ---------------------------------------------------------------------------

export function backoffDelay(attempt, { minMs, maxMs, factor, jitter } = DEFAULT_BACKOFF, random = Math.random) {
  const base = Math.min(maxMs, minMs * Math.pow(factor, Math.max(0, attempt)));
  const j = jitter ? base * jitter * (random() * 2 - 1) : 0;
  return Math.max(0, Math.round(Math.min(maxMs, base + j)));
}

function makeId(random) {
  const c = globalThis.crypto;
  if (!random && c && typeof c.randomUUID === 'function') return c.randomUUID();
  const r = random || Math.random;
  const hex = [];
  for (let i = 0; i < 32; i++) hex.push(Math.floor(r() * 16).toString(16));
  hex[12] = '4';
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const h = hex.join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ---------------------------------------------------------------------------
// Remote client
// ---------------------------------------------------------------------------

export class CommandError extends Error {
  constructor(message, kind, cmd) {
    super(message);
    this.name = 'CommandError';
    this.kind = kind; // 'rejected' | 'timeout' | 'offline' | 'host-offline' | 'disconnected'
    this.cmd = cmd;
  }
}

/**
 * Connection status values:
 *   'idle'          not started / disconnected on purpose
 *   'connecting'    first attempt in progress
 *   'connected'     socket open
 *   'reconnecting'  waiting for / attempting a retry after the socket dropped
 *   'unauthorized'  the server rejected our token; needs pairing again (no auto-retry)
 */
export function createRemoteClient(options = {}) {
  const WS = options.WebSocket || globalThis.WebSocket;
  const setT = options.setTimeout || ((f, ms) => globalThis.setTimeout(f, ms));
  const clearT = options.clearTimeout || ((t) => globalThis.clearTimeout(t));
  const now = options.now || (() => Date.now());
  const random = options.random;
  const ackTimeoutMs = options.ackTimeoutMs || DEFAULT_ACK_TIMEOUT_MS;
  const longAckTimeoutMs = options.longAckTimeoutMs || LONG_ACK_TIMEOUT_MS;
  const idleProbeMs = options.idleProbeMs === undefined ? DEFAULT_IDLE_PROBE_MS : options.idleProbeMs; // 0 = off
  const probeTimeoutMs = options.probeTimeoutMs || DEFAULT_PROBE_TIMEOUT_MS;
  const doFetch = options.fetch || (typeof globalThis.fetch === 'function' ? (...a) => globalThis.fetch(...a) : null);
  const backoff = { ...DEFAULT_BACKOFF, ...(options.backoff || {}) };

  const listeners = new Set();
  const pending = new Map(); // id -> { resolve, reject, timer, cmd }

  let host = null;
  let token = null;
  let ws = null;
  let retryTimer = null;
  let attempt = 0;
  let wanted = false;
  let generation = 0; // bumped on connect/disconnect; async results from an older generation are ignored
  let liveTimer = null; // idle timer, or the probe's answer deadline while `probing`
  let probing = false;
  let tokenCheck = null; // generation of the token check in flight, if any

  let snapshot = {
    status: 'idle',
    host: null,
    hostConnected: null, // null = unknown yet
    state: null,
    stateVersion: 0,
    stateAt: 0,
    attempt: 0,
    nextRetryAt: null,
    lastCloseCode: null,
  };

  function update(patch) {
    snapshot = { ...snapshot, ...patch };
    for (const l of [...listeners]) {
      try {
        l(snapshot);
      } catch (err) {
        // A broken listener must not break the connection.
        if (options.onListenerError) options.onListenerError(err);
      }
    }
  }

  function rejectAll(kind, message) {
    for (const [id, p] of pending) {
      clearT(p.timer);
      pending.delete(id);
      p.reject(new CommandError(message, kind, p.cmd));
    }
  }

  function detach(sock) {
    if (!sock) return;
    sock.onopen = sock.onmessage = sock.onerror = sock.onclose = null;
  }

  function cancelRetry() {
    if (retryTimer != null) {
      clearT(retryTimer);
      retryTimer = null;
    }
  }

  function scheduleRetry() {
    if (!wanted) return;
    cancelRetry();
    const delay = backoffDelay(attempt, backoff, random);
    attempt += 1;
    update({ status: 'reconnecting', attempt, nextRetryAt: now() + delay });
    retryTimer = setT(() => {
      retryTimer = null;
      open();
    }, delay);
  }

  function handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(typeof raw === 'string' ? raw : String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'hello':
        break;
      case 'hostStatus':
        update({ hostConnected: !!msg.connected });
        break;
      case 'state':
        if (msg.state && typeof msg.state === 'object') {
          // Receiving state proves the host is there.
          update({
            state: msg.state,
            stateVersion: snapshot.stateVersion + 1,
            stateAt: now(),
            hostConnected: snapshot.hostConnected == null ? true : snapshot.hostConnected,
          });
        }
        break;
      case 'ack': {
        const p = pending.get(msg.id);
        if (!p) return;
        clearT(p.timer);
        pending.delete(msg.id);
        if (msg.ok) p.resolve(msg);
        // The host's error stays raw English here (live.js isUnknownCommandError matches it); remote.js notify
        // shows it in the phone's language through i18n/host.js hostText.
        else p.reject(new CommandError(msg.error ? String(msg.error) : t('cmd.rejected'), 'rejected', p.cmd));
        break;
      }
      default:
        break;
    }
  }

  // ---- liveness (half-open sockets) ----
  // React Native does not expose WebSocket pings to JS, so liveness is judged by message traffic. When the
  // server has been quiet for idleProbeMs we send a probe the hub answers itself (a command with an empty
  // name gets an immediate `ack` "Invalid command" and never reaches the host). Any incoming message counts
  // as an answer. No answer within probeTimeoutMs: the socket is dead, drop it and reconnect.

  function clearLive() {
    if (liveTimer != null) clearT(liveTimer);
    liveTimer = null;
    probing = false;
  }

  function armIdle() {
    clearLive();
    if (!idleProbeMs || !ws || snapshot.status !== 'connected') return;
    liveTimer = setT(() => {
      liveTimer = null;
      probeLink();
    }, idleProbeMs);
  }

  function probeLink() {
    if (!ws || snapshot.status !== 'connected' || probing) return;
    clearLive();
    probing = true;
    const sock = ws;
    try {
      sock.send(JSON.stringify({ type: 'command', id: `probe-${makeId(random)}`, cmd: '', args: {} }));
    } catch {
      dropSocket(sock, null);
      return;
    }
    liveTimer = setT(() => {
      liveTimer = null;
      probing = false;
      if (ws === sock) dropSocket(sock, null);
    }, probeTimeoutMs);
  }

  /** Give up on a socket (closed or found dead) and reconnect. */
  function dropSocket(sock, code) {
    if (ws !== sock) return;
    detach(sock);
    ws = null;
    clearLive();
    try {
      sock.close(1000, 'stale');
    } catch {
      /* ignore */
    }
    rejectAll('disconnected', t('cmd.lost'));
    update({ hostConnected: null, lastCloseCode: code });
    scheduleRetry();
  }

  // ---- token rejected ----

  function markUnauthorized(code) {
    wanted = false;
    cancelRetry();
    clearLive();
    if (ws) {
      const sock = ws;
      ws = null;
      detach(sock);
      try {
        sock.close(1000, 'unauthorized');
      } catch {
        /* ignore */
      }
    }
    rejectAll('disconnected', t('cmd.unpaired'));
    update({ status: 'unauthorized', hostConnected: null, lastCloseCode: code, nextRetryAt: null });
  }

  /**
   * The server rejects a bad or revoked token during the HTTP upgrade (401), before a WebSocket exists,
   * so the socket only reports a generic close (1006). Ask an authenticated HTTP endpoint with the same
   * token: 401 means the pairing is gone; anything else (other status, network error) means keep retrying.
   */
  function checkToken() {
    if (!doFetch || !host || !token || tokenCheck === generation) return;
    const gen = generation;
    const checkedHost = host;
    const checkedToken = token;
    tokenCheck = gen;
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let timedOut = false;
    const timer = setT(() => {
      timedOut = true;
      if (controller) controller.abort();
    }, probeTimeoutMs);
    const done = () => {
      clearT(timer);
      if (tokenCheck === gen) tokenCheck = null;
    };
    let req;
    try {
      req = Promise.resolve(
        doFetch(`http://${checkedHost}${TOKEN_CHECK_PATH}`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${checkedToken}`, Accept: 'application/json' },
          signal: controller ? controller.signal : undefined,
        })
      );
    } catch {
      done();
      return;
    }
    req.then(
      (res) => {
        done();
        if (timedOut || gen !== generation || !wanted) return;
        if (res && res.status === 401 && snapshot.status !== 'connected') markUnauthorized(401);
      },
      () => done()
    );
  }

  function open() {
    if (!wanted || !host || !token) return;
    let sock;
    try {
      sock = new WS(wsUrl(host, token));
    } catch {
      scheduleRetry();
      return;
    }
    ws = sock;
    let opened = false;
    sock.onopen = () => {
      if (ws !== sock) return;
      opened = true;
      attempt = 0;
      update({ status: 'connected', attempt: 0, nextRetryAt: null, lastCloseCode: null });
      armIdle();
    };
    sock.onmessage = (ev) => {
      if (ws !== sock) return;
      armIdle(); // the link is alive
      handleMessage(ev && 'data' in ev ? ev.data : ev);
    };
    sock.onerror = () => {
      // onclose follows; nothing to do here.
    };
    sock.onclose = (ev) => {
      if (ws !== sock) return;
      const code = ev && typeof ev.code === 'number' ? ev.code : null;
      const reason = ev && ev.reason != null ? String(ev.reason) : '';
      if (code != null && AUTH_CLOSE_CODES.has(code)) {
        markUnauthorized(code);
        return;
      }
      if (!opened && /\b401\b/.test(reason)) {
        // e.g. OkHttp: "Expected HTTP 101 response but was '401 Unauthorized'"
        markUnauthorized(401);
        return;
      }
      dropSocket(sock, code);
      if (!opened) checkToken();
    };
  }

  function stopSocket() {
    cancelRetry();
    clearLive();
    if (ws) {
      const sock = ws;
      ws = null;
      detach(sock);
      try {
        sock.close(1000, 'bye');
      } catch {
        /* ignore */
      }
    }
  }

  return {
    /** Current snapshot (immutable; replaced on every change). */
    getSnapshot: () => snapshot,

    /** listener(snapshot) on every change. Returns an unsubscribe function. */
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    /** Connect (or reconnect to a different host/token). */
    connect(nextHost, nextToken) {
      stopSocket();
      rejectAll('disconnected', t('cmd.reconnecting'));
      generation += 1;
      host = normalizeHost(nextHost);
      token = nextToken;
      wanted = true;
      attempt = 0;
      update({ status: 'connecting', host, hostConnected: null, attempt: 0, nextRetryAt: null, lastCloseCode: null });
      open();
    },

    /**
     * Retry right away (e.g. when the app returns to the foreground). When a socket looks connected,
     * check that it is really alive (the computer may have slept without closing it).
     */
    retryNow() {
      if (!wanted) return;
      if (ws) {
        if (snapshot.status === 'connected') probeLink();
        return;
      }
      cancelRetry();
      open();
    },

    /** Disconnect on purpose; no auto-reconnect. Keeps the last state for display unless clear=true. */
    disconnect({ clear = false } = {}) {
      wanted = false;
      generation += 1;
      stopSocket();
      rejectAll('disconnected', t('cmd.disconnected'));
      update({
        status: 'idle',
        hostConnected: null,
        nextRetryAt: null,
        ...(clear ? { host: null, state: null, stateVersion: snapshot.stateVersion + 1 } : {}),
      });
      if (clear) {
        host = null;
        token = null;
      }
    },

    /**
     * Send a command. Resolves with the ack, rejects with CommandError
     * ('offline' | 'host-offline' | 'rejected' | 'timeout' | 'disconnected').
     * The ack timeout is LONG_ACK_TIMEOUT_MS for LONG_COMMANDS, otherwise ackTimeoutMs;
     * `opts.timeoutMs` overrides both.
     */
    send(cmd, args = {}, opts = {}) {
      const timeoutMs = (opts && opts.timeoutMs) || (isLongCommand(cmd) ? longAckTimeoutMs : ackTimeoutMs);
      if (!ws || snapshot.status !== 'connected') {
        return Promise.reject(new CommandError(t('cmd.offline'), 'offline', cmd));
      }
      if (snapshot.hostConnected === false) {
        return Promise.reject(new CommandError(t('cmd.hostOffline'), 'host-offline', cmd));
      }
      const id = makeId(random);
      const msg = { type: 'command', id, cmd, args: args || {} };
      return new Promise((resolve, reject) => {
        const timer = setT(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          reject(
            new CommandError(
              isLongCommand(cmd)
                ? t('cmd.stillWorking')
                : t('cmd.noAnswer'),
              'timeout',
              cmd
            )
          );
          // A missing ack may mean a dead link: check it now instead of waiting for the idle timer.
          probeLink();
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer, cmd });
        try {
          ws.send(JSON.stringify(msg));
        } catch {
          clearT(timer);
          pending.delete(id);
          reject(new CommandError(t('cmd.offline'), 'offline', cmd));
        }
      });
    },

    /** Number of commands waiting for an ack (for tests / debugging). */
    pendingCount: () => pending.size,
  };
}

/** Human-readable connection line for the UI. */
export function describeConnection(snap, nowMs = Date.now()) {
  switch (snap.status) {
    case 'connected':
      if (snap.hostConnected === false) return t('conn.waitingHost');
      return t('conn.connected');
    case 'connecting':
      return t('conn.connecting');
    case 'reconnecting': {
      const secs = snap.nextRetryAt ? Math.max(0, Math.ceil((snap.nextRetryAt - nowMs) / 1000)) : 0;
      if (snap.lastCloseCode === TOO_MANY_REMOTES_CLOSE_CODE) {
        return secs > 0
          ? t('conn.tooManyIn', { secs })
          : t('conn.tooMany');
      }
      return secs > 0 ? t('conn.lostIn', { secs }) : t('conn.lost');
    }
    case 'unauthorized':
      return t('conn.unauthorized');
    default:
      return t('conn.idle');
  }
}

/** "m:ss" or "h:mm:ss". */
export function formatTime(totalSeconds) {
  if (totalSeconds == null || !isFinite(totalSeconds) || totalSeconds < 0) return '0:00';
  const s = Math.floor(totalSeconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
