// Minimal RFC 6455 WebSocket server side: handshake, masked client frames, text messages,
// fragmentation, 16/64-bit lengths, ping/pong, close handshake, size limit and heartbeat.
// Binary messages and extensions (permessage-deflate) are not supported.

import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

export const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
export const DEFAULT_MAX_PAYLOAD = 1024 * 1024; // 1 MB per message
const MAX_BUFFERED_OUT = 8 * 1024 * 1024; // a client this far behind is dropped
const CLOSE_TIMEOUT_MS = 2000;

const OP = { CONT: 0x0, TEXT: 0x1, BINARY: 0x2, CLOSE: 0x8, PING: 0x9, PONG: 0xa };

export const CLOSE = {
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL: 1002,
  UNSUPPORTED: 1003,
  INVALID_DATA: 1007,
  POLICY: 1008,
  TOO_BIG: 1009,
};

/** Sec-WebSocket-Accept value for a client key. */
export function acceptKey(key) {
  return createHash('sha1').update(key + WS_GUID).digest('base64');
}

/** Writes a plain HTTP error on an upgrade socket and closes it. */
export function rejectUpgrade(socket, status, message, extraHeaders = {}) {
  if (socket.destroyed) return;
  const body = JSON.stringify({ error: message });
  const headers = {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    Connection: 'close',
    ...extraHeaders,
  };
  const head = Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join('\r\n');
  socket.end(`HTTP/1.1 ${status} ${httpReason(status)}\r\n${head}\r\n\r\n${body}`);
}

function httpReason(status) {
  return { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 426: 'Upgrade Required', 503: 'Service Unavailable' }[status] || 'Error';
}

/** Validates the opening handshake; returns an error string or null. */
export function handshakeError(req) {
  if (req.method !== 'GET') return 'WebSocket handshake must use GET';
  if (String(req.headers.upgrade).toLowerCase() !== 'websocket') return 'Missing Upgrade: websocket';
  const connection = String(req.headers.connection || '').toLowerCase().split(',').map((s) => s.trim());
  if (!connection.includes('upgrade')) return 'Missing Connection: Upgrade';
  if (req.headers['sec-websocket-version'] !== '13') return 'Unsupported WebSocket version';
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string' || Buffer.from(key, 'base64').length !== 16) return 'Invalid Sec-WebSocket-Key';
  return null;
}

/**
 * Completes the handshake on an 'upgrade' socket and returns a WebSocketConnection,
 * or answers with an HTTP error and returns null.
 */
