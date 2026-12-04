// The MCP server's connection to a running SONARA server (docs/FREE-AI.md §3.1).
//   GET /api/host-token (loopback only) → the host token, kept in memory, never logged or returned
//   WS  /ws?role=agent&token=…         → hello, hostStatus, state broadcasts; commands and their acks
//   GET /api/library, /api/yt/search   → Bearer host token
// Lazy: nothing happens until the first call; after a drop the next call reconnects. After IDLE_CLOSE_MS without a
// call the socket closes, so idle Claude sessions don't hold one of the hub's agent slots. Every I/O dependency is
// injectable so tests run without a network.

import { randomUUID } from 'node:crypto';
import { isLoopbackUrl } from '../src/ai/localLlm.js';

export const DEFAULT_SONARA_URL = 'http://127.0.0.1:4870';
export const ACK_TIMEOUT_MS = 10_000;
export const STATE_WAIT_MS = 3_000;
const CONNECT_TIMEOUT_MS = 5_000;
const HTTP_TIMEOUT_MS = 15_000;

/** Close the agent connection after this long without a tool call (frees a hub slot); the next call reconnects. */
export const IDLE_CLOSE_MS = 3 * 60_000;

/** The page address people open, for an origin such as http://127.0.0.1:5000 → http://localhost:5000. */
export function pageUrlFor(origin = DEFAULT_SONARA_URL) {
  let port = '';
  try { port = new URL(origin).port; } catch { port = new URL(DEFAULT_SONARA_URL).port; }
  return `http://localhost${port ? `:${port}` : ''}`;
}

/** Plain-language messages for the person using the Claude app, naming the SONARA page at `origin`. */
export function messagesFor(origin = DEFAULT_SONARA_URL) {
  const page = pageUrlFor(origin);
  return Object.freeze({
    serverDown: `SONARA isn't running. Start it with \`npm start\` (in the Sonara folder, or double-click Start SONARA) and open ${page}.`,
    hostMissing: `Open ${page} in your browser; the DJ runs in that page.`,
    refused: "SONARA refused the connection. Make sure this is an up-to-date SONARA (it needs the agent connection) and that SONARA_URL points at this computer.",
    lost: 'The connection to SONARA dropped. Try again; if it keeps happening, restart SONARA.',
    timeout: "SONARA didn't answer in time. Check that the SONARA page is open and responsive, then try again.",
  });
}

/** Messages for the default address (http://localhost:4870). */
export const MESSAGES = messagesFor(DEFAULT_SONARA_URL);

