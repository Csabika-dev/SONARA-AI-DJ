// MCP link: host-token fetch, agent WebSocket, acks, reconnect, timeouts, loopback-only SONARA_URL (FREE-AI §3.1).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SONARA_URL, MESSAGES, createLink, messagesFor, pageUrlFor, resolveSonaraUrl } from '../server/mcp-link.js';

const TOKEN = 'host-token-123';

/** Fake WebSocket class; `onSocket(ws)` scripts the server side of every new connection. */
function fakeWebSocket(onSocket) {
  const sockets = [];
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.sent = [];
      this.listeners = {};
      this.closed = false;
      sockets.push(this);
      queueMicrotask(() => onSocket(this));
    }
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
    emit(type, event = {}) { for (const fn of this.listeners[type] || []) fn(event); }
    deliver(msg) { this.emit('message', { data: JSON.stringify(msg) }); }
    send(text) { this.sent.push(JSON.parse(text)); this.onSend?.(JSON.parse(text)); }
    close(code = 1000) {
      if (this.closed) return;
      this.closed = true;
      queueMicrotask(() => this.emit('close', { code }));
    }
  }
  return { FakeWS, sockets };
}

/** A SONARA that is up: hello, host connected, a state, and acks every command (with a result for setJourney). */
function happyServer({ host = true, state = { running: true }, ack } = {}) {
  return (ws) => {
    ws.deliver({ type: 'hello', role: 'agent' });
    ws.deliver({ type: 'hostStatus', connected: host });
    if (host && state) ws.deliver({ type: 'state', state });
    ws.onSend = (msg) => {
      if (msg.type !== 'command') return;
      const reply = ack ? ack(msg) : { type: 'ack', id: msg.id, ok: true };
      if (reply) queueMicrotask(() => ws.deliver(reply));
    };
  };
}

function fakeFetch({ token = TOKEN, down = false, routes = {} } = {}) {
  const calls = [];
  let currentToken = token;
  const fn = async (url, init = {}) => {
    calls.push({ url, auth: init.headers?.Authorization ?? null });
    if (down) throw new TypeError('fetch failed');
    const path = new URL(url).pathname + new URL(url).search;
    if (path === '/api/host-token') return json(200, { token: currentToken, pairingCode: '123456' });
    if (init.headers?.Authorization !== `Bearer ${currentToken}`) return json(401, { error: 'Missing or invalid token' });
    const route = Object.keys(routes).find((p) => path.startsWith(p));
    return route ? json(200, routes[route]) : json(404, { error: 'Not found' });
  };
  fn.calls = calls;
  fn.rotate = (next) => { currentToken = next; };
  return fn;
}

