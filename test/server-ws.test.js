import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { EventEmitter } from 'node:events';
import { CLOSE_CODES, MAX_REMOTES, createHub } from '../server/hub.js';
import { createServer } from '../server/index.js';
import { acceptKey, encodeFrame } from '../server/ws.js';

const quiet = () => {};

/** WebSocket client wrapper that queues incoming JSON messages. */
function connect(url) {
  const ws = new WebSocket(url);
  const inbox = [];
  const waiters = [];
  ws.addEventListener('message', (e) => {
    const msg = JSON.parse(e.data);
    const i = waiters.findIndex((w) => w.match(msg));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(msg);
    else inbox.push(msg);
  });
  const closed = new Promise((resolve) => ws.addEventListener('close', (e) => resolve(e)));
  const opened = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => reject(new Error('WebSocket failed to open')));
  });
  return {
    ws,
    opened,
    closed,
    send: (msg) => ws.send(JSON.stringify(msg)),
    /** Next message matching `match` (already received or future). */
    next(match = () => true, timeoutMs = 2000) {
      const i = inbox.findIndex(match);
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for message')), timeoutMs);
        waiters.push({ match, resolve: (m) => { clearTimeout(timer); resolve(m); } });
      });
    },
    inbox,
  };
}

const ofType = (type) => (m) => m.type === type;

