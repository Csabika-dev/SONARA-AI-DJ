import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHostSocket, REPLACED_CLOSE_CODE } from '../web/hostSocket.js';
import { manualTime } from './web-fakes.js';

/** WebSocket double: records every instance; tests drive open/close/message by hand. */
function fakeWebSocketClass() {
  const instances = [];
  class FakeWS {
    static OPEN = 1;
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.listeners = new Map();
      instances.push(this);
    }
    addEventListener(ev, fn) { if (!this.listeners.has(ev)) this.listeners.set(ev, []); this.listeners.get(ev).push(fn); }
    fire(ev, data) { for (const fn of this.listeners.get(ev) || []) fn(data); }
    open() { this.readyState = 1; this.fire('open'); }
    close(code = 1006) { this.readyState = 3; this.fire('close', { code }); }
    send(m) { this.sent.push(m); }
  }
  return { FakeWS, instances };
}

const flush = () => new Promise((r) => setImmediate(r));

function setup() {
  const { FakeWS, instances } = fakeWebSocketClass();
  const time = manualTime(0);
  const statuses = [];
  const messages = [];
  const socket = createHostSocket({
    getToken: async () => 'tok en',
    onMessage: (m) => messages.push(m),
    onStatus: (s) => statuses.push(s),
    WebSocketImpl: FakeWS,
    location: { protocol: 'http:', host: 'localhost:4870' },
    timers: time.timers,
    random: () => 0.5,
  });
  return { socket, instances, time, statuses, messages };
}

describe('host socket', () => {
  test('connects as host with the token and forwards messages', async () => {
    const { socket, instances, statuses, messages } = setup();
    await socket.connect();
    assert.equal(instances.length, 1);
    assert.equal(instances[0].url, 'ws://localhost:4870/ws?role=host&token=tok%20en');
    instances[0].open();
    instances[0].fire('message', { data: '{"type":"hello"}' });
    instances[0].fire('message', { data: 'not json' });
    socket.send({ type: 'state' });
    assert.deepEqual(statuses, ['connected']);
    assert.deepEqual(messages, [{ type: 'hello' }]);
    assert.deepEqual(instances[0].sent, ['{"type":"state"}']);
  });

  test('reconnects with backoff after an ordinary close', async () => {
    const { socket, instances, time, statuses } = setup();
    await socket.connect();
    instances[0].open();
    instances[0].close(1006);
    assert.deepEqual(statuses, ['connected', 'reconnecting']);
    assert.equal(time.pendingCount(), 1);
    time.advance(500);
    await flush();
    assert.equal(instances.length, 2, 'a new attempt after ~0.5 s');
  });

  test('close code 4000 (another tab took over) stops reconnecting until takeOver()', async () => {
    const { socket, instances, time, statuses } = setup();
    await socket.connect();
    instances[0].open();
    instances[0].close(REPLACED_CLOSE_CODE);
    assert.equal(REPLACED_CLOSE_CODE, 4000);
    assert.deepEqual(statuses, ['connected', 'replaced']);
    assert.equal(socket.replaced, true);
    assert.equal(time.pendingCount(), 0, 'no reconnect scheduled');
    time.advance(60_000);
    await flush();
    assert.equal(instances.length, 1, 'stays off the hub: no ping-pong with the other tab');
    await socket.connect(); // stray calls do not reconnect either
    assert.equal(instances.length, 1);
    socket.send({ type: 'ack' });
    assert.deepEqual(instances[0].sent, []);

    await socket.takeOver();
    assert.equal(instances.length, 2, 'the user chose this tab');
    assert.equal(socket.replaced, false);
    instances[1].open();
    assert.equal(statuses.at(-1), 'connected');
  });

  test('a failing token fetch retries later; a second connect() while connected is ignored', async () => {
    const { FakeWS, instances } = fakeWebSocketClass();
    const time = manualTime(0);
    let fail = true;
    const socket = createHostSocket({
      getToken: async () => { if (fail) throw new Error('server down'); return 't'; },
      onMessage: () => {}, onStatus: () => {},
      WebSocketImpl: FakeWS, location: { protocol: 'https:', host: 'h' }, timers: time.timers, random: () => 0.5,
    });
    await socket.connect();
    assert.equal(instances.length, 0);
    fail = false;
    time.advance(500);
    await flush();
    assert.equal(instances.length, 1);
    assert.match(instances[0].url, /^wss:\/\/h\/ws\?role=host/);
    await socket.connect();
    assert.equal(instances.length, 1);
  });
});
