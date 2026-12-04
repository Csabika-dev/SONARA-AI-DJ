// MAIN-world storage client. Talks to the ISOLATED-world bridge (bridge.js) over window.postMessage and keeps a
// synchronous, localStorage-like mirror of the small `sonara.*` keys (DJSession's storage get/set is synchronous).
// Analysis cache entries (`sonara.ytm.a.*`) are not mirrored; use getAsync/setAsync for them.
//
// Envelope (same window, both directions): { sonara: 1, secret, kind: 'cmd'|'res'|'evt', id?, type, payload, ok?, error? }

export const STORAGE_PREFIX = 'sonara.';
export const UNMIRRORED_PREFIX = 'sonara.ytm.a.';
export const MSG = {
  HELLO: 'bridge-hello',
  PING: 'bridge-ping',
  GET: 'storage-get',
  SET: 'storage-set',
  REMOVE: 'storage-remove',
  TOGGLE_PANEL: 'toggle-panel',
  LLM: 'llm-request', // local AI planner: relayed by the bridge to the background (src/ai/llmService.js)
};

/** How long the MAIN world waits for a local-AI reply (the first request may load a model from disk). */
export const LLM_TIMEOUT_MS = 130_000;

export function isStorageKey(key) {
  return typeof key === 'string' && key.startsWith(STORAGE_PREFIX) && key.length > STORAGE_PREFIX.length && key.length <= 200;
}

/** The extension's own base URL as runtime.getURL('') gives it: chrome-extension://<id>/ or moz-extension://<uuid>/. */
export function isExtensionBase(url) {
  return typeof url === 'string' && /^(chrome|moz)-extension:\/\/[a-z0-9-]+\/$/i.test(url);
}

function codeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * @returns {{ ready(): Promise<{ extBase, version }>, get(key): string|null, set(key, value): void,
 *   getAsync(key): Promise<any>, setAsync(key, value): Promise<void>, remove(keys): Promise<void>,
 *   on(type, fn): () => void, isReady(): boolean }}
 */
