// Run: node --test mobile/test/
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeHost,
  wsUrl,
  resolveArtwork,
  pair,
  PairingError,
  throttle,
  backoffDelay,
  createRemoteClient,
  CommandError,
  describeConnection,
  formatTime,
  isLongCommand,
  LONG_ACK_TIMEOUT_MS,
} from '../src/client.js';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

function fakeClock() {
  let t = 1_000_000;
  let nextId = 1;
  const timers = new Map();
  const clock = {
    now: () => t,
    setTimeout: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: t + Math.max(0, ms || 0), fn });
      return id;
    },
    clearTimeout: (id) => {
      timers.delete(id);
    },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let best = null;
        for (const [id, tm] of timers) if (tm.at <= end && (!best || tm.at < best[1].at)) best = [id, tm];
        if (!best) break;
        timers.delete(best[0]);
        t = best[1].at;
        best[1].fn();
      }
      t = end;
    },
    count: () => timers.size,
  };
  return clock;
}

function fakeWebSocketClass() {
  const instances = [];
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.closed = false;
      instances.push(this);
    }
    send(data) {
      if (this.closed) throw new Error('closed');
      this.sent.push(JSON.parse(data));
    }
    close() {
      this.closed = true;
    }
    // server-side helpers
    serverOpen() {
      this.onopen && this.onopen({});
    }
    serverSend(obj) {
      this.onmessage && this.onmessage({ data: JSON.stringify(obj) });
    }
    serverClose(code = 1006, reason = '') {
      this.closed = true;
      this.onclose && this.onclose({ code, reason });
    }
    lastSent() {
      return this.sent[this.sent.length - 1];
    }
  }
  FakeWS.instances = instances;
  return FakeWS;
}

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  fn.calls = calls;
  return fn;
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (body === undefined) throw new Error('no body');
      return body;
    },
  };
}

function setup(opts = {}) {
  const clock = fakeClock();
  const WS = fakeWebSocketClass();
  const client = createRemoteClient({
    WebSocket: WS,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: clock.now,
    random: () => 0.5, // no jitter, deterministic ids
    ackTimeoutMs: 1000,
    backoff: { minMs: 500, maxMs: 8000, factor: 2, jitter: 0 },
    // Never touch the real network: by default the token check finds the computer unreachable.
    fetch: fakeFetch(() => Promise.reject(new TypeError('Network request failed'))),
    ...opts,
  });
  return { clock, WS, client };
}

// Let pending promise callbacks run.
const tick = () => new Promise((r) => setImmediate(r));

// ---------------------------------------------------------------------------
// Addresses / artwork
// ---------------------------------------------------------------------------

describe('addresses', () => {
  test('normalizeHost adds default port and strips scheme/path', () => {
    assert.equal(normalizeHost('192.168.1.20'), '192.168.1.20:4870');
    assert.equal(normalizeHost(' http://192.168.1.20:5000/ '), '192.168.1.20:5000');
    assert.equal(normalizeHost('pc.local/'), 'pc.local:4870');
    assert.equal(normalizeHost('[fe80::1]'), '[fe80::1]:4870');
    assert.equal(normalizeHost('[fe80::1]:99'), '[fe80::1]:99');
    assert.equal(normalizeHost(''), '');
  });

  test('wsUrl uses role=remote and encodes the token', () => {
    assert.equal(wsUrl('10.0.0.5', 'a+b/c'), 'ws://10.0.0.5:4870/ws?role=remote&token=a%2Bb%2Fc');
  });

  test('resolveArtwork prefixes relative URLs and keeps absolute ones', () => {
    assert.equal(resolveArtwork('/api/artwork/x', '10.0.0.5:4870'), 'http://10.0.0.5:4870/api/artwork/x');
    assert.equal(resolveArtwork('api/artwork/x', '10.0.0.5'), 'http://10.0.0.5:4870/api/artwork/x');
    assert.equal(resolveArtwork('https://i.ytimg.com/vi/a/hq.jpg', '10.0.0.5:4870'), 'https://i.ytimg.com/vi/a/hq.jpg');
    assert.equal(resolveArtwork('//cdn.example/a.jpg', '10.0.0.5'), 'http://cdn.example/a.jpg');
    assert.equal(resolveArtwork('data:image/png;base64,AAA', 'h'), 'data:image/png;base64,AAA');
    assert.equal(resolveArtwork('', 'h'), null);
    assert.equal(resolveArtwork(null, 'h'), null);
    assert.equal(resolveArtwork('/api/artwork/x', null), null);
  });

  test('resolveArtwork adds the phone token to server /api/ URLs', () => {
    const h = '10.0.0.5:4870';
    assert.equal(resolveArtwork('/api/artwork/abc', h, 'p/t+1'), 'http://10.0.0.5:4870/api/artwork/abc?token=p%2Ft%2B1');
    // A token already in the URL (e.g. the desktop's own) is replaced by the phone's.
    assert.equal(resolveArtwork('/api/artwork/abc?token=HOST&s=1', h, 'ph'), 'http://10.0.0.5:4870/api/artwork/abc?s=1&token=ph');
    // Absolute URL on the paired computer: same treatment.
    assert.equal(resolveArtwork('http://10.0.0.5:4870/api/artwork/abc', h, 'ph'), 'http://10.0.0.5:4870/api/artwork/abc?token=ph');
    // Other hosts never get our token.
    assert.equal(resolveArtwork('https://i.ytimg.com/vi/a/hq.jpg?x=1', h, 'ph'), 'https://i.ytimg.com/vi/a/hq.jpg?x=1');
    assert.equal(resolveArtwork('http://10.0.0.50:4870/api/artwork/abc', h, 'ph'), 'http://10.0.0.50:4870/api/artwork/abc');
    // Non-API server paths and calls without a token are left alone.
    assert.equal(resolveArtwork('/covers/a.jpg', h, 'ph'), 'http://10.0.0.5:4870/covers/a.jpg');
    assert.equal(resolveArtwork('/api/artwork/abc', h), 'http://10.0.0.5:4870/api/artwork/abc');
  });
});

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------

