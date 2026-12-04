// SONARA Remote — protocol and connection logic.
//
// Pure JavaScript: no React Native imports. WebSocket, fetch and timers are injected so the
// module can be tested in Node (see test/client.test.js). Protocol: docs/ARCHITECTURE.md §4.

export const DEFAULT_PORT = 4870;
export const DEFAULT_ACK_TIMEOUT_MS = 5000;
export const DEFAULT_BACKOFF = { minMs: 500, maxMs: 15000, factor: 2, jitter: 0.2 };

// WebSocket close codes the server may use to say "your token is not valid".
const AUTH_CLOSE_CODES = new Set([1008, 4001, 4003, 4401, 4403]);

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

/**
 * Artwork URLs may be relative to the server ("/api/artwork/x") or absolute ("https://i.ytimg.com/...").
 * Returns null when there is no artwork.
 */
export function resolveArtwork(url, host) {
  if (url == null) return null;
  const s = String(url).trim();
  if (!s) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s)) return s; // http:, https:, data:, file: ...
  if (s.startsWith('//')) return `http:${s}`;
  if (!host) return null;
  const base = httpBase(host);
  return s.startsWith('/') ? base + s : `${base}/${s}`;
}

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------

export class PairingError extends Error {
  constructor(message, kind, status) {
    super(message);
    this.name = 'PairingError';
    this.kind = kind; // 'invalid-code' | 'bad-input' | 'unreachable' | 'rate-limited' | 'server'
    this.status = status;
  }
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
  if (!host) throw new PairingError('Enter the address shown on your computer.', 'bad-input');
  if (cleanCode.length !== 6) throw new PairingError('The pairing code has 6 digits.', 'bad-input');

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setT(() => {
      if (controller) controller.abort();
      reject(new PairingError(`No answer from ${host}. Check the address and that your phone is on the same Wi-Fi.`, 'unreachable'));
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
    throw new PairingError(`Can't reach SONARA at ${host}. Check the address and that your phone is on the same Wi-Fi.`, 'unreachable');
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
    throw new PairingError("That code didn't work. Check the 6 digits on your computer and try again.", 'invalid-code', status);
  }
  if (status === 429) {
    throw new PairingError('Too many tries. Wait a moment, then try again.', 'rate-limited', status);
  }
  if (res.ok) {
    throw new PairingError('The computer answered, but without a pairing token. Is this a SONARA server?', 'server', status);
  }
  throw new PairingError(`The computer answered with an error (${status}). Try again.`, 'server', status);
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
  const backoff = { ...DEFAULT_BACKOFF, ...(options.backoff || {}) };

  const listeners = new Set();
  const pending = new Map(); // id -> { resolve, reject, timer, cmd }

  let host = null;
  let token = null;
  let ws = null;
  let retryTimer = null;
  let attempt = 0;
  let wanted = false;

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

  function scheduleRetry() {
    if (!wanted) return;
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
        else p.reject(new CommandError(msg.error ? String(msg.error) : "The DJ couldn't do that.", 'rejected', p.cmd));
        break;
      }
      default:
        break;
    }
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
    sock.onopen = () => {
      if (ws !== sock) return;
      attempt = 0;
      update({ status: 'connected', attempt: 0, nextRetryAt: null, lastCloseCode: null });
    };
    sock.onmessage = (ev) => {
      if (ws !== sock) return;
      handleMessage(ev && 'data' in ev ? ev.data : ev);
    };
    sock.onerror = () => {
      // onclose follows; nothing to do here.
    };
    sock.onclose = (ev) => {
      if (ws !== sock) return;
      detach(sock);
      ws = null;
      const code = ev && typeof ev.code === 'number' ? ev.code : null;
      rejectAll('disconnected', 'Connection lost before the DJ answered.');
      if (code != null && AUTH_CLOSE_CODES.has(code)) {
        wanted = false;
        update({ status: 'unauthorized', hostConnected: null, lastCloseCode: code, nextRetryAt: null });
        return;
      }
      update({ hostConnected: null, lastCloseCode: code });
      scheduleRetry();
    };
  }

  function stopSocket() {
    if (retryTimer != null) {
      clearT(retryTimer);
      retryTimer = null;
    }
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
      rejectAll('disconnected', 'Reconnecting.');
      host = normalizeHost(nextHost);
      token = nextToken;
      wanted = true;
      attempt = 0;
      update({ status: 'connecting', host, hostConnected: null, attempt: 0, nextRetryAt: null, lastCloseCode: null });
      open();
    },

    /** Retry right away (e.g. when the app returns to the foreground). */
    retryNow() {
      if (!wanted || ws) return;
      if (retryTimer != null) {
        clearT(retryTimer);
        retryTimer = null;
      }
      open();
    },

    /** Disconnect on purpose; no auto-reconnect. Keeps the last state for display unless clear=true. */
    disconnect({ clear = false } = {}) {
      wanted = false;
      stopSocket();
      rejectAll('disconnected', 'Disconnected.');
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
     */
    send(cmd, args = {}) {
      if (!ws || snapshot.status !== 'connected') {
        return Promise.reject(new CommandError('Not connected to your computer.', 'offline', cmd));
      }
      if (snapshot.hostConnected === false) {
        return Promise.reject(new CommandError('SONARA is not open on your computer.', 'host-offline', cmd));
      }
      const id = makeId(random);
      const msg = { type: 'command', id, cmd, args: args || {} };
      return new Promise((resolve, reject) => {
        const timer = setT(() => {
          if (!pending.has(id)) return;
          pending.delete(id);
          reject(new CommandError('The DJ did not answer in time.', 'timeout', cmd));
        }, ackTimeoutMs);
        pending.set(id, { resolve, reject, timer, cmd });
        try {
          ws.send(JSON.stringify(msg));
        } catch {
          clearT(timer);
          pending.delete(id);
          reject(new CommandError('Not connected to your computer.', 'offline', cmd));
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
      if (snap.hostConnected === false) return 'Connected — waiting for SONARA to open on your computer';
      return 'Connected';
    case 'connecting':
      return 'Connecting…';
    case 'reconnecting': {
      const secs = snap.nextRetryAt ? Math.max(0, Math.ceil((snap.nextRetryAt - nowMs) / 1000)) : 0;
      return secs > 0 ? `Connection lost — trying again in ${secs}s` : 'Connection lost — trying again…';
    }
    case 'unauthorized':
      return 'This phone is no longer paired. Enter a new code.';
    default:
      return 'Not connected';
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