describe('WebSocket hub over a real server', () => {
  let app;
  let dir;
  let wsBase;
  let hostToken;
  let remoteToken;

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'sonara-ws-'));
    app = await createServer({ port: 0, host: '127.0.0.1', dataDir: path.join(dir, 'data'), musicDir: dir, log: quiet });
    await app.ready;
    wsBase = `ws://127.0.0.1:${app.port}/ws`;
    hostToken = app.auth.hostToken;
    const res = await fetch(`http://127.0.0.1:${app.port}/api/pair`, { method: 'POST', body: JSON.stringify({ code: app.auth.pairingCode }) });
    remoteToken = (await res.json()).token;
  });

  after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  test('remote without a host gets hello, hostStatus false and a failed ack', async () => {
    const remote = connect(`${wsBase}?role=remote&token=${remoteToken}`);
    await remote.opened;
    assert.deepEqual(await remote.next(), { type: 'hello', role: 'remote' });
    assert.deepEqual(await remote.next(), { type: 'hostStatus', connected: false });
    remote.send({ type: 'command', id: 'c0', cmd: 'skip' });
    assert.deepEqual(await remote.next(ofType('ack')), { type: 'ack', id: 'c0', ok: false, error: 'Host not connected' });
    remote.ws.close();
    await remote.closed;
  });

  test('routes commands to the host and acks back to the sender only', async () => {
    const host = connect(`${wsBase}?role=host&token=${hostToken}`);
    await host.opened;
    assert.deepEqual(await host.next(), { type: 'hello', role: 'host' });

    const a = connect(`${wsBase}?role=remote&token=${remoteToken}`);
    const b = connect(`${wsBase}?role=remote&token=${remoteToken}`);
    await Promise.all([a.opened, b.opened]);
    assert.deepEqual(await a.next(ofType('hostStatus')), { type: 'hostStatus', connected: true });
    await b.next(ofType('hostStatus'));

    a.send({ type: 'command', id: 'id-a', cmd: 'setVolume', args: { value: 0.4 } });
    b.send({ type: 'command', id: 'id-b', cmd: 'pause' });
    // The host sees ids namespaced per connection ("<seq>:<id>"), so two clients may use the same id.
    const cmdA = await host.next((m) => typeof m.id === 'string' && m.id.endsWith(':id-a'));
    const cmdB = await host.next((m) => typeof m.id === 'string' && m.id.endsWith(':id-b'));
    assert.deepEqual(cmdA, { type: 'command', id: cmdA.id, cmd: 'setVolume', args: { value: 0.4 }, from: 'remote' });
    assert.deepEqual(cmdB, { type: 'command', id: cmdB.id, cmd: 'pause', args: {}, from: 'remote' });
    assert.notEqual(cmdA.id.split(':')[0], cmdB.id.split(':')[0]);

    host.send({ type: 'ack', id: cmdB.id, ok: false, error: 'Nothing playing' });
    host.send({ type: 'ack', id: cmdA.id, ok: true });
    assert.deepEqual(await a.next(ofType('ack')), { type: 'ack', id: 'id-a', ok: true });
    assert.deepEqual(await b.next(ofType('ack')), { type: 'ack', id: 'id-b', ok: false, error: 'Nothing playing' });
    assert.equal(a.inbox.filter(ofType('ack')).length, 0);

    // State is broadcast to every remote and cached for newcomers.
    const state = { running: true, paused: false, volume: 0.4, track: { title: 'Strobe', artist: 'deadmau5' } };
    host.send({ type: 'state', state });
    assert.deepEqual(await a.next(ofType('state')), { type: 'state', state });
    assert.deepEqual(await b.next(ofType('state')), { type: 'state', state });

    const late = connect(`${wsBase}?role=remote&token=${remoteToken}`);
    await late.opened;
    assert.deepEqual(await late.next(), { type: 'hello', role: 'remote' });
    assert.deepEqual(await late.next(), { type: 'hostStatus', connected: true });
    assert.deepEqual(await late.next(), { type: 'state', state });

    // Host leaves: pending commands fail, remotes learn the host is gone.
    a.send({ type: 'command', id: 'pending-1', cmd: 'skip' });
    await host.next((m) => typeof m.id === 'string' && m.id.endsWith(':pending-1'));
    host.ws.close();
    assert.deepEqual(await a.next(ofType('ack')), { type: 'ack', id: 'pending-1', ok: false, error: 'Host disconnected' });
    assert.deepEqual(await a.next(ofType('hostStatus')), { type: 'hostStatus', connected: false });
    assert.deepEqual(await late.next(ofType('hostStatus')), { type: 'hostStatus', connected: false });
    assert.equal(app.hub.state, null);

    for (const c of [a, b, late]) c.ws.close();
    await Promise.all([a.closed, b.closed, late.closed]);
  });

  test('a new host connection replaces the old one', async () => {
    const first = connect(`${wsBase}?role=host&token=${hostToken}`);
    await first.opened;
    const second = connect(`${wsBase}?role=host&token=${hostToken}`);
    await second.opened;
    const closeEvent = await first.closed;
    assert.equal(closeEvent.code, 4000);
    assert.equal(app.hub.hostConnected, true);
    second.ws.close();
    await second.closed;
  });

  test('ignores malformed messages and keeps the connection', async () => {
    const host = connect(`${wsBase}?role=host&token=${hostToken}`);
    await host.opened;
    const remote = connect(`${wsBase}?role=remote&token=${remoteToken}`);
    await remote.opened;
    remote.ws.send('not json');
    remote.send({ type: 'command', id: 'x'.repeat(500), cmd: 'skip' });
    remote.send({ type: 'command', id: 'ok-1', cmd: '' });
    assert.deepEqual(await remote.next(ofType('ack')), { type: 'ack', id: 'ok-1', ok: false, error: 'Invalid command' });
    remote.send({ type: 'command', id: 'ok-2', cmd: 'resume' });
    assert.match((await host.next(ofType('command'))).id, /^[0-9a-z]+:ok-2$/);
    host.ws.close();
    remote.ws.close();
    await Promise.all([host.closed, remote.closed]);
  });

  test('rejects bad host tokens and roles at the handshake', async () => {
    const attempts = [
      `${wsBase}?role=host&token=${remoteToken}`,
      `${wsBase}?role=host`,
      `${wsBase}?role=admin&token=${hostToken}`,
    ];
    for (const url of attempts) {
      const c = connect(url);
      await assert.rejects(c.opened);
    }
  });

  test('closes remotes with a missing or unknown token with 4401 and never attaches them', async () => {
    for (const url of [`${wsBase}?role=remote&token=wrong`, `${wsBase}?role=remote`]) {
      const c = connect(url);
      const closeEvent = await c.closed;
      assert.equal(closeEvent.code, 4401, url);
      assert.equal(closeEvent.reason, 'Missing or invalid token');
      assert.deepEqual(c.inbox, [], 'no hello or state for an unauthenticated remote');
      assert.equal(app.hub.remoteCount, 0);
    }
  });
});

