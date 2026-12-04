// Fakes for the SONARA Capture tests: a window with postMessage, chrome.* runtime ports, and a vm loader for the
// extension's classic scripts.
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const EXT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'extension');

export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** Wait until `pred()` is truthy (polling), or throw after `ms`. */
export async function waitFor(pred, ms = 2000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = pred();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await tick(5);
  }
}

/** A window whose postMessage delivers (asynchronously, structured-cloned) to its own 'message' listeners. */
export function fakeWindow(origin = 'http://localhost:4870') {
  const listeners = new Set();
  const win = {
    location: { origin },
    posted: [],
    addEventListener(type, fn) {
      if (type === 'message') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'message') listeners.delete(fn);
    },
    postMessage(data, targetOrigin) {
      win.posted.push({ data, targetOrigin });
      const clone = structuredClone(data);
      setTimeout(() => {
        for (const fn of [...listeners]) fn({ source: win, data: clone, origin });
      }, 0);
    },
    /** Deliver a message as if sent by another window (`source`). */
    deliverFrom(source, data) {
      for (const fn of [...listeners]) fn({ source, data, origin });
    },
    get listenerCount() {
      return listeners.size;
    },
  };
  win.top = win;
  return win;
}

/**
 * Minimal extension stand-in on a fake window: answers hello with ready and routes requests to `handlers[type]`
 * (return a value → ok response; throw {code,message} → error response; return NO_REPLY → nothing).
 */
export const NO_REPLY = Symbol('no reply');
export function fakeExtension(win, handlers = {}, { version = '1.0.0' } = {}) {
  const received = [];
  const fn = async (event) => {
    const m = event.data;
    if (!m || m.source !== 'sonara-page') return;
    received.push(m);
    if (m.type === 'hello') return win.postMessage({ source: 'sonara-ext', type: 'ready', version }, '*');
    const h = handlers[m.type];
    if (!h) return;
    try {
      const result = await h(m);
      if (result === NO_REPLY) return;
      win.postMessage({ source: 'sonara-ext', type: 'response', id: m.id, ok: true, result }, '*');
    } catch (err) {
      win.postMessage({ source: 'sonara-ext', type: 'response', id: m.id, ok: false, error: { code: err.code, message: err.message } }, '*');
    }
  };
  win.addEventListener('message', fn);
  return {
    received,
    push(msg) {
      win.postMessage({ source: 'sonara-ext', ...msg }, '*');
    },
    remove() {
      win.removeEventListener('message', fn);
    },
  };
}

export function chromeEvent() {
  const fns = [];
  return {
    addListener: (f) => fns.push(f),
    removeListener: (f) => {
      const i = fns.indexOf(f);
      if (i >= 0) fns.splice(i, 1);
    },
    fire: (...args) => fns.map((f) => f(...args)),
    get count() {
      return fns.length;
    },
  };
}

/**
 * A connected pair of runtime ports. `a` is one side (e.g. given to the service worker's onConnect), `b` the
 * other (the content script). Messages are JSON-cloned and delivered asynchronously.
 */
export function portPair(name, sender) {
  const mk = () => ({ name, sender, onMessage: chromeEvent(), onDisconnect: chromeEvent(), sent: [], connected: true });
  const a = mk();
  const b = mk();
  const link = (from, to) => {
    from.postMessage = (msg) => {
      if (!from.connected) throw new Error('Attempting to use a disconnected port object');
      from.sent.push(msg);
      const clone = JSON.parse(JSON.stringify(msg));
      setTimeout(() => {
        if (to.connected) to.onMessage.fire(clone, to);
      }, 0);
    };
    from.disconnect = () => {
      if (!from.connected) return;
      from.connected = false;
      to.connected = false;
      setTimeout(() => to.onDisconnect.fire(to), 0);
    };
  };
  link(a, b);
  link(b, a);
  return { a, b };
}

/** Run extension classic scripts (paths relative to extension/) in a fresh vm context built from `globals`. */
export function loadScripts(files, globals) {
  const ctx = vm.createContext({ console, setTimeout, clearTimeout, setInterval, clearInterval, structuredClone, queueMicrotask, ...globals });
  ctx.self = ctx;
  for (const f of files) vm.runInContext(readFileSync(join(EXT_DIR, f), 'utf8'), ctx, { filename: f });
  return ctx;
}

/** Interval/timeout tracker so a test can stop everything a script started. */
export function trackedTimers() {
  const intervals = new Set();
  const timeouts = new Set();
  return {
    setInterval: (fn, ms) => {
      const id = setInterval(fn, ms);
      intervals.add(id);
      return id;
    },
    clearInterval: (id) => {
      intervals.delete(id);
      clearInterval(id);
    },
    setTimeout: (fn, ms) => {
      const id = setTimeout(() => {
        timeouts.delete(id);
        fn();
      }, ms);
      timeouts.add(id);
      return id;
    },
    clearTimeout: (id) => {
      timeouts.delete(id);
      clearTimeout(id);
    },
    clearAll() {
      for (const id of intervals) clearInterval(id);
      for (const id of timeouts) clearTimeout(id);
      intervals.clear();
      timeouts.clear();
    },
  };
}
