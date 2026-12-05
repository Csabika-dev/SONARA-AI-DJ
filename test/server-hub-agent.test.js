// Hub: the loopback-only `agent` role used by the MCP server (docs/FREE-AI.md §3.2).

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, test } from 'node:test';
import { CLOSE_CODES, MAX_AGENTS, MAX_RESULT_BYTES, createHub } from '../server/hub.js';

class FakeConn extends EventEmitter {
  sent = [];
  closed = null;
  send(text) { this.sent.push(JSON.parse(text)); }
  close(code, reason) {
    if (this.closed) return;
    this.closed = { code, reason };
    this.emit('close');
  }
  receive(msg) { this.emit('message', JSON.stringify(msg)); }
  ofType(type) { return this.sent.filter((m) => m.type === type); }
  last(type) { return this.ofType(type).at(-1); }
}

function setup() {
  const hub = createHub();
  const host = new FakeConn();
  hub.attach(host, 'host');
  return { hub, host };
}

describe('hub: agent role', () => {
  test('an agent gets hello (role agent), hostStatus and the cached state', () => {
    const { hub, host } = setup();
    host.receive({ type: 'state', state: { running: true } });
    const agent = new FakeConn();
    hub.attach(agent, 'agent');
    assert.deepEqual(agent.sent, [
      { type: 'hello', role: 'agent' },
      { type: 'hostStatus', connected: true },
      { type: 'state', state: { running: true } },
    ]);
    assert.equal(hub.agentCount, 1);
    assert.equal(hub.remoteCount, 0, 'agents are not counted as phones');
  });

  test('receives every state broadcast and hostStatus changes', () => {
    const { hub, host } = setup();
    const agent = new FakeConn();
    hub.attach(agent, 'agent');
    host.receive({ type: 'state', state: { n: 1 } });
    assert.deepEqual(agent.last('state'), { type: 'state', state: { n: 1 } });
    host.close(1000, 'bye');
    assert.deepEqual(agent.last('hostStatus'), { type: 'hostStatus', connected: false });
  });

  test('commands go to the host and the ack (with result) comes back to the agent only', () => {
    const { hub, host } = setup();
    const agent = new FakeConn();
    const phone = new FakeConn();
    hub.attach(agent, 'agent');
    hub.attach(phone, 'remote');
    agent.receive({ type: 'command', id: 'a1', cmd: 'setJourney', args: { spec: { label: 'x' } } });
    const cmd = host.last('command');
    assert.deepEqual(cmd, { type: 'command', id: cmd.id, cmd: 'setJourney', args: { spec: { label: 'x' } }, from: 'agent' });
    assert.match(cmd.id, /^[0-9a-z]+:a1$/);
    host.receive({ type: 'ack', id: cmd.id, ok: true, result: { label: 'x', segments: 2, started: true } });
    assert.deepEqual(agent.last('ack'), { type: 'ack', id: 'a1', ok: true, result: { label: 'x', segments: 2, started: true } });
    assert.equal(phone.ofType('ack').length, 0);
  });

  test('result passthrough: only plain objects up to the size limit', () => {
    const { hub, host } = setup();
    const agent = new FakeConn();
    hub.attach(agent, 'agent');
    const cases = [
      [{ fine: true }, { fine: true }],
      [[1, 2], undefined],
      ['text', undefined],
      [{ big: 'x'.repeat(MAX_RESULT_BYTES) }, undefined],
    ];
    cases.forEach(([result, expected], i) => {
      agent.receive({ type: 'command', id: `r${i}`, cmd: 'queueTracks', args: {} });
      host.receive({ type: 'ack', id: host.last('command').id, ok: true, result });
      const ack = agent.last('ack');
      assert.equal(ack.id, `r${i}`);
      assert.deepEqual(ack.result, expected);
    });
  });

  test('phones get a result too (they ignore it); a failed ack keeps its error', () => {
    const { hub, host } = setup();
    const phone = new FakeConn();
    hub.attach(phone, 'remote');
    phone.receive({ type: 'command', id: 'p1', cmd: 'skip' });
    host.receive({ type: 'ack', id: host.last('command').id, ok: false, error: 'Nothing is playing' });
    assert.deepEqual(phone.last('ack'), { type: 'ack', id: 'p1', ok: false, error: 'Nothing is playing' });
  });

  test('commands without a host are refused, like a phone', () => {
    const hub = createHub();
    const agent = new FakeConn();
    hub.attach(agent, 'agent');
    assert.deepEqual(agent.sent[1], { type: 'hostStatus', connected: false });
    agent.receive({ type: 'command', id: 'n1', cmd: 'start' });
    assert.deepEqual(agent.last('ack'), { type: 'ack', id: 'n1', ok: false, error: 'Host not connected' });
  });

  test('pending agent commands fail when the host disconnects', () => {
    const { hub, host } = setup();
    const agent = new FakeConn();
    hub.attach(agent, 'agent');
    agent.receive({ type: 'command', id: 'h1', cmd: 'start' });
    host.close(1001, 'gone');
    assert.deepEqual(agent.last('ack'), { type: 'ack', id: 'h1', ok: false, error: 'Host disconnected' });
  });

  test('"Forget paired phones" leaves agents connected; closeAll closes them', () => {
    const { hub } = setup();
    const agent = new FakeConn();
    const phone = new FakeConn();
    hub.attach(agent, 'agent');
    hub.attach(phone, 'remote');
    hub.disconnectRemotes();
    assert.equal(phone.closed.code, CLOSE_CODES.PAIRING_REVOKED);
    assert.equal(agent.closed, null);
    assert.equal(hub.agentCount, 1);
    hub.closeAll();
    assert.equal(agent.closed.code, 1001);
    assert.equal(hub.agentCount, 0);
  });

  test('the host hears agentStatus whenever the agent count changes', () => {
    const { hub, host } = setup();
    const a = new FakeConn();
    const b = new FakeConn();
    hub.attach(a, 'agent');
    hub.attach(b, 'agent');
    a.close(1000, 'done');
    assert.deepEqual(host.ofType('agentStatus').map((m) => m.count), [1, 2, 1]);
    // A host that connects later learns the current count right away.
    const host2 = new FakeConn();
    hub.attach(host2, 'host');
    assert.deepEqual(host2.ofType('agentStatus'), [{ type: 'agentStatus', count: 1 }]);
  });

  test(`at most ${MAX_AGENTS} agents; more are closed with a try-again code`, () => {
    const { hub } = setup();
    const agents = Array.from({ length: MAX_AGENTS + 1 }, () => new FakeConn());
    for (const a of agents) hub.attach(a, 'agent');
    assert.equal(hub.agentCount, MAX_AGENTS);
    assert.equal(agents.at(-1).closed.code, CLOSE_CODES.TRY_AGAIN_LATER);
    assert.equal(agents.at(-1).sent.length, 0);
    // A closed agent's pending commands are forgotten (no ack to a dead connection).
    agents[0].close(1000, 'bye');
    assert.equal(hub.agentCount, MAX_AGENTS - 1);
  });

  test('command ids are per connection: two agents (or a phone) using the same id get their own acks', () => {
    const { hub, host } = setup();
    const a = new FakeConn();
    const b = new FakeConn();
    const phone = new FakeConn();
    hub.attach(a, 'agent');
    hub.attach(b, 'agent');
    hub.attach(phone, 'remote');
    a.receive({ type: 'command', id: 'same', cmd: 'skip' });
    b.receive({ type: 'command', id: 'same', cmd: 'pause' });
    phone.receive({ type: 'command', id: 'same', cmd: 'resume' });
    const [ca, cb, cp] = host.ofType('command');
    assert.equal(new Set([ca.id, cb.id, cp.id]).size, 3, 'the host sees three distinct ids');
    host.receive({ type: 'ack', id: cb.id, ok: true, result: { who: 'b' } });
    host.receive({ type: 'ack', id: ca.id, ok: false, error: 'Nothing is playing' });
    host.receive({ type: 'ack', id: cp.id, ok: true });
    assert.deepEqual(a.ofType('ack'), [{ type: 'ack', id: 'same', ok: false, error: 'Nothing is playing' }]);
    assert.deepEqual(b.ofType('ack'), [{ type: 'ack', id: 'same', ok: true, result: { who: 'b' } }]);
    assert.deepEqual(phone.ofType('ack'), [{ type: 'ack', id: 'same', ok: true }]);
    // A client can't answer for another: an ack with the bare client id matches nothing.
    a.receive({ type: 'command', id: 'x1', cmd: 'skip' });
    host.receive({ type: 'ack', id: 'x1', ok: true });
    assert.equal(a.ofType('ack').length, 1);
  });
});