describe('hub capacity', () => {
  /** Minimal in-memory connection for the hub. */
  function fakeConn() {
    const conn = new EventEmitter();
    conn.sent = [];
    conn.closedWith = null;
    conn.send = (text) => conn.sent.push(JSON.parse(text));
    conn.close = (code, reason) => { conn.closedWith = { code, reason }; };
    return conn;
  }

  test('a remote over the limit is closed with a non-auth code so it retries later', () => {
    const hub = createHub();
    const conns = Array.from({ length: MAX_REMOTES }, () => fakeConn());
    for (const c of conns) hub.attach(c, 'remote');
    assert.equal(hub.remoteCount, MAX_REMOTES);
    const extra = fakeConn();
    hub.attach(extra, 'remote');
    assert.equal(hub.remoteCount, MAX_REMOTES);
    assert.equal(extra.closedWith.code, 1013);
    assert.equal(extra.closedWith.code, CLOSE_CODES.TRY_AGAIN_LATER);
    // Must never be mistaken for a revoked pairing by clients.
    assert.ok(![1008, 4001, 4003, 4401, 4403].includes(extra.closedWith.code));
    assert.deepEqual(extra.sent, []);
  });

  test('notifyPairingCode reaches the host only', () => {
    const hub = createHub();
    const host = fakeConn();
    const remote = fakeConn();
    hub.attach(host, 'host');
    hub.attach(remote, 'remote');
    hub.notifyPairingCode('123456', 'too-many-failures');
    assert.deepEqual(host.sent.at(-1), { type: 'pairingCode', pairingCode: '123456', reason: 'too-many-failures' });
    assert.ok(!remote.sent.some((m) => m.type === 'pairingCode'));
  });
});

