// SONARA Capture: deck relay. Isolated-world content script on https://music.youtube.com/*.
// Connects to the service worker; if the service worker says this tab is a deck, it relays commands to the
// MAIN-world deck agent (window.postMessage) and the agent's results/state/events back (chrome.runtime port).
(() => {
  'use strict';
  const L = globalThis.SonaraCapture;
  if (!L || globalThis.__sonaraDeckRelay) return;
  globalThis.__sonaraDeckRelay = true;

  const { SOURCE, PORT, isDeck } = L;
  const ORIGIN = location.origin;
  // Earlier versions kept a "which deck am I" hint in sessionStorage and the service worker adopted any tab that
  // presented one. sessionStorage is writable by the page and copied into duplicated tabs, so a tab is now a deck
  // only if the service worker's registry says so. Remove leftover hints.
  const LEGACY_HINT_KEY = 'sonara.deck';

  let port = null;
  let deck = null;
  let dead = false;
  let retryMs = 250;

  const toAgent = (msg) => window.postMessage({ source: SOURCE.RELAY, ...msg }, ORIGIN);

  try {
    sessionStorage.removeItem(LEGACY_HINT_KEY);
  } catch {
    /* storage blocked */
  }

  function send(msg) {
    if (!port) return false;
    try {
      port.postMessage(msg);
      return true;
    } catch {
      return false;
    }
  }

  function connect() {
    if (dead || port) return;
    try {
      port = chrome.runtime.connect({ name: PORT.DECK });
    } catch {
      // Extension reloaded or removed: this content script is orphaned. Tell the agent to pause and go dormant
      // but keep its "SONARA Deck X · " title, so the new extension instance can find and reload this tab.
      dead = true;
      if (deck) toAgent({ type: 'orphaned' });
      deck = null;
      return;
    }
    port.onMessage.addListener(onPortMessage);
    port.onDisconnect.addListener(() => {
      port = null;
      void chrome.runtime.lastError;
      // Only deck tabs reconnect (the service worker may have been stopped); other tabs stay quiet so they
      // don't keep waking it up.
      if (deck && !dead) {
        setTimeout(connect, retryMs);
        retryMs = Math.min(retryMs * 2, 5000);
      }
    });
    send({ type: 'hello' });
  }

  function onPortMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    retryMs = 250;
    if (msg.type === 'assign' && isDeck(msg.deck)) {
      deck = msg.deck;
      toAgent({ type: 'assign', deck });
    } else if (msg.type === 'unassign') {
      deck = null;
      toAgent({ type: 'unassign' });
    } else if (msg.type === 'cmd' && deck) {
      toAgent({ type: 'cmd', id: msg.id, cmd: msg.cmd, args: msg.args });
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const m = event.data;
    if (!m || typeof m !== 'object' || m.source !== SOURCE.AGENT) return;
    if (m.type === 'hello') {
      if (deck) toAgent({ type: 'assign', deck });
      return;
    }
    if (!deck) return;
    if (m.type === 'state' && m.state && typeof m.state === 'object') send({ type: 'state', state: m.state });
    else if (m.type === 'event') send({ type: 'event', code: String(m.code), message: String(m.message || ''), fatal: !!m.fatal });
    else if (m.type === 'result' && typeof m.id === 'string') {
      send({ type: 'result', id: m.id, ok: !!m.ok, result: m.result, error: m.error });
    }
  });

  connect();
  toAgent({ type: 'ping' });
})();
