// Message routing between the desktop host and phone remotes (ARCHITECTURE §4).
//   remote `command` → host (we remember which remote sent which id, to route the `ack` back)
//   host `state`     → cached + broadcast to every remote
//   host connect/disconnect → `hostStatus` to every remote
// A connection is anything with send(text), close(code, reason) and 'message'/'close' events.

export const MAX_REMOTES = 16;

// WebSocket close codes the server uses (documented in ARCHITECTURE §4). Clients treat only the
// auth codes as "pair again"; everything else means "reconnect later".
export const CLOSE_CODES = {
  HOST_REPLACED: 4000, // a newer host connection took over
  PAIRING_REVOKED: 4001, // "Forget paired phones"
  INVALID_TOKEN: 4401, // missing, unknown or revoked token (sent right after the handshake)
  TRY_AGAIN_LATER: 1013, // server at capacity: not an auth failure
};
const MAX_PENDING = 1000;
const PENDING_TTL_MS = 60_000;
const MAX_ID_LENGTH = 128;
const MAX_CMD_LENGTH = 64;

export function createHub({ now = Date.now, log = () => {} } = {}) {
  let host = null;
  let cachedState = null;
  const remotes = new Set();
  const pending = new Map(); // command id → { remote, at }

  const send = (conn, msg) => conn.send(JSON.stringify(msg));
  const broadcast = (msg) => {
    const text = JSON.stringify(msg);
    for (const r of remotes) r.send(text);
  };

  function prunePending() {
    const t = now();
    for (const [id, entry] of pending) {
      if (t - entry.at > PENDING_TTL_MS) pending.delete(id);
    }
    while (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value);
  }

  function parse(text) {
    try {
      const msg = JSON.parse(text);
      return msg && typeof msg === 'object' && !Array.isArray(msg) ? msg : null;
    } catch {
      return null;
    }
  }

  // ---- host ----

  function addHost(conn) {
    if (host) host.close(CLOSE_CODES.HOST_REPLACED, 'Replaced by a newer host connection');
    host = conn;
    send(conn, { type: 'hello', role: 'host' });
    broadcast({ type: 'hostStatus', connected: true });
    conn.on('message', (text) => onHostMessage(conn, text));
    conn.on('close', () => onHostClose(conn));
  }

  function onHostMessage(conn, text) {
    if (conn !== host) return;
    const msg = parse(text);
    if (!msg) return;
    if (msg.type === 'state' && msg.state && typeof msg.state === 'object') {
      cachedState = msg.state;
      broadcast({ type: 'state', state: msg.state });
    } else if (msg.type === 'ack' && typeof msg.id === 'string') {
      routeAck(msg);
    }
  }

  function routeAck(msg) {
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    const ack = { type: 'ack', id: msg.id, ok: msg.ok === true };
    if (typeof msg.error === 'string') ack.error = msg.error.slice(0, 500);
    if (remotes.has(entry.remote)) send(entry.remote, ack);
  }

  function onHostClose(conn) {
    if (conn !== host) return;
    host = null;
    cachedState = null;
    // Commands the host never answered won't be answered now.
    for (const [id, entry] of pending) {
      if (remotes.has(entry.remote)) send(entry.remote, { type: 'ack', id, ok: false, error: 'Host disconnected' });
    }
    pending.clear();
    broadcast({ type: 'hostStatus', connected: false });
  }

  // ---- remotes ----

  function addRemote(conn) {
    if (remotes.size >= MAX_REMOTES) {
      // Capacity, not auth: 1008 would tell phones their pairing was revoked.
      conn.close(CLOSE_CODES.TRY_AGAIN_LATER, 'Too many remotes connected; try again later');
      return;
    }
    remotes.add(conn);
    send(conn, { type: 'hello', role: 'remote' });
    send(conn, { type: 'hostStatus', connected: host !== null });
    if (cachedState) send(conn, { type: 'state', state: cachedState });
    conn.on('message', (text) => onRemoteMessage(conn, text));
    conn.on('close', () => onRemoteClose(conn));
  }

  function onRemoteMessage(conn, text) {
    const msg = parse(text);
    if (!msg || msg.type !== 'command') return;
    const { id, cmd } = msg;
    if (typeof id !== 'string' || !id || id.length > MAX_ID_LENGTH) return;
    if (typeof cmd !== 'string' || !cmd || cmd.length > MAX_CMD_LENGTH) {
      send(conn, { type: 'ack', id, ok: false, error: 'Invalid command' });
      return;
    }
    if (!host) {
      send(conn, { type: 'ack', id, ok: false, error: 'Host not connected' });
      return;
    }
    const args = msg.args && typeof msg.args === 'object' && !Array.isArray(msg.args) ? msg.args : {};
    prunePending();
    pending.set(id, { remote: conn, at: now() });
    send(host, { type: 'command', id, cmd, args });
  }

  function onRemoteClose(conn) {
    remotes.delete(conn);
    for (const [id, entry] of pending) if (entry.remote === conn) pending.delete(id);
  }

  return {
    /** Registers a connection under a role ('host' | 'remote'). */
    attach(conn, role) {
      if (role === 'host') addHost(conn);
      else addRemote(conn);
      log('info', `${role} connected (${remotes.size} remote${remotes.size === 1 ? '' : 's'})`);
    },
    /** Tells the host page the pairing code changed (e.g. rotated after too many wrong tries). */
    notifyPairingCode(pairingCode, reason) {
      if (host) send(host, { type: 'pairingCode', pairingCode, reason });
    },
    /** Closes every remote (used after "Forget paired phones"). */
    disconnectRemotes(code = CLOSE_CODES.PAIRING_REVOKED, reason = 'Pairing revoked') {
      for (const r of [...remotes]) r.close(code, reason);
    },
    /** Closes everything (server shutdown). */
    closeAll(code = 1001, reason = 'Server shutting down') {
      host?.close(code, reason);
      for (const r of [...remotes]) r.close(code, reason);
    },
    get hostConnected() { return host !== null; },
    get remoteCount() { return remotes.size; },
    get state() { return cachedState; },
  };
}