describe('pair', () => {
  test('success returns normalized host and token', async () => {
    const f = fakeFetch(() => jsonResponse(200, { token: 'tok123' }));
    const res = await pair('192.168.1.20', '123 456', { fetch: f });
    assert.deepEqual(res, { host: '192.168.1.20:4870', token: 'tok123' });
    assert.equal(f.calls[0].url, 'http://192.168.1.20:4870/api/pair');
    assert.equal(f.calls[0].init.method, 'POST');
    assert.deepEqual(JSON.parse(f.calls[0].init.body), { code: '123456' });
  });

  test('wrong code -> invalid-code', async () => {
    const f = fakeFetch(() => jsonResponse(401, { error: 'bad code' }));
    await assert.rejects(pair('h', '000000', { fetch: f }), (e) => e instanceof PairingError && e.kind === 'invalid-code');
  });

  test('network failure -> unreachable', async () => {
    const f = fakeFetch(() => {
      throw new TypeError('Network request failed');
    });
    await assert.rejects(pair('h', '123456', { fetch: f }), (e) => e.kind === 'unreachable');
  });

  test('rate limited and server errors', async () => {
    await assert.rejects(pair('h', '123456', { fetch: fakeFetch(() => jsonResponse(429, {})) }), (e) => e.kind === 'rate-limited');
    await assert.rejects(pair('h', '123456', { fetch: fakeFetch(() => jsonResponse(500)) }), (e) => e.kind === 'server');
    await assert.rejects(pair('h', '123456', { fetch: fakeFetch(() => jsonResponse(200, {})) }), (e) => e.kind === 'server');
  });

  test('validates input without calling the server', async () => {
    const f = fakeFetch(() => jsonResponse(200, { token: 't' }));
    await assert.rejects(pair('', '123456', { fetch: f }), (e) => e.kind === 'bad-input');
    await assert.rejects(pair('h', '12345', { fetch: f }), (e) => e.kind === 'bad-input');
    assert.equal(f.calls.length, 0);
  });

  test('times out when the server never answers', async () => {
    const clock = fakeClock();
    const f = fakeFetch(() => new Promise(() => {}));
    const p = pair('h', '123456', { fetch: f, timeoutMs: 3000, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout });
    await tick();
    clock.advance(3000);
    await assert.rejects(p, (e) => e.kind === 'unreachable');
  });
});

// ---------------------------------------------------------------------------
// Connection, commands, state
// ---------------------------------------------------------------------------