/** An error with a plain-language message meant for the person using the Claude app. */
export class LinkError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** Normalises SONARA_URL: must be http on this computer (127.0.0.1, localhost or [::1]). → origin | throws */
export function resolveSonaraUrl(raw = DEFAULT_SONARA_URL) {
  const value = (typeof raw === 'string' && raw.trim()) || DEFAULT_SONARA_URL;
  const trimmed = value.replace(/\/+$/, '');
  if (!isLoopbackUrl(trimmed) && !isLoopbackUrl(`${trimmed}/`)) {
    throw new Error(`SONARA_URL must point at this computer (e.g. ${DEFAULT_SONARA_URL}); got something else, refusing to start.`);
  }
  return new URL(trimmed).origin;
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * createLink({ baseUrl, fetchImpl, WebSocketImpl, timers, ackTimeoutMs, stateWaitMs, log })
 * → { command(cmd, args) → { ok, error?, result? }, status({ waitMs }) → { server, host, state }, get(path) → json, close() }
 */
export function createLink({
  baseUrl = DEFAULT_SONARA_URL,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) },
  ackTimeoutMs = ACK_TIMEOUT_MS,
  stateWaitMs = STATE_WAIT_MS,
  connectTimeoutMs = CONNECT_TIMEOUT_MS,
  idleCloseMs = IDLE_CLOSE_MS,
  makeId = () => `mcp-${randomUUID()}`,
  log = () => {},
} = {}) {
  const origin = resolveSonaraUrl(baseUrl);
  // Shadows the module-level MESSAGES: these name this link's SONARA page (its port), not the default one.
  const MESSAGES = messagesFor(origin);
  let inflight = 0; // tool calls using the link right now
  let idleTimer = null;
  let closing = false; // closeWhenIdle() asked: close once nothing is in flight
  let token = null;
  let ws = null;
  let connecting = null;
  let hostConnected = false;
  let state = null;
  const pending = new Map(); // id → { resolve, timer }
  const stateWaiters = new Set();

  async function fetchJson(path, { auth = false, retried = false } = {}) {
    let res;
    const ctrl = new AbortController();
    const timer = timers.setTimeout(() => ctrl.abort(), HTTP_TIMEOUT_MS);
    try {
      const headers = auth && token ? { Authorization: `Bearer ${token}` } : {};
      res = await fetchImpl(`${origin}${path}`, { headers, signal: ctrl.signal });
    } catch {
      throw new LinkError('server-down', MESSAGES.serverDown);
    } finally {
      timers.clearTimeout(timer);
    }
    if (res.status === 401 && auth && !retried) {
      token = null; // the token changed (server restarted with new data?): fetch it again once
      await fetchToken();
      return fetchJson(path, { auth, retried: true });
    }
    let body = null;
    try { body = await res.json(); } catch { body = null; }
    if (!res.ok) {
      const detail = isObj(body) && typeof body.error === 'string' ? body.error : `HTTP ${res.status}`;
      if (res.status === 403) throw new LinkError('refused', MESSAGES.refused);
      throw new LinkError('http', `SONARA answered: ${detail}`);
    }
    return body;
  }

  async function fetchToken() {
    const body = await fetchJson('/api/host-token');
    if (!isObj(body) || typeof body.token !== 'string' || !body.token) throw new LinkError('refused', MESSAGES.refused);
    token = body.token;
    return token;
  }

  function settleState() {
    for (const w of [...stateWaiters]) w();
  }

  function onMessage(text) {
    let msg;
    try { msg = JSON.parse(typeof text === 'string' ? text : String(text)); } catch { return; }
    if (!isObj(msg)) return;
    if (msg.type === 'hostStatus') {
      hostConnected = msg.connected === true;
      if (!hostConnected) state = null;
      settleState();
    } else if (msg.type === 'state' && isObj(msg.state)) {
      state = msg.state;
      settleState();
    } else if (msg.type === 'ack' && typeof msg.id === 'string') {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      timers.clearTimeout(entry.timer);
      const out = { ok: msg.ok === true };
      if (typeof msg.error === 'string') out.error = msg.error;
      if (isObj(msg.result)) out.result = msg.result;
      entry.resolve(out);
    }
  }

  function dropConnection(socket) {
    if (ws !== socket) return;
    ws = null;
    hostConnected = false;
    state = null;
    for (const [id, entry] of pending) {
      timers.clearTimeout(entry.timer);
      entry.resolve({ ok: false, error: MESSAGES.lost });
      pending.delete(id);
    }
    settleState();
  }

  function openSocket() {
    const wsUrl = `${origin.replace(/^http/, 'ws')}/ws?role=agent&token=${encodeURIComponent(token)}`;
    return new Promise((resolve, reject) => {
      let socket;
      try {
        socket = new WebSocketImpl(wsUrl);
      } catch {
        reject(new LinkError('refused', MESSAGES.refused));
        return;
      }
      let done = false;
      const finish = (fn) => {
        if (done) return;
        done = true;
        timers.clearTimeout(timer);
        fn();
      };
      const timer = timers.setTimeout(() => finish(() => {
        try { socket.close(); } catch { /* already closed */ }
        reject(new LinkError('timeout', MESSAGES.timeout));
      }), connectTimeoutMs);
      socket.addEventListener('message', (e) => {
        let msg = null;
        try { msg = JSON.parse(e.data); } catch { /* handled below */ }
        if (!done && isObj(msg) && msg.type === 'hello') {
          finish(() => resolve(socket));
          return;
        }
        onMessage(e.data);
      });
      socket.addEventListener('error', () => finish(() => reject(new LinkError('refused', MESSAGES.refused))));
      socket.addEventListener('close', (e) => {
        if (!done) {
          finish(() => reject(new LinkError('refused', e?.code === 1013 ? 'Too many Claude connections to SONARA right now; close one and try again.' : MESSAGES.refused)));
          return;
        }
        log('info', 'Connection to SONARA closed');
        dropConnection(socket);
      });
    });
  }

  /** Connects (token + WebSocket) unless already connected. */
  function ensureConnected() {
    if (ws) return Promise.resolve();
    if (!connecting) {
      connecting = (async () => {
        if (!token) await fetchToken();
        let socket;
        try {
          socket = await openSocket();
        } catch (err) {
          // The token may be stale (server data reset): one fresh try.
          token = null;
          await fetchToken();
          socket = await openSocket().catch(() => { throw err; });
        }
        ws = socket;
        log('info', 'Connected to SONARA');
      })().finally(() => { connecting = null; });
    }
    return connecting;
  }

  function waitForState(ms) {
    if (state || !hostConnected) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        stateWaiters.delete(done);
        timers.clearTimeout(timer);
        resolve();
      };
      const timer = timers.setTimeout(done, ms);
      stateWaiters.add(done);
    });
  }

  function closeSocket() {
    const socket = ws;
    if (socket) dropConnection(socket);
    try { socket?.close(); } catch { /* already closed */ }
  }

  function clearIdle() {
    if (idleTimer !== null) { timers.clearTimeout(idleTimer); idleTimer = null; }
  }

  /** Runs one tool call's work, tracking activity: the socket closes after idleCloseMs without any. */
  async function active(work) {
    inflight++;
    clearIdle();
    try {
      return await work();
    } finally {
      inflight--;
      if (inflight === 0) {
        if (closing) closeSocket();
        else if (ws && idleCloseMs > 0) {
          idleTimer = timers.setTimeout(() => {
            idleTimer = null;
            if (inflight === 0 && pending.size === 0 && ws) {
              log('info', 'Idle: closing the connection to SONARA until the next request');
              closeSocket();
            }
          }, idleCloseMs);
          idleTimer?.unref?.(); // an idle link never keeps the process alive
        }
      }
    }
  }

  return {
    /** Sends a host command. Never throws for SONARA-side problems: → { ok, error?, result? }. */
    command(cmd, args = {}) {
      return active(async () => {
        try {
          await ensureConnected();
        } catch (err) {
          return { ok: false, error: err instanceof LinkError ? err.message : MESSAGES.serverDown };
        }
        if (!hostConnected) return { ok: false, error: MESSAGES.hostMissing };
        const id = makeId();
        const ack = await new Promise((resolve) => {
          const timer = timers.setTimeout(() => {
            pending.delete(id);
            resolve({ ok: false, error: MESSAGES.timeout });
          }, ackTimeoutMs);
          pending.set(id, { resolve, timer });
          try {
            ws.send(JSON.stringify({ type: 'command', id, cmd, args }));
          } catch {
            pending.delete(id);
            timers.clearTimeout(timer);
            resolve({ ok: false, error: MESSAGES.lost });
          }
        });
        return ack.ok === false && ack.error === 'Host not connected' ? { ok: false, error: MESSAGES.hostMissing } : ack;
      });
    },
    /** Connection facts and the latest DJState (waits up to stateWaitMs for the first one). Never throws. */
    status({ waitMs = stateWaitMs } = {}) {
      return active(async () => {
        try {
          await ensureConnected();
        } catch (err) {
          return { server: false, host: false, state: null, error: err instanceof LinkError ? err.message : MESSAGES.serverDown };
        }
        await waitForState(waitMs);
        return { server: true, host: hostConnected, state };
      });
    },
    /** GET a token-guarded JSON route. Throws LinkError with a plain message. */
    get(path) {
      return active(async () => {
        if (!token) await fetchToken();
        return fetchJson(path, { auth: true });
      });
    },
    /** Closes the connection now (calls in flight get "connection dropped"). */
    close() {
      clearIdle();
      closeSocket();
    },
    /** Closes the connection once the calls in flight have finished (stdin ended: let their answers go out). */
    closeWhenIdle() {
      closing = true;
      clearIdle();
      if (inflight === 0) closeSocket();
    },
    /** Plain-language messages naming this link's SONARA page. */
    get messages() { return MESSAGES; },
    get origin() { return origin; },
    get connected() { return ws !== null; },
  };
}