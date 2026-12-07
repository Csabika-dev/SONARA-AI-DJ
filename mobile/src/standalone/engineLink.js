// SONARA on the phone: the app's end of the bridge to the engine page. It joins three pieces:
//   - the page's requests ('api', 'track.prepare', 'track.release') -> the core's handlers (./core.js)
//   - remote protocol messages both ways -> the local hub (./localHub.js), so the remote screens drive the page
//   - the page's own events ('ready', 'library', 'log') -> onEvent
// Pure JavaScript: inject(text) delivers one message to the page (WebView.injectJavaScript on the phone).

import { createBridgeEndpoint } from './protocol.js';

/** A message as a JavaScript statement for injectJavaScript (JSON-encoded, so it can never break out). */
const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const BS = String.fromCharCode(0x5c); // a backslash

export function injectionFor(text) {
  // U+2028/2029 are valid in JSON but ended a JavaScript string literal before ES2019: escape them anyway.
  const literal = JSON.stringify(String(text)).split(LS).join(`${BS}u2028`).split(PS).join(`${BS}u2029`);
  return `window.__sonaraReceive&&window.__sonaraReceive(${literal});true;`;
}

/**
 * createEngineLink({ hub, handlers, inject, onEvent, timers })
 * -> { receive(data), reset(reason), request(type, payload, opts), ready() }
 * receive() takes WebView onMessage data. reset() must be called when the page reloads or its process dies.
 */
export function createEngineLink({ hub, handlers, inject, onEvent = () => {}, timers } = {}) {
  let endpoint = null;
  let isReady = false;

  function make() {
    endpoint = createBridgeEndpoint({
      idPrefix: 'a',
      post: (text) => inject(injectionFor(text)),
      handlers,
      ...(timers ? { timers } : {}),
      onEvent: (type, payload) => {
        if (type === 'socket') {
          hub.fromPage(payload);
          return;
        }
        if (type === 'ready') {
          isReady = true;
          hub.attach((msg) => endpoint.emit('socket', msg));
        }
        onEvent(type, payload);
      },
    });
  }
  make();

  return {
    receive: (data) => endpoint.receive(data),
    reset(reason = 'The engine page reloaded') {
      isReady = false;
      hub.detach();
      endpoint.close(reason);
      make();
    },
    request: (type, payload, opts) => endpoint.request(type, payload, opts),
    ready: () => isReady,
  };
}
