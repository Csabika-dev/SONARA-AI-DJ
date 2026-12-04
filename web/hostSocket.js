// Host WebSocket for the desktop page: connects as role=host, reconnects with backoff, and stands down when another
// SONARA tab takes over the host role (close code 4000 from server/hub.js addHost). Dependencies are injectable so
// it runs in Node tests with a fake socket.

/** Close code the hub sends to a host that a newer host connection replaced (server/hub.js). */
export const REPLACED_CLOSE_CODE = 4000;

/**
 * createHostSocket({ getToken, onMessage, onStatus, WebSocketImpl, location, timers, random })
 *  - getToken(): Promise<string> — fetched again before every attempt (the server issues a new one on restart)
 *  - onMessage(msg): every parsed JSON message
 *  - onStatus(status): 'connected' | 'reconnecting' | 'replaced'
 *    'replaced' means another tab is the host now: no automatic reconnect; call takeOver() to claim the role back.
 * Reconnects use exponential backoff (0.5 s … 10 s, with jitter).
 */
export function createHostSocket({
  getToken, onMessage, onStatus,
  WebSocketImpl = globalThis.WebSocket, location = globalThis.location,
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) },
  random = Math.random,
}) {
  let ws = null;
  let attempt = 0;
  let timer = null;
  let replaced = false;
  let connecting = false;

  async function connect() {
    timers.clearTimeout(timer);
    timer = null;
    if (replaced || ws || connecting) return;
    connecting = true;
    let token;
    try { token = await getToken(); } catch { connecting = false; scheduleReconnect(); return; }
    connecting = false;
    if (replaced || ws) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const socket = new WebSocketImpl(`${proto}//${location.host}/ws?role=host&token=${encodeURIComponent(token)}`);
    ws = socket;
    socket.addEventListener('open', () => { if (ws === socket) { attempt = 0; onStatus('connected'); } });
    socket.addEventListener('message', (e) => {
      if (ws !== socket) return;
      let msg;
      try { msg = JSON.parse(e.data); } catch { return; }
      onMessage(msg);
    });
    socket.addEventListener('close', (e) => {
      if (ws !== socket) return;
      ws = null;
      if (e?.code === REPLACED_CLOSE_CODE) {
        // Another SONARA tab connected as the host. Reconnecting would kick it off again, and it would do the same
        // to us: stand down until the user picks this tab on purpose.
        replaced = true;
        onStatus('replaced');
        return;
      }
      onStatus('reconnecting');
      scheduleReconnect();
    });
  }

  function scheduleReconnect() {
    if (replaced) return;
    const delay = Math.min(10_000, 500 * 2 ** attempt) * (0.8 + random() * 0.4);
    attempt += 1;
    timers.clearTimeout(timer);
    timer = timers.setTimeout(connect, delay);
  }

  return {
    connect,
    /** The user chose this tab: connect again (the hub then replaces the other tab's connection). */
    takeOver() {
      replaced = false;
      attempt = 0;
      return connect();
    },
    get replaced() { return replaced; },
    send(message) {
      const OPEN = WebSocketImpl?.OPEN ?? 1;
      if (ws && ws.readyState === OPEN) ws.send(JSON.stringify(message));
    },
  };
}
