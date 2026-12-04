// SONARA Capture: page bridge. Isolated-world content script on http://localhost/* and http://127.0.0.1/*
// (any port). Relays window.postMessage({ source: 'sonara-page', ... }) ⇄ the service worker and announces
// { source: 'sonara-ext', type: 'ready', version } so the SONARA page can detect the extension.
// It opens a connection to the service worker only after the page says hello, so other local pages cost nothing.
(() => {
  'use strict';
  const L = globalThis.SonaraCapture;
  if (!L || globalThis.__sonaraPageBridge) return;
  globalThis.__sonaraPageBridge = true;
  if (window.top !== window) return;

  const { SOURCE, PORT, ERR, VERSION, PAGE_REQUESTS } = L;
  const ORIGIN = location.origin;
  const KEEPALIVE_MS = 20000; // MV3 service workers stop after ~30 s without events

  let port = null;
  let dead = false;
  let keepalive = null;
  const inflight = new Set(); // request ids forwarded and not answered yet

  const toPage = (msg) => window.postMessage({ source: SOURCE.EXT, ...msg }, ORIGIN);
  const announce = (extra) => toPage({ type: 'ready', version: VERSION, ...extra });

  function extensionAlive() {
    try {
      return !!(chrome.runtime && chrome.runtime.id);
    } catch {
      return false;
    }
  }

  function goDead() {
    if (dead) return;
    dead = true;
    port = null;
    clearInterval(keepalive);
    for (const id of inflight) {
      toPage({ type: 'response', id, ok: false, error: { code: ERR.EXTENSION_UNAVAILABLE, message: 'SONARA Capture was reloaded or removed: reload this page' } });
    }
    inflight.clear();
    toPage({ type: 'gone' });
  }

  function connect() {
    if (dead || port) return port;
    if (!extensionAlive()) {
      goDead();
      return null;
    }
    try {
      port = chrome.runtime.connect({ name: PORT.PAGE });
    } catch {
      goDead();
      return null;
    }
    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;
      if (msg.type === 'response') inflight.delete(msg.id);
      toPage(msg);
    });
    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      port = null;
      clearInterval(keepalive);
      keepalive = null;
      for (const id of inflight) {
        toPage({ type: 'response', id, ok: false, error: { code: ERR.EXTENSION_RESTARTED, message: 'the extension service worker restarted; retry' } });
      }
      inflight.clear();
      if (!extensionAlive()) return goDead();
      // Reconnect so pushed events keep flowing, then tell the page (it may re-check decks/capture).
      setTimeout(() => {
        if (connect()) announce({ reconnected: true });
      }, 300);
    });
    keepalive = setInterval(() => {
      try {
        if (port) port.postMessage({ type: 'keepalive' });
      } catch {
        /* onDisconnect handles it */
      }
    }, KEEPALIVE_MS);
    return port;
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const m = event.data;
    if (!m || typeof m !== 'object' || m.source !== SOURCE.PAGE) return;
    if (m.type === 'hello') {
      if (dead) return toPage({ type: 'gone' });
      connect();
      return announce();
    }
    if (!PAGE_REQUESTS.includes(m.type) || typeof m.id !== 'string') return;
    if (dead || !connect()) {
      return toPage({ type: 'response', id: m.id, ok: false, error: { code: ERR.EXTENSION_UNAVAILABLE, message: 'SONARA Capture is not available' } });
    }
    // Forward plain data only.
    const msg = { id: m.id, type: m.type };
    if ('deck' in m) msg.deck = m.deck;
    if ('cmd' in m) msg.cmd = m.cmd;
    if ('args' in m) msg.args = m.args;
    if ('focus' in m) msg.focus = m.focus;
    inflight.add(m.id);
    try {
      port.postMessage(msg);
    } catch (err) {
      inflight.delete(m.id);
      toPage({ type: 'response', id: m.id, ok: false, error: { code: ERR.EXTENSION_UNAVAILABLE, message: String((err && err.message) || err) } });
    }
  });

  // Announce once; the page also says hello in case it was not listening yet.
  announce();
})();
