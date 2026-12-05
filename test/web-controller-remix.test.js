// Controller: Remix Studio phase 5 commands (remix.create, remix.enqueue, remix.setAuto) and DJState.remix.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS, HOST_ONLY_MESSAGE, REMIX_UNAVAILABLE_MESSAGE, createController, normRemix } from '../web/controller.js';
import { FakeSession, fakeEngine, fakeProfiles, memoryStorage, fakeSocket, manualTime } from './web-fakes.js';

class QueueSession extends FakeSession {
  async enqueue(refs, opts) {
    this.record('enqueue', { refs, opts });
    return { queued: refs.length, skipped: [] };
  }
}

function setup({ remix = null, sessionRemix } = {}) {
  const session = new QueueSession({ provider: 'local' });
  if (sessionRemix !== undefined) session.state.remix = sessionRemix;
  const time = manualTime(10_000);
  const controller = createController({
    session, engine: fakeEngine(), storage: memoryStorage(), socket: fakeSocket(), profiles: fakeProfiles(),
    clock: time.clock, timers: time.timers, remix,
  });
  return { controller, session };
}

function fakeRemix() {
  const calls = { create: [], invalidate: 0, setAuto: [] };
  let auto = 'suggest';
  return {
    calls,
    create: async (body) => { calls.create.push(body); return { job: { id: 'job-1', state: 'queued', title: 'T', assetId: 'rx-1', spec: {} } }; },
    invalidate: async () => { calls.invalidate++; },
    director: {
      setAuto: async (level) => { calls.setAuto.push(level); auto = level; return level; },
      getState: () => ({ auto, pending: [{ trackId: 't1', action: 'vocal-remix', status: 'running', percent: 42 }], ready: ['rx-1'] }),
    },
  };
}