export function createStorageClient({ win = globalThis.window, timeoutMs = 5000, timers = globalThis, log = () => {} } = {}) {
  const mirror = new Map();
  const pending = new Map(); // id → { resolve, reject, timer }
  const listeners = new Map(); // evt type → Set<fn>
  let secret = null;
  let info = null;
  let readyPromise = null;
  let helloWaiters = [];
  let nextId = 1;
  let disposed = false;
  let tampered = false;
  const writes = new Map(); // key → { value, inFlight }

  const origin = () => win?.location?.origin || '*';

  function post(msg) {
    win.postMessage(msg, origin());
  }

  function onMessage(e) {
    if (e.source !== win) return;
    const d = e.data;
    if (!d || typeof d !== 'object' || d.sonara !== 1 || typeof d.type !== 'string') return;
    if (d.kind === 'evt' && d.type === MSG.HELLO) {
      // First valid hello wins. Its extBase must be an extension origin (it becomes the analyzer frame's URL).
      // A later hello with a different secret or extBase means another script is impersonating the bridge:
      // stop using extension storage (the in-memory mirror keeps working) and report it.
      const p = d.payload || {};
      if (typeof p.secret !== 'string' || !/^[0-9a-f]{32}$/.test(p.secret) || d.secret !== p.secret) return;
      const extBase = typeof p.extBase === 'string' ? p.extBase : '';
      if (!isExtensionBase(extBase)) return;
      if (!secret) {
        secret = p.secret;
        info = { extBase, version: typeof p.version === 'string' ? p.version : '' };
        const waiters = helloWaiters;
        helloWaiters = [];
        for (const w of waiters) w(info);
      } else if (!tampered && (p.secret !== secret || extBase !== info.extBase)) {
        tampered = true;
        log('warn', 'A second, different SONARA storage bridge answered: extension storage disabled for this page');
        for (const req of pending.values()) {
          timers.clearTimeout(req.timer);
          req.reject(codeError('TAMPERED', 'Storage bridge conflict'));
        }
        pending.clear();
      }
      return;
    }
    if (!secret || tampered || d.secret !== secret) return;
    if (d.kind === 'res') {
      const p = pending.get(d.id);
      if (!p) return;
      pending.delete(d.id);
      timers.clearTimeout(p.timer);
      if (d.ok) p.resolve(d.payload);
      else p.reject(codeError(d.code || 'STORAGE', d.error || 'Storage request failed'));
      return;
    }
    if (d.kind === 'evt') {
      for (const fn of [...(listeners.get(d.type) || [])]) {
        try {
          fn(d.payload);
        } catch (err) {
          log('warn', `storage event handler failed: ${err?.message || err}`);
        }
      }
    }
  }
  win.addEventListener('message', onMessage);

  function request(type, payload, waitMs = timeoutMs) {
    if (disposed) return Promise.reject(codeError('DISPOSED', 'Storage client disposed'));
    if (!secret) return Promise.reject(codeError('NO_BRIDGE', 'Storage bridge not connected'));
    if (tampered) return Promise.reject(codeError('TAMPERED', 'Storage bridge conflict'));
    const id = `s${nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = timers.setTimeout(() => {
        pending.delete(id);
        reject(codeError('TIMEOUT', `Storage ${type} timed out`));
      }, waitMs);
      pending.set(id, { resolve, reject, timer });
      post({ sonara: 1, secret, kind: 'cmd', id, type, payload });
    });
  }

  function waitHello() {
    if (info) return Promise.resolve(info);
    return new Promise((resolve, reject) => {
      let pingTimer = null;
      const done = (v) => {
        timers.clearTimeout(timer);
        timers.clearTimeout(pingTimer);
        resolve(v);
      };
      const timer = timers.setTimeout(() => {
        helloWaiters = helloWaiters.filter((w) => w !== done);
        timers.clearTimeout(pingTimer);
        reject(codeError('NO_BRIDGE', 'SONARA storage bridge did not answer'));
      }, timeoutMs);
      helloWaiters.push(done);
      // The bridge runs at document_start and says hello once; ask again in case we missed it.
      const ping = () => {
        if (info) return;
        post({ sonara: 1, kind: 'cmd', type: MSG.PING, payload: {} });
        pingTimer = timers.setTimeout(ping, 500);
      };
      ping();
    });
  }

  async function ready() {
    if (!readyPromise) {
      readyPromise = (async () => {
        const hello = await waitHello();
        const res = await request(MSG.GET, { prefix: STORAGE_PREFIX, excludePrefix: UNMIRRORED_PREFIX });
        for (const [k, v] of Object.entries(res?.items || {})) if (!mirror.has(k)) mirror.set(k, v);
        return hello;
      })();
      readyPromise.catch(() => {
        readyPromise = null; // allow a retry
      });
    }
    return readyPromise;
  }

  function checkKey(key) {
    if (!isStorageKey(key)) throw codeError('BAD_KEY', `Storage key must start with "${STORAGE_PREFIX}"`);
  }

  function flushKey(key) {
    const w = writes.get(key);
    if (!w || w.inFlight) return;
    const value = w.value;
    w.inFlight = request(MSG.SET, { items: { [key]: value } })
      .catch((e) => log('warn', `Could not save ${key}: ${e?.message || e}`))
      .then(() => {
        w.inFlight = null;
        if (w.value !== value) flushKey(key);
        else writes.delete(key);
      });
  }

  return {
    ready,
    isReady: () => Boolean(info),
    isTampered: () => tampered,
    /** Sync read (localStorage semantics: strings; non-string stored values come back as JSON). */
    get(key) {
      if (!mirror.has(key)) return null;
      const v = mirror.get(key);
      if (v === null || v === undefined) return null;
      return typeof v === 'string' ? v : JSON.stringify(v);
    },
    /** Sync write: updates the mirror now, writes through to extension storage in the background (latest wins). */
    set(key, value) {
      checkKey(key);
      const v = value === undefined || value === null ? null : typeof value === 'string' ? value : String(value);
      mirror.set(key, v);
      const w = writes.get(key);
      if (w) w.value = v;
      else writes.set(key, { value: v, inFlight: null });
      if (secret) flushKey(key);
      else ready().then(() => flushKey(key), () => {});
    },
    async getAsync(key) {
      checkKey(key);
      if (mirror.has(key)) return mirror.get(key);
      const res = await request(MSG.GET, { keys: [key] });
      return res?.items && Object.prototype.hasOwnProperty.call(res.items, key) ? res.items[key] : null;
    },
    async setAsync(key, value) {
      checkKey(key);
      if (!key.startsWith(UNMIRRORED_PREFIX)) mirror.set(key, value);
      await request(MSG.SET, { items: { [key]: value } });
    },
    async remove(keys) {
      const list = (Array.isArray(keys) ? keys : [keys]).filter(Boolean);
      list.forEach(checkKey);
      for (const k of list) mirror.delete(k);
      if (list.length) await request(MSG.REMOVE, { keys: list });
    },
    /**
     * Local AI request through the bridge and the background ({ op: 'detect' | 'plan' | 'open-setup', ... }).
     * Resolves to the background's reply ({ ok, ... }); never rejects (bridge problems become { ok: false, code }).
     */
    async llm(payload, { timeoutMs: waitMs = LLM_TIMEOUT_MS } = {}) {
      try {
        if (!secret) await ready();
        const res = await request(MSG.LLM, payload, waitMs);
        return res && typeof res === 'object' ? res : { ok: false, code: 'no-reply', error: 'No reply from the extension' };
      } catch (e) {
        const code = e?.code === 'TIMEOUT' ? 'timeout' : 'no-bridge';
        return { ok: false, code, error: e?.message || String(e) };
      }
    },
    on(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
      return () => listeners.get(type)?.delete(fn);
    },
    dispose() {
      disposed = true;
      win.removeEventListener('message', onMessage);
      for (const p of pending.values()) {
        timers.clearTimeout(p.timer);
        p.reject(codeError('DISPOSED', 'Storage client disposed'));
      }
      pending.clear();
    },
  };
}