export function acceptWebSocket(req, socket, head, options = {}) {
  const error = handshakeError(req);
  if (error) {
    const extra = error === 'Unsupported WebSocket version' ? { 'Sec-WebSocket-Version': '13' } : {};
    rejectUpgrade(socket, error === 'Unsupported WebSocket version' ? 426 : 400, error, extra);
    return null;
  }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${acceptKey(req.headers['sec-websocket-key'])}\r\n\r\n`,
  );
  return new WebSocketConnection(socket, head, options);
}

/** Encodes one unmasked server frame. */
export function encodeFrame(opcode, payload, fin = true) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = (fin ? 0x80 : 0) | opcode;
  return Buffer.concat([header, payload]);
}

function closePayload(code, reason = '') {
  const text = Buffer.from(String(reason)).subarray(0, 123);
  const buf = Buffer.alloc(2 + text.length);
  buf.writeUInt16BE(code, 0);
  text.copy(buf, 2);
  return buf;
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * One server-side WebSocket. Events: 'message' (string), 'close' (code, reason).
 */
export class WebSocketConnection extends EventEmitter {
  constructor(socket, head, { maxPayload = DEFAULT_MAX_PAYLOAD, heartbeatMs = 30_000 } = {}) {
    super();
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.state = 'open';
    this.buffer = Buffer.alloc(0);
    this.fragments = null; // Buffer[] while a fragmented text message is being received
    this.fragmentSize = 0;
    this.closeInfo = { code: 1006, reason: '' };
    this.alive = true;

    socket.setNoDelay(true);
    socket.setTimeout(0);
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('error', () => {}); // a 'close' always follows
    socket.on('close', () => this.onSocketClose());
    if (heartbeatMs > 0) {
      this.heartbeat = setInterval(() => this.beat(), heartbeatMs);
      this.heartbeat.unref();
    }
    if (head && head.length) this.onData(head);
  }

  get isOpen() {
    return this.state === 'open';
  }

  /** Sends a text message. Returns false when the connection isn't open. */
  send(text) {
    if (this.state !== 'open') return false;
    this.write(encodeFrame(OP.TEXT, Buffer.from(String(text), 'utf8')));
    return true;
  }

  ping(data = Buffer.alloc(0)) {
    if (this.state === 'open') this.write(encodeFrame(OP.PING, data));
  }

  /** Starts the closing handshake. */
  close(code = CLOSE.NORMAL, reason = '') {
    if (this.state !== 'open') return;
    this.state = 'closing';
    this.closeInfo = { code, reason };
    this.write(encodeFrame(OP.CLOSE, closePayload(code, reason)));
    this.closeTimer = setTimeout(() => this.socket.destroy(), CLOSE_TIMEOUT_MS);
    this.closeTimer.unref();
  }

  /** Drops the connection without a closing handshake. */
  terminate() {
    this.socket.destroy();
  }

  write(frame) {
    if (this.socket.destroyed) return;
    if (this.socket.writableLength > MAX_BUFFERED_OUT) {
      this.terminate();
      return;
    }
    this.socket.write(frame);
  }

  beat() {
    if (!this.alive) {
      this.terminate();
      return;
    }
    this.alive = false;
    this.ping();
  }

  fail(code, reason) {
    if (this.state === 'open') this.close(code, reason);
    this.failed = true; // ignore anything else the peer sends
    this.buffer = Buffer.alloc(0);
    this.socket.end();
  }

  /** fail() for use inside parseFrame: always returns false (stop parsing). */
  failFrame(code, reason) {
    this.fail(code, reason);
    return false;
  }

  onData(chunk) {
    if (this.state === 'closed' || this.failed) return;
    this.alive = true;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.state !== 'closed' && !this.failed && this.parseFrame());
  }

  /** Parses one frame from the buffer. Returns true if another parse may succeed. */
  parseFrame() {
    const buf = this.buffer;
    if (buf.length < 2) return false;
    const fin = (buf[0] & 0x80) !== 0;
    const rsv = buf[0] & 0x70;
    const opcode = buf[0] & 0x0f;
    const masked = (buf[1] & 0x80) !== 0;
    let length = buf[1] & 0x7f;
    let offset = 2;

    if (rsv) return this.failFrame(CLOSE.PROTOCOL, 'Reserved bits set');
    if (!masked) return this.failFrame(CLOSE.PROTOCOL, 'Client frames must be masked');
    if (length === 126) {
      if (buf.length < 4) return false;
      length = buf.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (buf.length < 10) return false;
      const big = buf.readBigUInt64BE(2);
      if (big > BigInt(this.maxPayload)) return this.failFrame(CLOSE.TOO_BIG, 'Message too big');
      length = Number(big);
      offset = 10;
    }

    const isControl = opcode >= 0x8;
    if (isControl && (!fin || length > 125)) return this.failFrame(CLOSE.PROTOCOL, 'Invalid control frame');
    if (!isControl && this.fragmentSize + length > this.maxPayload) {
      return this.failFrame(CLOSE.TOO_BIG, 'Message too big');
    }
    if (buf.length < offset + 4 + length) return false;

    const mask = buf.subarray(offset, offset + 4);
    const payload = Buffer.from(buf.subarray(offset + 4, offset + 4 + length));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    this.buffer = buf.subarray(offset + 4 + length);
    this.handleFrame(fin, opcode, payload);
    return true;
  }

  handleFrame(fin, opcode, payload) {
    switch (opcode) {
      case OP.TEXT:
        if (this.fragments) return this.fail(CLOSE.PROTOCOL, 'Expected continuation frame');
        if (fin) return this.deliver([payload]);
        this.fragments = [payload];
        this.fragmentSize = payload.length;
        return undefined;
      case OP.CONT:
        if (!this.fragments) return this.fail(CLOSE.PROTOCOL, 'Unexpected continuation frame');
        this.fragments.push(payload);
        this.fragmentSize += payload.length;
        if (fin) {
          const parts = this.fragments;
          this.fragments = null;
          this.fragmentSize = 0;
          this.deliver(parts);
        }
        return undefined;
      case OP.BINARY:
        return this.fail(CLOSE.UNSUPPORTED, 'Binary messages are not supported');
      case OP.CLOSE:
        return this.onCloseFrame(payload);
      case OP.PING:
        if (this.state === 'open') this.write(encodeFrame(OP.PONG, payload));
        return undefined;
      case OP.PONG:
        this.alive = true;
        return undefined;
      default:
        return this.fail(CLOSE.PROTOCOL, 'Unknown opcode');
    }
  }

  deliver(parts) {
    let text;
    try {
      text = utf8.decode(parts.length === 1 ? parts[0] : Buffer.concat(parts));
    } catch {
      this.fail(CLOSE.INVALID_DATA, 'Invalid UTF-8');
      return;
    }
    if (this.state === 'open') this.emit('message', text);
  }

  onCloseFrame(payload) {
    if (payload.length === 1) return this.fail(CLOSE.PROTOCOL, 'Invalid close payload');
    const code = payload.length >= 2 ? payload.readUInt16BE(0) : CLOSE.NORMAL;
    let reason = '';
    try {
      reason = utf8.decode(payload.subarray(2));
    } catch {
      reason = '';
    }
    if (this.state === 'open') {
      // Echo the close frame, then end the TCP connection.
      this.closeInfo = { code, reason };
      this.state = 'closing';
      const echo = code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : CLOSE.PROTOCOL;
      this.write(encodeFrame(OP.CLOSE, closePayload(echo)));
    }
    this.socket.end();
    return undefined;
  }

  onSocketClose() {
    if (this.state === 'closed') return;
    this.state = 'closed';
    clearInterval(this.heartbeat);
    clearTimeout(this.closeTimer);
    this.emit('close', this.closeInfo.code, this.closeInfo.reason);
  }
}
