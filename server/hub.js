// Message routing between the desktop host, phone remotes and local agents (ARCHITECTURE §4).
//   remote/agent `command` → host as id "<connection seq>:<id>" (client ids are only unique per connection);
//                       the host's `ack` goes back to that client with its own id
//   host `state`     → cached + broadcast to every remote and agent
//   host connect/disconnect → `hostStatus` to every remote and agent
//   agent connect/disconnect → `agentStatus` to the host
// An agent is a program on this computer (the MCP server for the Claude app, server/mcp.js) that drives the DJ with
// the host token. It speaks the remote protocol but is kept apart from phones: "Forget paired phones" leaves it be.
// A connection is anything with send(text), close(code, reason) and 'message'/'close' events.

export const MAX_REMOTES = 16;
export const MAX_AGENTS = 4;
/** Largest ack `result` (serialised) the hub forwards; bigger ones are dropped from the ack. */
export const MAX_RESULT_BYTES = 4096;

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

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The ack `result` to forward, or undefined (not a plain object, not JSON-safe, or too big). */
function forwardableResult(result) {
  if (!isPlainObject(result)) return undefined;
  try {
    const text = JSON.stringify(result);
    return text.length <= MAX_RESULT_BYTES ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

export function createHub({ now = Date.now, log = () => {} } = {}) {
  let host = null;
  let cachedState = null;
  const remotes = new Set();
  const agents = new Set();
  // Each client picks its own command ids, so ids are only unique per connection: the host sees "<seq>:<id>"
  // (seq = the connection's number) and the ack goes back to that connection with its own id.
  const pending = new Map(); // host-side id → { client, id, at }
  const clientSeq = new WeakMap(); // connection → its number (base 36)
  let nextSeq = 0;

  const send = (conn, msg) => conn.send(JSON.stringify(msg));
  const isClient = (conn) => remotes.has(conn) || agents.has(conn);
  const broadcast = (msg) => {
    const text = JSON.stringify(msg);
    for (const r of remotes) r.send(text);
    for (const a of agents) a.send(text);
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
      return isPlainObject(msg) ? msg : null;
    } catch {
      return null;
    }
  }

  // ---- host ----

  function addHost(conn) {
    if (host) host.close(CLOSE_CODES.HOST_REPLACED, 'Replaced by a newer host connection');
    host = conn;
    send(conn, { type: 'hello', role: 'host' });
    if (agents.size) send(conn, { type: 'agentStatus', count: agents.size });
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
    const ack = { type: 'ack', id: entry.id, ok: msg.ok === true };
    if (typeof msg.error === 'string') ack.error = msg.error.slice(0, 500);
    const result = forwardableResult(msg.result);
    if (result !== undefined) ack.result = result;
    if (isClient(entry.client)) send(entry.client, ack);
  }

  function onHostClose(conn) {
    if (conn !== host) return;
    host = null;
    cachedState = null;
    // Commands the host never answered won't be answered now.
    for (const entry of pending.values()) {
      if (isClient(entry.client)) send(entry.client, { type: 'ack', id: entry.id, ok: false, error: 'Host disconnected' });
    }
    pending.clear();
    broadcast({ type: 'hostStatus', connected: false });
  }

  function notifyAgentCount() {
    if (host) send(host, { type: 'agentStatus', count: agents.size });
  }

  // ---- remotes and agents (same command protocol) ----

  function addClient(conn, role) {
    const set = role === 'agent' ? agents : remotes;
    const max = role === 'agent' ? MAX_AGENTS : MAX_REMOTES;
    if (set.size >= max) {
      // Capacity, not auth: 1008 would tell phones their pairing was revoked.
      conn.close(CLOSE_CODES.TRY_AGAIN_LATER, `Too many ${role}s connected; try again later`);
      return false;
    }
    set.add(conn);
    clientSeq.set(conn, (nextSeq++).toString(36));
    send(conn, { type: 'hello', role });
    send(conn, { type: 'hostStatus', connected: host !== null });
    if (cachedState) send(conn, { type: 'state', state: cachedState });
    conn.on('message', (text) => onClientMessage(conn, text));
    conn.on('close', () => onClientClose(conn, set));
    if (role === 'agent') notifyAgentCount();
    return true;
  }

  function onClientMessage(conn, text) {
    if (!isClient(conn)) return;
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
    const args = isPlainObject(msg.args) ? msg.args : {};
    prunePending();
    const hostId = `${clientSeq.get(conn)}:${id}`;
    pending.set(hostId, { client: conn, id, at: now() });
    // The sender's role goes along: the host page keeps some commands (remix renders, the auto level) from guest phones.
    send(host, { type: 'command', id: hostId, cmd, args, from: agents.has(conn) ? 'agent' : 'remote' });
  }

  function onClientClose(conn, set) {
    if (!set.delete(conn)) return;
    for (const [id, entry] of pending) if (entry.client === conn) pending.delete(id);
    if (set === agents) notifyAgentCount();
  }

  return {
    /** Registers a connection under a role ('host' | 'remote' | 'agent'). */
    attach(conn, role) {
      if (role === 'host') addHost(conn);
      else if (!addClient(conn, role === 'agent' ? 'agent' : 'remote')) return;
      if (role === 'agent') log('info', `Agent connected (${agents.size} agent${agents.size === 1 ? '' : 's'})`);
      else log('info', `${role} connected (${remotes.size} remote${remotes.size === 1 ? '' : 's'})`);
    },
    /** Tells the host page the pairing code changed (e.g. rotated after too many wrong tries). */
    notifyPairingCode(pairingCode, reason) {
      if (host) send(host, { type: 'pairingCode', pairingCode, reason });
    },
    /** Closes every phone remote (used after "Forget paired phones"); local agents stay connected. */
    disconnectRemotes(code = CLOSE_CODES.PAIRING_REVOKED, reason = 'Pairing revoked') {
      for (const r of [...remotes]) r.close(code, reason);
    },
    /** Closes everything (server shutdown). */
    closeAll(code = 1001, reason = 'Server shutting down') {
      host?.close(code, reason);
      for (const r of [...remotes]) r.close(code, reason);
      for (const a of [...agents]) a.close(code, reason);
    },
    get hostConnected() { return host !== null; },
    get remoteCount() { return remotes.size; },
    get agentCount() { return agents.size; },
    get state() { return cachedState; },
  };
}
