// ISOLATED-world bridge on music.youtube.com (bundled to content/ytm-bridge.js, document_start).
// Connects the MAIN-world storage client (window.postMessage) to extension storage (`storage.local`), and forwards
// the toolbar's `toggle-panel` message to the MAIN world.

import { MSG, STORAGE_PREFIX, isStorageKey } from './client.js';
import { LLM_MESSAGE_TYPE, cleanLlmRequest } from '../ai/messages.js';
import { installKeyGuard } from '../ui/keyGuard.js';

const MAX_VALUE_CHARS = 2_000_000;

function makeSecret(cryptoImpl = globalThis.crypto) {
  const bytes = new Uint8Array(16);
  cryptoImpl.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Call a WebExtension storage API. Promise style first (Firefox `browser.*`, Chrome 121+ MV3); when the
 * implementation returns no promise, call again in callback style (older `chrome.*`).
 */
function callApi(fn, thisArg, ...args) {
  let ret;
  try {
    ret = fn.call(thisArg, ...args);
  } catch (e) {
    ret = null;
  }
  if (ret && typeof ret.then === 'function') return Promise.resolve(ret);
  return new Promise((resolve, reject) => {
    try {
      fn.call(thisArg, ...args, (result) => {
        const err = globalThis.chrome?.runtime?.lastError;
        if (err) reject(new Error(err.message || String(err)));
        else resolve(result);
      });
    } catch (e) {
      reject(e);
    }
  });
}

function isJsonValue(v) {
  try {
    const s = JSON.stringify(v);
    return s !== undefined && s.length <= MAX_VALUE_CHARS;
  } catch {
    return false;
  }
}

/**
 * @param {{ win?: Window, ext?: object, secret?: string, log?: Function }} deps
 * @returns {{ start(): void, stop(): void, secret: string, handle(data): Promise<object|null> }}
 */
export function createBridge({ win = globalThis.window, ext = globalThis.browser ?? globalThis.chrome, secret = null, log = () => {} } = {}) {
  const sec = secret || makeSecret();
  const area = ext?.storage?.local;
  let started = false;
  let handshaken = false;

  const extBase = (() => {
    try {
      return ext?.runtime?.getURL ? ext.runtime.getURL('') : '';
    } catch {
      return '';
    }
  })();
  const version = (() => {
    try {
      return ext?.runtime?.getManifest?.().version || '';
    } catch {
      return '';
    }
  })();

  const post = (msg) => win.postMessage(msg, win.location?.origin || '*');

  function hello() {
    post({ sonara: 1, secret: sec, kind: 'evt', type: MSG.HELLO, payload: { secret: sec, extBase, version } });
  }

  async function storageGet(payload) {
    if (Array.isArray(payload?.keys)) {
      const keys = payload.keys.filter(isStorageKey);
      if (!keys.length) return { items: {} };
      return { items: (await callApi(area.get, area, keys)) || {} };
    }
    const prefix = typeof payload?.prefix === 'string' && payload.prefix.startsWith(STORAGE_PREFIX) ? payload.prefix : STORAGE_PREFIX;
    const exclude = typeof payload?.excludePrefix === 'string' && payload.excludePrefix ? payload.excludePrefix : null;
    const all = (await callApi(area.get, area, null)) || {};
    const items = {};
    for (const [k, v] of Object.entries(all)) {
      if (!k.startsWith(prefix)) continue;
      if (exclude && k.startsWith(exclude)) continue;
      items[k] = v;
    }
    return { items };
  }

  async function storageSet(payload) {
    const items = payload?.items;
    if (!items || typeof items !== 'object' || Array.isArray(items)) throw Object.assign(new Error('Nothing to save'), { code: 'BAD_REQUEST' });
    for (const [k, v] of Object.entries(items)) {
      if (!isStorageKey(k)) throw Object.assign(new Error(`Refused key ${k}`), { code: 'BAD_KEY' });
      if (!isJsonValue(v)) throw Object.assign(new Error(`Value for ${k} is not storable`), { code: 'BAD_VALUE' });
    }
    await callApi(area.set, area, items);
    return {};
  }

  async function storageRemove(payload) {
    const keys = Array.isArray(payload?.keys) ? payload.keys : [];
    for (const k of keys) if (!isStorageKey(k)) throw Object.assign(new Error(`Refused key ${k}`), { code: 'BAD_KEY' });
    if (keys.length) await callApi(area.remove, area, keys);
    return {};
  }

  /**
   * Local AI: forward a validated request to the background (which alone may fetch 127.0.0.1) and return its reply.
   * Never throws: problems become { ok: false, code, error }.
   */
  async function relayLlm(payload) {
    const req = cleanLlmRequest(payload);
    if (!req) return { ok: false, code: 'bad-request', error: 'Refused local AI request' };
    const runtime = ext?.runtime;
    if (!runtime?.sendMessage) return { ok: false, code: 'no-background', error: 'Extension messaging is not available' };
    try {
      const reply = await callApi(runtime.sendMessage, runtime, { type: LLM_MESSAGE_TYPE, ...req });
      if (!reply || typeof reply !== 'object') return { ok: false, code: 'no-background', error: 'The extension background did not answer' };
      return reply;
    } catch (e) {
      return { ok: false, code: 'no-background', error: e?.message || String(e) };
    }
  }

  /** Handle one message's data; resolves to the response envelope (or null when the message is not for us). */
  async function handle(d) {
    if (!d || typeof d !== 'object' || d.sonara !== 1 || d.kind !== 'cmd' || typeof d.type !== 'string') return null;
    if (d.type === MSG.PING) {
      // Once the client has used the secret, nobody else needs it: stop handing it out.
      if (!handshaken) hello();
      return null;
    }
    if (d.secret !== sec) return null;
    handshaken = true;
    const res = { sonara: 1, secret: sec, kind: 'res', id: d.id, type: d.type };
    if (d.type === MSG.LLM) return { ...res, ok: true, payload: await relayLlm(d.payload) };
    try {
      if (!area) throw Object.assign(new Error('Extension storage is not available'), { code: 'NO_STORAGE' });
      let payload;
      if (d.type === MSG.GET) payload = await storageGet(d.payload);
      else if (d.type === MSG.SET) payload = await storageSet(d.payload);
      else if (d.type === MSG.REMOVE) payload = await storageRemove(d.payload);
      else throw Object.assign(new Error(`Unknown request ${d.type}`), { code: 'BAD_REQUEST' });
      return { ...res, ok: true, payload };
    } catch (e) {
      return { ...res, ok: false, code: e?.code || 'STORAGE', error: e?.message || String(e) };
    }
  }

  function onMessage(e) {
    if (e.source !== win) return;
    handle(e.data).then(
      (res) => {
        if (res) post(res);
      },
      (err) => log('warn', `bridge: ${err?.message || err}`),
    );
  }

  function onRuntimeMessage(msg, _sender, sendResponse) {
    if (msg && typeof msg === 'object' && msg.type === MSG.TOGGLE_PANEL) {
      post({ sonara: 1, secret: sec, kind: 'evt', type: MSG.TOGGLE_PANEL, payload: {} });
      // Answer synchronously so the background's tabs.sendMessage resolves in Chrome and Firefox alike
      // (an unanswered message can reject, which the background could take for "no content script").
      try { sendResponse?.({ ok: true }); } catch { /* the sender went away */ }
    }
    return undefined; // no async response
  }

  return {
    secret: sec,
    handle,
    start() {
      if (started) return;
      started = true;
      win.addEventListener('message', onMessage);
      try {
        ext?.runtime?.onMessage?.addListener(onRuntimeMessage);
      } catch (e) {
        log('warn', `bridge: no runtime messages (${e?.message || e})`);
      }
      hello();
    },
    stop() {
      if (!started) return;
      started = false;
      win.removeEventListener('message', onMessage);
      try {
        ext?.runtime?.onMessage?.removeListener(onRuntimeMessage);
      } catch {
        /* ignore */
      }
    },
  };
}

// Entry point: start automatically when running as a content script (never under Node tests).
if (typeof window !== 'undefined' && (globalThis.browser?.runtime?.id || globalThis.chrome?.runtime?.id)) {
  createBridge({ log: (level, m) => console[level === 'warn' ? 'warn' : 'log']('[sonara]', m) }).start();
  // document_start: registered before YouTube Music's own key listeners, so its shortcuts never see keys typed
  // into SONARA's text fields (ui/keyGuard.js).
  installKeyGuard({ win: window });
}