describe('remix commands', () => {
  test('are protocol commands', () => {
    for (const c of ['remix.create', 'remix.enqueue', 'remix.setAuto']) assert.ok(COMMANDS.includes(c), c);
  });

  test('remix.create forwards known fields only and validates the track ids', async () => {
    const remix = fakeRemix();
    const { controller } = setup({ remix });
    const r = await controller.dispatch('remix.create', { kind: 'mashup', vocalTrackId: 'a', instTrackId: 'b', vocalLevel: -3, evil: 1 });
    assert.equal(r.ok, true);
    assert.deepEqual(remix.calls.create, [{ kind: 'mashup', vocalTrackId: 'a', instTrackId: 'b', vocalLevel: -3 }]);
    assert.deepEqual(r.result, { job: { id: 'job-1', state: 'queued', title: 'T', assetId: 'rx-1' } });
    assert.match((await controller.dispatch('remix.create', { kind: 'mashup', vocalTrackId: 'a' })).error, /instTrackId/);
    assert.match((await controller.dispatch('remix.create', { kind: 'vocal-remix' })).error, /trackId/);
    const unavailable = setup();
    assert.equal((await unavailable.controller.dispatch('remix.create', { trackId: 'x' })).error, REMIX_UNAVAILABLE_MESSAGE);
  });

  test('remix.create reports a server refusal as a plain error', async () => {
    const remix = fakeRemix();
    remix.create = async () => { throw new Error('The keys clash'); };
    const { controller } = setup({ remix });
    const r = await controller.dispatch('remix.create', { kind: 'mashup', vocalTrackId: 'a', instTrackId: 'b' });
    assert.deepEqual(r, { ok: false, error: 'The keys clash' });
  });

  test('remix.enqueue re-reads the library and queues the asset id', async () => {
    const remix = fakeRemix();
    const { controller, session } = setup({ remix });
    assert.equal((await controller.dispatch('remix.enqueue', { id: 'rx-1' })).ok, false, 'nothing is playing');
    await controller.dispatch('start', { mood: 'techno' });
    const r = await controller.dispatch('remix.enqueue', { id: 'rx-1' });
    assert.deepEqual(r, { ok: true, result: { queued: 1, skipped: [] } });
    assert.equal(remix.calls.invalidate, 1);
    assert.deepEqual(session.calls.filter((c) => c[0] === 'enqueue').at(-1)[1], { refs: [{ id: 'rx-1' }], opts: undefined });
    assert.equal((await controller.dispatch('remix.enqueue', {})).ok, false);
  });

  test('remix.setAuto validates and sets the level', async () => {
    const remix = fakeRemix();
    const { controller } = setup({ remix });
    assert.deepEqual(await controller.dispatch('remix.setAuto', { auto: 'auto' }), { ok: true, result: { auto: 'auto' } });
    assert.deepEqual(remix.calls.setAuto, ['auto']);
    assert.equal((await controller.dispatch('remix.setAuto', { auto: 'yes' })).ok, false);
    assert.equal(controller.getState().remix.auto, 'auto');
  });

  test('guest phones cannot start renders or change the auto level; the host page and MCP agents can', async () => {
    const remix = fakeRemix();
    const socket = fakeSocket();
    const session = new QueueSession({ provider: 'local' });
    const time = manualTime(10_000);
    const controller = createController({ session, engine: fakeEngine(), storage: memoryStorage(), socket, profiles: fakeProfiles(), clock: time.clock, timers: time.timers, remix });
    const ack = (id) => socket.sent.find((m) => m.type === 'ack' && m.id === id);
    await controller.handleMessage({ type: 'command', id: 'p1', cmd: 'remix.create', args: { trackId: 'a' }, from: 'remote' });
    await controller.handleMessage({ type: 'command', id: 'p2', cmd: 'remix.setAuto', args: { auto: 'auto' }, from: 'remote' });
    await controller.handleMessage({ type: 'command', id: 'p3', cmd: 'remix.setAuto', args: { auto: 'auto' } });
    for (const id of ['p1', 'p2', 'p3']) assert.deepEqual(ack(id), { type: 'ack', id, ok: false, error: HOST_ONLY_MESSAGE }, id);
    assert.deepEqual(remix.calls.create, []);
    assert.deepEqual(remix.calls.setAuto, []);
    await controller.handleMessage({ type: 'command', id: 'g1', cmd: 'remix.setAuto', args: { auto: 'off' }, from: 'agent' });
    assert.equal(ack('g1').ok, true);
    assert.deepEqual(remix.calls.setAuto, ['off']);
    assert.equal((await controller.dispatch('remix.create', { trackId: 'a' })).ok, true, 'the host page itself');
  });

  test('DJState.remix comes from the session, else the director, else off', () => {
    const fromSession = setup({ remix: fakeRemix(), sessionRemix: { auto: 'auto', pending: [], ready: ['rx-9'] } });
    assert.deepEqual(fromSession.controller.getState().remix, { auto: 'auto', pending: [], ready: ['rx-9'], prepared: [], suggestions: [] });
    const fromDirector = setup({ remix: fakeRemix() });
    assert.deepEqual(fromDirector.controller.getState().remix, {
      auto: 'suggest', pending: [{ trackId: 't1', action: 'vocal-remix', status: 'running', percent: 42 }], ready: ['rx-1'], prepared: [], suggestions: [],
    });
    assert.deepEqual(setup().controller.getState().remix, { auto: 'off', pending: [], ready: [], prepared: [], suggestions: [] });
  });

  test('normRemix drops junk', () => {
    const r = normRemix({ auto: 'max', pending: [null, { trackId: 5, percent: 500 }], ready: [1, 'rx-1'], prepared: ['rx-1', 7], suggestions: [{ trackId: 'a', reasons: ['x', 2] }] });
    assert.deepEqual(r, {
      auto: 'off', pending: [{ trackId: null, action: 'remix', status: 'queued', percent: 100 }], ready: ['rx-1'], prepared: ['rx-1'],
      suggestions: [{ trackId: 'a', title: null, action: 'remix', reasons: ['x'] }],
    });
  });
});