describe('remote client', () => {
  test('connects with the documented URL and reports status', () => {
    const { WS, client } = setup();
    const seen = [];
    client.subscribe((s) => seen.push(s.status));
    client.connect('192.168.1.20', 'tok');
    assert.equal(WS.instances.length, 1);
    assert.equal(WS.instances[0].url, 'ws://192.168.1.20:4870/ws?role=remote&token=tok');
    assert.equal(client.getSnapshot().status, 'connecting');
    WS.instances[0].serverOpen();
    assert.equal(client.getSnapshot().status, 'connected');
    assert.deepEqual(seen, ['connecting', 'connected']);
  });

  test('command is sent with id and resolves on ok ack', async () => {
    const { WS, client } = setup();
    client.connect('h', 't');
    const ws = WS.instances[0];
    ws.serverOpen();
    const p = client.send('setVolume', { value: 0.4 });
    const msg = ws.lastSent();
    assert.equal(msg.type, 'command');
    assert.equal(msg.cmd, 'setVolume');
    assert.deepEqual(msg.args, { value: 0.4 });
    assert.match(msg.id, /^[0-9a-f-]{36}$/);
    ws.serverSend({ type: 'ack', id: msg.id, ok: true });
    const ack = await p;
    assert.equal(ack.ok, true);
    assert.equal(client.pendingCount(), 0);
  });

  test('ack with ok:false rejects with the server error', async () => {
    const { WS, client } = setup();
    client.connect('h', 't');
    const ws = WS.instances[0];
    ws.serverOpen();
    const p = client.send('setEq', { bass: 3, mid: 0, treble: 0 });
    ws.serverSend({ type: 'ack', id: ws.lastSent().id, ok: false, error: 'EQ is not available' });
    await assert.rejects(p, (e) => e instanceof CommandError && e.kind === 'rejected' && e.message === 'EQ is not available');
  });

  test('command times out without ack', async () => {
    const { WS, client, clock } = setup();
    client.connect('h', 't');
    WS.instances[0].serverOpen();
    const p = client.send('pause');
    clock.advance(999);
    assert.equal(client.pendingCount(), 1);
    clock.advance(1);
    await assert.rejects(p, (e) => e.kind === 'timeout' && e.cmd === 'pause' && e.message === 'The DJ did not answer in time.');
    assert.equal(client.pendingCount(), 0);
  });

  test('slow start/setMood/skip acks within the long timeout resolve', async () => {
    const { WS, client, clock } = setup({ idleProbeMs: 0 });
    client.connect('h', 't');
    const ws = WS.instances[0];
    ws.serverOpen();
    for (const cmd of ['start', 'setMood', 'skip']) {
      const p = client.send(cmd, { mood: 'focus' });
      const id = ws.lastSent().id;
      clock.advance(30000); // planning + loading the first track
      assert.equal(client.pendingCount(), 1, `${cmd} still pending`);
      ws.serverSend({ type: 'ack', id, ok: true });
      assert.equal((await p).ok, true);
    }
  });

  test('a long command times out at LONG_ACK_TIMEOUT_MS with a "still working" error', async () => {
    const { WS, client, clock } = setup({ idleProbeMs: 0 });
    client.connect('h', 't');
    WS.instances[0].serverOpen();
    const p = client.send('start');
    clock.advance(LONG_ACK_TIMEOUT_MS - 1);
    assert.equal(client.pendingCount(), 1);
    clock.advance(1);
    await assert.rejects(p, (e) => e.kind === 'timeout' && e.cmd === 'start' && /still working/.test(e.message));
    assert.ok(LONG_ACK_TIMEOUT_MS < 60000, 'below the hub pending TTL');
    assert.equal(isLongCommand('start') && isLongCommand('setMood') && isLongCommand('skip'), true);
    assert.equal(isLongCommand('pause'), false);
    assert.equal(isLongCommand('dislike'), true);
    assert.equal(isLongCommand('like'), false);
  });

  test('send accepts a per-call timeout', async () => {
    const { WS, client, clock } = setup({ idleProbeMs: 0 });
    client.connect('h', 't');
    WS.instances[0].serverOpen();
    const p = client.send('pause', {}, { timeoutMs: 3000 });
    clock.advance(2999);
    assert.equal(client.pendingCount(), 1);
    clock.advance(1);
    await assert.rejects(p, (e) => e.kind === 'timeout');
  });

  test('send fails fast when offline or host is not connected', async () => {
    const { WS, client } = setup();
    await assert.rejects(client.send('start'), (e) => e.kind === 'offline');
    client.connect('h', 't');
    const ws = WS.instances[0];
    ws.serverOpen();
    ws.serverSend({ type: 'hostStatus', connected: false });
    assert.equal(client.getSnapshot().hostConnected, false);
    await assert.rejects(client.send('start'), (e) => e.kind === 'host-offline');
    ws.serverSend({ type: 'hostStatus', connected: true });
    assert.equal(client.getSnapshot().hostConnected, true);
  });

  test('state messages update the snapshot and notify subscribers', () => {
    const { WS, client } = setup();
    const states = [];
    client.subscribe((s) => states.push(s.state));
    client.connect('h', 't');
    const ws = WS.instances[0];
    ws.serverOpen();
    ws.serverSend({ type: 'hello', role: 'remote' });
    ws.serverSend({ type: 'state', state: { running: true, volume: 0.8 } });
    ws.serverSend({ type: 'state', state: { running: true, volume: 0.5 } });
    ws.onmessage({ data: 'not json' }); // ignored
    const snap = client.getSnapshot();
    assert.equal(snap.state.volume, 0.5);
    assert.equal(snap.stateVersion, 2);
    assert.equal(snap.hostConnected, true);
    assert.equal(states.filter(Boolean).length >= 2, true);
  });

  test('reconnects with exponential backoff after close and resets after success', () => {
    const { WS, client, clock } = setup();
    client.connect('h', 't');
    WS.instances[0].serverOpen();
    WS.instances[0].serverClose(1006);
    assert.equal(client.getSnapshot().status, 'reconnecting');
    assert.equal(client.getSnapshot().hostConnected, null);

    clock.advance(499);
    assert.equal(WS.instances.length, 1);
    clock.advance(1); // 500 ms
    assert.equal(WS.instances.length, 2);

    WS.instances[1].serverClose(1006); // fails again -> 1000 ms
    clock.advance(999);
    assert.equal(WS.instances.length, 2);
    clock.advance(1);
    assert.equal(WS.instances.length, 3);

    WS.instances[2].serverOpen();
    assert.equal(client.getSnapshot().status, 'connected');
    WS.instances[2].serverClose(1001); // back to 500 ms after a successful connection
    clock.advance(500);
    assert.equal(WS.instances.length, 4);
    assert.equal(WS.instances[3].url, WS.instances[0].url);
  });

  test('pending commands are rejected when the socket drops', async () => {
    const { WS, client } = setup();
    client.connect('h', 't');
    WS.instances[0].serverOpen();
    const p = client.send('pause');
    WS.instances[0].serverClose(1006);
    await assert.rejects(p, (e) => e.kind === 'disconnected');
  });

  test('auth close code stops reconnecting and reports unauthorized', () => {
    const { WS, client, clock } = setup();
    client.connect('h', 't');
    WS.instances[0].serverClose(4001);
    assert.equal(client.getSnapshot().status, 'unauthorized');
    clock.advance(60000);
    assert.equal(WS.instances.length, 1);
  });

  test('token rejected during the handshake (401 -> close 1006): token check reports unauthorized', async () => {
    const f = fakeFetch((url) => jsonResponse(url.includes('/api/') ? 401 : 200, { error: 'Missing or invalid token' }));
    const { WS, client, clock } = setup({ fetch: f });
    client.connect('192.168.1.20', 'old-token');
    WS.instances[0].serverClose(1006); // closed before onopen
    assert.equal(client.getSnapshot().status, 'reconnecting');
    assert.equal(f.calls.length, 1);
    assert.match(f.calls[0].url, /^http:\/\/192\.168\.1\.20:4870\/api\//);
    assert.equal(f.calls[0].init.headers.Authorization, 'Bearer old-token');
    await tick();
    assert.equal(client.getSnapshot().status, 'unauthorized');
    assert.equal(describeConnection(client.getSnapshot()), 'This phone is no longer paired. Enter a new code.');
    clock.advance(60000);
    assert.equal(WS.instances.length, 1, 'no more retries');
    assert.equal(clock.count(), 0);
  });

  test('handshake failure with a valid token or unreachable computer keeps retrying', async () => {
    for (const handler of [() => jsonResponse(404, { error: 'Not analysed yet' }), () => Promise.reject(new TypeError('Network request failed'))]) {
      const f = fakeFetch(handler);
      const { WS, client, clock } = setup({ fetch: f });
      client.connect('h', 't');
      WS.instances[0].serverClose(1006);
      await tick();
      assert.equal(client.getSnapshot().status, 'reconnecting');
      clock.advance(500);
      assert.equal(WS.instances.length, 2);
      WS.instances[1].serverClose(1006);
      await tick();
      assert.equal(f.calls.length, 2, 'one token check per failed handshake');
      assert.equal(client.getSnapshot().status, 'reconnecting');
      client.disconnect();
    }
  });

  test('a drop after a successful open does not check the token', async () => {
    const f = fakeFetch(() => jsonResponse(401, {}));
    const { WS, client } = setup({ fetch: f });
    client.connect('h', 't');
    WS.instances[0].serverOpen();
    WS.instances[0].serverClose(1006);
    await tick();
    assert.equal(f.calls.length, 0);
    assert.equal(client.getSnapshot().status, 'reconnecting');
  });

  test('a 401 in the close reason (OkHttp handshake error) means unauthorized', () => {
    const { WS, client, clock } = setup();
    client.connect('h', 't');
    WS.instances[0].serverClose(1006, "Expected HTTP 101 response but was '401 Unauthorized'");
    assert.equal(client.getSnapshot().status, 'unauthorized');
    clock.advance(60000);
    assert.equal(WS.instances.length, 1);
  });

  test('a stale token check result is ignored after re-pairing', async () => {
    let answer;
    const f = fakeFetch(() => new Promise((r) => (answer = r)));
    const { WS, client } = setup({ fetch: f });
    client.connect('h', 'old');
    WS.instances[0].serverClose(1006);
    client.connect('h', 'new'); // user paired again meanwhile
    answer(jsonResponse(401, {}));
    await tick();
    assert.equal(client.getSnapshot().status, 'connecting');
  });

  test('1008 "too many remotes" is retryable, not unauthorized', () => {
    const { WS, client, clock } = setup();
    client.connect('h', 't');
    WS.instances[0].serverOpen();
    WS.instances[0].serverClose(1008, 'Too many remotes connected');
    const snap = client.getSnapshot();
    assert.equal(snap.status, 'reconnecting');
    assert.equal(snap.lastCloseCode, 1008);
    assert.match(describeConnection(snap, clock.now()), /Too many phones/);
    clock.advance(500);
    assert.equal(WS.instances.length, 2);
  });

  test('liveness: a quiet link is probed and kept when the server answers', () => {
    const { WS, client, clock } = setup({ idleProbeMs: 20000, probeTimeoutMs: 5000 });
    client.connect('h', 't');
    const ws = WS.instances[0];
    ws.serverOpen();
    clock.advance(19999);
    assert.equal(ws.sent.length, 0);
    clock.advance(1);
    const probe = ws.lastSent();
    assert.equal(probe.type, 'command');
    assert.equal(probe.cmd, ''); // the hub answers this itself ("Invalid command"); it never reaches the host
    ws.serverSend({ type: 'ack', id: probe.id, ok: false, error: 'Invalid command' });
    clock.advance(5000);
    assert.equal(client.getSnapshot().status, 'connected');
    assert.equal(WS.instances.length, 1);
  });

  test('liveness: state traffic keeps the link alive without probes', () => {
    const { WS, client, clock } = setup({ idleProbeMs: 20000, probeTimeoutMs: 5000 });
    client.connect('h', 't');
    const ws = WS.instances[0];
    ws.serverOpen();
    for (let i = 0; i < 60; i++) {
      clock.advance(1000);
      ws.serverSend({ type: 'state', state: { running: true } });
    }
    assert.equal(ws.sent.length, 0);
  });

  test('liveness: a half-open socket is dropped and the client reconnects', async () => {
    const { WS, client, clock } = setup({ idleProbeMs: 20000, probeTimeoutMs: 5000 });
    client.connect('h', 't');
    const ws = WS.instances[0];
    ws.serverOpen();
    ws.serverSend({ type: 'state', state: { running: true } });
    clock.advance(20000 + 4999);
    assert.equal(client.getSnapshot().status, 'connected');
    const p = client.send('start'); // long command still pending when the link is found dead
    clock.advance(1); // probe unanswered
    await assert.rejects(p, (e) => e.kind === 'disconnected');
    assert.equal(client.getSnapshot().status, 'reconnecting');
    assert.equal(ws.closed, true);
    assert.equal(client.getSnapshot().state.running, true, 'last state kept for display');
    clock.advance(500);
    assert.equal(WS.instances.length, 2);
  });

  test('liveness: an ack timeout probes the link at once', () => {
    const { WS, client, clock } = setup({ idleProbeMs: 20000, probeTimeoutMs: 2000 });
    client.connect('h', 't');
    const ws = WS.instances[0];
    ws.serverOpen();
    client.send('pause').catch(() => {});
    clock.advance(1000); // ack timeout (1 s in tests)
    assert.equal(ws.lastSent().cmd, '');
    clock.advance(2000);
    assert.equal(client.getSnapshot().status, 'reconnecting');
  });

  test('retryNow probes a socket that still looks connected (app back in the foreground)', () => {
    const { WS, client, clock } = setup({ idleProbeMs: 20000, probeTimeoutMs: 3000 });
    client.connect('h', 't');
    const ws = WS.instances[0];
    ws.serverOpen();
    client.retryNow();
    assert.equal(ws.lastSent().cmd, '');
    clock.advance(3000);
    assert.equal(client.getSnapshot().status, 'reconnecting');
    client.retryNow(); // no socket now: reconnects at once
    assert.equal(WS.instances.length, 2);
  });

  test('disconnect stops retries and closes the socket', () => {
    const { WS, client, clock } = setup();
    client.connect('h', 't');
    WS.instances[0].serverOpen();
    WS.instances[0].serverClose(1006);
    client.disconnect({ clear: true });
    clock.advance(60000);
    assert.equal(WS.instances.length, 1);
    assert.equal(client.getSnapshot().status, 'idle');
    assert.equal(client.getSnapshot().state, null);

    client.connect('h2', 't2');
    const ws = WS.instances[1];
    ws.serverOpen();
    client.disconnect();
    assert.equal(ws.closed, true);
    assert.equal(clock.count(), 0);
  });

  test('backoffDelay caps at max and applies jitter', () => {
    const cfg = { minMs: 500, maxMs: 4000, factor: 2, jitter: 0 };
    assert.deepEqual([0, 1, 2, 3, 4, 10].map((a) => backoffDelay(a, cfg)), [500, 1000, 2000, 4000, 4000, 4000]);
    const j = { ...cfg, jitter: 0.2 };
    assert.equal(backoffDelay(1, j, () => 0), 800);
    assert.equal(backoffDelay(1, j, () => 1), 1200);
  });

  test('describeConnection gives plain-language status', () => {
    assert.equal(describeConnection({ status: 'connected', hostConnected: true }), 'Connected');
    assert.match(describeConnection({ status: 'connected', hostConnected: false }), /waiting for SONARA/);
    assert.equal(describeConnection({ status: 'reconnecting', nextRetryAt: 5000 }, 2100), 'Connection lost — trying again in 3s');
  });

  test('formatTime', () => {
    assert.equal(formatTime(42), '0:42');
    assert.equal(formatTime(125.9), '2:05');
    assert.equal(formatTime(3725), '1:02:05');
    assert.equal(formatTime(null), '0:00');
  });
});

// ---------------------------------------------------------------------------
// Throttle
// ---------------------------------------------------------------------------

describe('throttle', () => {
  test('runs the first call at once, coalesces the rest, sends the latest value last', () => {
    const clock = fakeClock();
    const calls = [];
    const t = throttle((v) => calls.push([clock.now(), v]), 100, clock);
    const t0 = clock.now();
    t(1);
    t(2);
    t(3);
    assert.deepEqual(calls, [[t0, 1]]);
    clock.advance(100);
    assert.deepEqual(calls, [[t0, 1], [t0 + 100, 3]]);
    clock.advance(500);
    assert.equal(calls.length, 2);
  });

  test('limits a continuous drag to about 10 sends per second', () => {
    const clock = fakeClock();
    let n = 0;
    const t = throttle(() => n++, 100, clock);
    for (let i = 0; i < 100; i++) {
      t(i);
      clock.advance(10); // 100 calls over 1 s
    }
    clock.advance(200);
    assert.ok(n >= 10 && n <= 11, `sent ${n} times`);
  });

  test('flush sends the pending value now; cancel drops it', () => {
    const clock = fakeClock();
    const calls = [];
    const t = throttle((v) => calls.push(v), 100, clock);
    t('a');
    t('b');
    assert.equal(t.pending(), true);
    t.flush();
    assert.deepEqual(calls, ['a', 'b']);
    assert.equal(t.pending(), false);
    clock.advance(10);
    t('c');
    t.cancel();
    clock.advance(1000);
    assert.deepEqual(calls, ['a', 'b']);
  });

  test('a call after a quiet period runs immediately', () => {
    const clock = fakeClock();
    const calls = [];
    const t = throttle((v) => calls.push(v), 100, clock);
    t(1);
    clock.advance(250);
    t(2);
    assert.deepEqual(calls, [1, 2]);
  });
});