describe('RFC 6455 framing (raw socket)', () => {
  let app;
  let dir;

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'sonara-wsraw-'));
    app = await createServer({ port: 0, host: '127.0.0.1', dataDir: path.join(dir, 'data'), musicDir: dir, log: quiet });
    await app.ready;
  });

  after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  /** Opens a raw socket, performs the handshake and returns helpers for frames. */
  async function rawClient() {
    const socket = net.connect(app.port, '127.0.0.1');
    await new Promise((resolve) => socket.once('connect', resolve));
    const key = randomBytes(16).toString('base64');
    socket.write([
      `GET /ws?role=host&token=${app.auth.hostToken} HTTP/1.1`,
      `Host: 127.0.0.1:${app.port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`,
      'Sec-WebSocket-Version: 13',
      '', '',
    ].join('\r\n'));
    let buf = Buffer.alloc(0);
    const ended = new Promise((resolve) => socket.once('close', resolve));
    socket.on('data', (d) => { buf = Buffer.concat([buf, d]); });
    const waitFor = async (pred, ms = 2000) => {
      const start = Date.now();
      while (!pred(buf)) {
        if (Date.now() - start > ms) throw new Error('timeout');
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    await waitFor((b) => b.includes('\r\n\r\n'));
    const headEnd = buf.indexOf('\r\n\r\n') + 4;
    const head = buf.subarray(0, headEnd).toString();
    buf = buf.subarray(headEnd);
    assert.match(head, /^HTTP\/1\.1 101/);
    assert.ok(head.includes(`Sec-WebSocket-Accept: ${acceptKey(key)}`));
    return {
      socket,
      ended,
      get buffer() { return buf; },
      waitFor,
      /** Sends a masked client frame. */
      frame(opcode, payload, { fin = true, masked = true, lengthOverride } = {}) {
        const data = Buffer.from(payload);
        const mask = randomBytes(4);
        const len = lengthOverride ?? data.length;
        let header;
        if (len < 126) header = Buffer.from([0, len]);
        else if (len < 65536) { header = Buffer.alloc(4); header[1] = 126; header.writeUInt16BE(len, 2); }
        else { header = Buffer.alloc(10); header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
        header[0] = (fin ? 0x80 : 0) | opcode;
        if (masked) header[1] |= 0x80;
        const body = masked ? Buffer.from(data.map((b, i) => b ^ mask[i & 3])) : data;
        socket.write(Buffer.concat(masked ? [header, mask, body] : [header, body]));
      },
    };
  }

  /** Decodes the server frames in a buffer. */
  function serverFrames(buf) {
    const frames = [];
    let pos = 0;
    while (pos + 2 <= buf.length) {
      let len = buf[pos + 1] & 0x7f;
      let off = pos + 2;
      if (len === 126) { len = buf.readUInt16BE(pos + 2); off = pos + 4; }
      else if (len === 127) { len = Number(buf.readBigUInt64BE(pos + 2)); off = pos + 10; }
      if (off + len > buf.length) break;
      frames.push({ fin: (buf[pos] & 0x80) !== 0, opcode: buf[pos] & 0x0f, payload: buf.subarray(off, off + len) });
      pos = off + len;
    }
    return frames;
  }

  test('reassembles fragmented text and answers pings', async () => {
    const c = await rawClient();
    c.frame(0x9, 'hi'); // ping
    await c.waitFor((b) => serverFrames(b).some((f) => f.opcode === 0xa));
    assert.equal(serverFrames(c.buffer).find((f) => f.opcode === 0xa).payload.toString(), 'hi');

    // The hub sends nothing back to a host for `state`, so watch its cached state instead.
    // The split points fall inside the multi-byte '✓' to prove UTF-8 is decoded after reassembly.
    const msg = Buffer.from(JSON.stringify({ type: 'state', state: { status: 'fragmented ✓' } }));
    const tick = msg.indexOf(Buffer.from('✓'));
    c.frame(0x1, msg.subarray(0, tick + 1), { fin: false });
    c.frame(0x9, 'mid'); // control frames may be interleaved
    c.frame(0x0, msg.subarray(tick + 1, tick + 2), { fin: false });
    c.frame(0x0, msg.subarray(tick + 2), { fin: true });
    const start = Date.now();
    while (!app.hub.state && Date.now() - start < 2000) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(app.hub.state, { status: 'fragmented ✓' });

    c.frame(0x8, Buffer.from([0x03, 0xe8])); // close 1000
    await c.ended;
    const close = serverFrames(c.buffer).find((f) => f.opcode === 0x8);
    assert.equal(close.payload.readUInt16BE(0), 1000);
  });

  test('closes with 1002 on unmasked client frames', async () => {
    const c = await rawClient();
    c.frame(0x1, 'hello', { masked: false });
    await c.ended;
    const close = serverFrames(c.buffer).find((f) => f.opcode === 0x8);
    assert.equal(close.payload.readUInt16BE(0), 1002);
  });

  test('closes with 1009 when a message exceeds 1 MB, before receiving it', async () => {
    const c = await rawClient();
    c.frame(0x1, Buffer.alloc(16), { lengthOverride: 2 * 1024 * 1024 });
    await c.ended;
    const close = serverFrames(c.buffer).find((f) => f.opcode === 0x8);
    assert.equal(close.payload.readUInt16BE(0), 1009);
  });

  test('accepts a message using a 64-bit length up to the limit', async () => {
    const c = await rawClient();
    const big = JSON.stringify({ type: 'state', state: { pad: 'x'.repeat(70_000) } });
    c.frame(0x1, big);
    const start = Date.now();
    while (app.hub.state?.pad?.length !== 70_000 && Date.now() - start < 2000) await new Promise((r) => setTimeout(r, 10));
    assert.equal(app.hub.state.pad.length, 70_000);
    c.socket.destroy();
  });

  test('closes with 1007 on invalid UTF-8', async () => {
    const c = await rawClient();
    c.frame(0x1, Buffer.from([0xc3, 0x28]));
    await c.ended;
    assert.equal(serverFrames(c.buffer).find((f) => f.opcode === 0x8).payload.readUInt16BE(0), 1007);
  });

  test('encodeFrame uses 16- and 64-bit lengths', () => {
    assert.equal(encodeFrame(1, Buffer.alloc(125))[1], 125);
    assert.equal(encodeFrame(1, Buffer.alloc(300))[1], 126);
    assert.equal(encodeFrame(1, Buffer.alloc(70_000))[1], 127);
    assert.equal(Number(encodeFrame(1, Buffer.alloc(70_000)).readBigUInt64BE(2)), 70_000);
  });

  test('rejects a handshake without a valid key', async () => {
    const res = await new Promise((resolve) => {
      const socket = net.connect(app.port, '127.0.0.1', () => {
        socket.write(`GET /ws?role=host&token=${app.auth.hostToken} HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n\r\n`);
      });
      let data = '';
      socket.on('data', (d) => { data += d; });
      socket.on('close', () => resolve(data));
    });
    assert.match(res, /^HTTP\/1\.1 400/);
  });
});