function json(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

describe('SONARA_URL', () => {
  test('only loopback http URLs are accepted', () => {
    assert.equal(resolveSonaraUrl(undefined), 'http://127.0.0.1:4870');
    assert.equal(resolveSonaraUrl(''), new URL(DEFAULT_SONARA_URL).origin);
    assert.equal(resolveSonaraUrl('http://localhost:4870/'), 'http://localhost:4870');
    assert.equal(resolveSonaraUrl('http://[::1]:5000'), 'http://[::1]:5000');
    for (const bad of ['http://192.168.1.20:4870', 'https://127.0.0.1:4870', 'http://example.com', 'http://user:pw@127.0.0.1:4870', 'ftp://127.0.0.1', 'http://127.0.0.1:4870/api']) {
      assert.throws(() => resolveSonaraUrl(bad), /must point at this computer/, bad);
    }
    assert.throws(() => createLink({ baseUrl: 'http://10.0.0.2:4870' }), /must point at this computer/);
  });
});

describe('link', () => {
  test('SONARA not running: commands and status explain how to start it', async () => {
    const { FakeWS, sockets } = fakeWebSocket(happyServer());
    const link = createLink({ fetchImpl: fakeFetch({ down: true }), WebSocketImpl: FakeWS });
    assert.deepEqual(await link.command('skip'), { ok: false, error: MESSAGES.serverDown });
    const st = await link.status();
    assert.equal(st.server, false);
    assert.equal(st.error, MESSAGES.serverDown);
    await assert.rejects(link.get('/api/library'), (e) => e.message === MESSAGES.serverDown);
    assert.equal(sockets.length, 0);
  });

  test('connects lazily as role=agent with the host token and routes acks (with result)', async () => {
    const fetchImpl = fakeFetch();
    const { FakeWS, sockets } = fakeWebSocket(happyServer({
      ack: (msg) => ({ type: 'ack', id: msg.id, ok: true, result: { echo: msg.cmd } }),
    }));
    const link = createLink({ baseUrl: 'http://127.0.0.1:4870', fetchImpl, WebSocketImpl: FakeWS });
    assert.equal(sockets.length, 0, 'nothing happens before the first call');
    const ack = await link.command('setJourney', { spec: {} });
    assert.deepEqual(ack, { ok: true, result: { echo: 'setJourney' } });
    assert.equal(sockets.length, 1);
    const url = new URL(sockets[0].url);
    assert.equal(url.protocol, 'ws:');
    assert.equal(url.host, '127.0.0.1:4870');
    assert.equal(url.pathname, '/ws');
    assert.equal(url.searchParams.get('role'), 'agent');
    assert.equal(url.searchParams.get('token'), TOKEN);
    assert.equal(sockets[0].sent[0].type, 'command');
    assert.equal(sockets[0].sent[0].cmd, 'setJourney');
    assert.ok(!JSON.stringify(ack).includes(TOKEN));
    // One connection serves later calls.
    await link.command('skip');
    assert.equal(sockets.length, 1);
    assert.equal(fetchImpl.calls.filter((c) => c.url.endsWith('/api/host-token')).length, 1);
    link.close();
  });

  test('without the host page, commands are not sent and say to open it', async () => {
    const { FakeWS, sockets } = fakeWebSocket(happyServer({ host: false }));
    const link = createLink({ fetchImpl: fakeFetch(), WebSocketImpl: FakeWS });
    assert.deepEqual(await link.command('start'), { ok: false, error: MESSAGES.hostMissing });
    assert.equal(sockets[0].sent.length, 0);
    const st = await link.status({ waitMs: 10 });
    assert.deepEqual(st, { server: true, host: false, state: null });
  });

  test('the hub refusing for lack of a host is reworded too', async () => {
    const { FakeWS } = fakeWebSocket(happyServer({ ack: (msg) => ({ type: 'ack', id: msg.id, ok: false, error: 'Host not connected' }) }));
    const link = createLink({ fetchImpl: fakeFetch(), WebSocketImpl: FakeWS });
    assert.deepEqual(await link.command('skip'), { ok: false, error: MESSAGES.hostMissing });
  });

  test('status returns the cached state and waits briefly for the first one', async () => {
    let sock;
    const { FakeWS } = fakeWebSocket((ws) => {
      sock = ws;
      ws.deliver({ type: 'hello', role: 'agent' });
      ws.deliver({ type: 'hostStatus', connected: true });
      setTimeout(() => ws.deliver({ type: 'state', state: { running: true, status: 'Playing' } }), 20);
    });
    const link = createLink({ fetchImpl: fakeFetch(), WebSocketImpl: FakeWS });
    const st = await link.status({ waitMs: 2000 });
    assert.deepEqual(st, { server: true, host: true, state: { running: true, status: 'Playing' } });
    sock.deliver({ type: 'state', state: { running: false } });
    assert.deepEqual((await link.status()).state, { running: false });
  });

  test('an unanswered command times out with a plain message', async () => {
    const { FakeWS } = fakeWebSocket(happyServer({ ack: () => null }));
    const link = createLink({ fetchImpl: fakeFetch(), WebSocketImpl: FakeWS, ackTimeoutMs: 30 });
    assert.deepEqual(await link.command('start'), { ok: false, error: MESSAGES.timeout });
  });

  test('a dropped connection fails pending commands and the next call reconnects', async () => {
    const { FakeWS, sockets } = fakeWebSocket(happyServer({ ack: () => null }));
    const link = createLink({ fetchImpl: fakeFetch(), WebSocketImpl: FakeWS, ackTimeoutMs: 5000 });
    const pending = link.command('start');
    await new Promise((r) => setTimeout(r, 10));
    sockets[0].close(1001);
    assert.deepEqual(await pending, { ok: false, error: MESSAGES.lost });
    assert.equal(link.connected, false);
    const st = await link.status({ waitMs: 10 });
    assert.equal(st.server, true);
    assert.equal(sockets.length, 2, 'reconnected');
  });

  test('a refused socket (e.g. a stale token) retries once with a fresh token, then reports', async () => {
    const fetchImpl = fakeFetch();
    let attempts = 0;
    const { FakeWS, sockets } = fakeWebSocket((ws) => {
      attempts++;
      if (attempts === 1) { ws.emit('error'); ws.close(1006); return; }
      happyServer()(ws);
    });
    const link = createLink({ fetchImpl, WebSocketImpl: FakeWS });
    assert.deepEqual(await link.command('skip'), { ok: true });
    assert.equal(sockets.length, 2);
    assert.equal(fetchImpl.calls.filter((c) => c.url.endsWith('/api/host-token')).length, 2);

    const { FakeWS: Never } = fakeWebSocket((ws) => { ws.emit('error'); ws.close(1006); });
    const broken = createLink({ fetchImpl: fakeFetch(), WebSocketImpl: Never });
    assert.deepEqual(await broken.command('skip'), { ok: false, error: MESSAGES.refused });
  });

  test('get() sends the Bearer host token and refetches it once after a 401', async () => {
    const fetchImpl = fakeFetch({ routes: { '/api/library': { tracks: [{ id: 'a' }] } } });
    const { FakeWS } = fakeWebSocket(happyServer());
    const link = createLink({ fetchImpl, WebSocketImpl: FakeWS });
    assert.deepEqual(await link.get('/api/library'), { tracks: [{ id: 'a' }] });
    assert.equal(fetchImpl.calls.at(-1).auth, `Bearer ${TOKEN}`);
    fetchImpl.rotate('new-token');
    assert.deepEqual(await link.get('/api/library'), { tracks: [{ id: 'a' }] });
    assert.equal(fetchImpl.calls.at(-1).auth, 'Bearer new-token');
    await assert.rejects(link.get('/api/nothing'), /SONARA answered: Not found/);
  });
});

/** Manual timers: run(ms) fires everything due within the next `ms`. */
function manualTimers() {
  let now = 0;
  let seq = 0;
  const due = new Map();
  return {
    setTimeout(fn, ms) { const id = ++seq; due.set(id, { at: now + ms, fn }); return id; },
    clearTimeout(id) { due.delete(id); },
    run(ms) {
      now += ms;
      for (const [id, t] of [...due].sort((a, b) => a[1].at - b[1].at)) {
        if (t.at <= now && due.has(id)) { due.delete(id); t.fn(); }
      }
    },
  };
}

const flush = () => new Promise((r) => setImmediate(r));

describe('link: messages name the configured SONARA page', () => {
  test('pageUrlFor / messagesFor use the SONARA_URL port', () => {
    assert.equal(pageUrlFor('http://127.0.0.1:5000'), 'http://localhost:5000');
    assert.equal(pageUrlFor('http://[::1]:6123'), 'http://localhost:6123');
    assert.equal(pageUrlFor(), 'http://localhost:4870');
    assert.match(messagesFor('http://127.0.0.1:5000').serverDown, /open http:\/\/localhost:5000\./);
    assert.equal(messagesFor('http://127.0.0.1:5000').hostMissing, 'Open http://localhost:5000 in your browser; the DJ runs in that page.');
    assert.equal(MESSAGES.hostMissing, 'Open http://localhost:4870 in your browser; the DJ runs in that page.');
  });

  test('a link on another port says so in its errors', async () => {
    const { FakeWS } = fakeWebSocket(happyServer({ host: false }));
    const down = createLink({ baseUrl: 'http://127.0.0.1:5000', fetchImpl: fakeFetch({ down: true }), WebSocketImpl: FakeWS });
    assert.equal((await down.command('skip')).error, messagesFor('http://127.0.0.1:5000').serverDown);
    const noHost = createLink({ baseUrl: 'http://127.0.0.1:5000', fetchImpl: fakeFetch(), WebSocketImpl: FakeWS });
    assert.equal((await noHost.command('start')).error, 'Open http://localhost:5000 in your browser; the DJ runs in that page.');
    assert.equal(noHost.messages.hostMissing, 'Open http://localhost:5000 in your browser; the DJ runs in that page.');
    noHost.close();
  });
});

describe('link: ids and idle connections', () => {
  test('command ids are random, so two Claude apps never pick the same one', async () => {
    const ids = [];
    const { FakeWS } = fakeWebSocket(happyServer({ ack: (msg) => { ids.push(msg.id); return { type: 'ack', id: msg.id, ok: true }; } }));
    const a = createLink({ fetchImpl: fakeFetch(), WebSocketImpl: FakeWS });
    const b = createLink({ fetchImpl: fakeFetch(), WebSocketImpl: FakeWS });
    await Promise.all([a.command('skip'), b.command('skip'), a.command('pause')]);
    assert.equal(new Set(ids).size, 3);
    for (const id of ids) assert.match(id, /^mcp-[0-9a-f-]{36}$/);
    a.close();
    b.close();
  });

  test('the socket closes after idleCloseMs without a call; the next call reconnects', async () => {
    const timers = manualTimers();
    const { FakeWS, sockets } = fakeWebSocket(happyServer());
    const link = createLink({ fetchImpl: fakeFetch(), WebSocketImpl: FakeWS, timers, idleCloseMs: 120_000 });
    assert.deepEqual(await link.command('skip'), { ok: true });
    timers.run(119_000);
    assert.equal(link.connected, true, 'still open just before the idle limit');
    assert.deepEqual(await link.command('pause'), { ok: true }); // activity restarts the clock
    timers.run(119_000);
    assert.equal(link.connected, true);
    timers.run(2_000);
    await flush();
    assert.equal(link.connected, false, 'idle: the hub slot is freed');
    assert.equal(sockets[0].closed, true);
    assert.deepEqual(await link.command('resume'), { ok: true });
    assert.equal(sockets.length, 2, 'reconnected on demand');
    link.close();
  });

  test('closeWhenIdle lets a call in flight finish, then closes', async () => {
    let release;
    const { FakeWS, sockets } = fakeWebSocket(happyServer({
      ack: (msg) => { release = () => sockets[0].deliver({ type: 'ack', id: msg.id, ok: true }); return null; },
    }));
    const link = createLink({ fetchImpl: fakeFetch(), WebSocketImpl: FakeWS });
    const pending = link.command('skip');
    while (!release) await flush();
    link.closeWhenIdle();
    assert.equal(link.connected, true, 'not while a call is in flight');
    release();
    assert.deepEqual(await pending, { ok: true });
    assert.equal(link.connected, false);
  });
});