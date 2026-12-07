// SONARA on the phone: the remote screens talk to the engine page as if it were a computer. The remote client
// (../client.js createRemoteClient) takes a WebSocket constructor; this module makes one whose "server" is the
// engine page's controller behind the postMessage bridge. So Now playing, Moods and Sound work unchanged in both
// modes, and the remote mode keeps its real WebSocket.
//
// Pure JavaScript. createLocalHub() -> {
//   WebSocket          constructor for createRemoteClient({ WebSocket })
//   attach(sendToPage) the engine page is ready: sendToPage(msg) delivers a remote protocol message to it
//   detach()           the page went away (reload, source switch): open sockets close, the client reconnects
//   fromPage(msg)      a remote protocol message from the page's controller ('state', 'ack')
//   connected()        is a page attached
// }

export const LOCAL_HOST = 'phone.local';
export const LOCAL_TOKEN = 'on-this-phone';
const GOING_AWAY = 1001;

export function createLocalHub({ defer = (fn) => setTimeout(fn, 0) } = {}) {
  let toPage = null;
  const sockets = new Set();

  function deliver(sock, msg) {
    if (sock.readyState !== 1) return;
    try {
      sock.onmessage?.({ data: JSON.stringify(msg) });
    } catch {
      /* the client's own problem */
    }
  }

  function finish(sock, code, reason) {
    if (sock.readyState === 3) return;
    sock.readyState = 3;
    sockets.delete(sock);
    try {
      sock.onclose?.({ code, reason });
    } catch {
      /* ignore */
    }
  }

  // A plain class (no private members): Metro and Hermes handle it everywhere.
  class LocalSocket {
    constructor() {
      this.readyState = 0;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      sockets.add(this);
      defer(() => {
        if (this.readyState !== 0) return;
        if (!toPage) {
          // No engine yet: fail like an unreachable computer; the client retries with its backoff.
          finish(this, GOING_AWAY, 'engine not ready');
          return;
        }
        this.readyState = 1;
        this.onopen?.({});
        deliver(this, { type: 'hostStatus', connected: true });
        toPage({ type: 'hello' }); // the controller answers with a fresh state
      });
    }

    send(text) {
      if (this.readyState !== 1) throw new Error('socket not open');
      let msg;
      try {
        msg = JSON.parse(String(text));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      // The client's liveness probe is an empty command the hub answers itself (no page round trip).
      if (msg.type === 'command' && !msg.cmd) {
        defer(() => deliver(this, { type: 'ack', id: msg.id, ok: false, error: 'Invalid command' }));
        return;
      }
      if (toPage) toPage(msg);
    }

    close() {
      finish(this, 1000, 'bye');
    }
  }

  return {
    WebSocket: LocalSocket,
    attach(sendToPage) {
      toPage = typeof sendToPage === 'function' ? sendToPage : null;
    },
    detach() {
      toPage = null;
      for (const sock of [...sockets]) finish(sock, GOING_AWAY, 'engine reloaded');
    },
    fromPage(msg) {
      if (msg && typeof msg === 'object') for (const sock of [...sockets]) deliver(sock, msg);
    },
    connected: () => !!toPage,
  };
}
