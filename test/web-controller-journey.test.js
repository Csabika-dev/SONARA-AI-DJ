// Controller: setJourney, queueTracks, ack results and DJState.journey/queue (docs/FREE-AI.md §3.3).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUDIO_LOCKED_MESSAGE, COMMANDS, JOURNEY_SHAPE_MESSAGE, JOURNEY_UNUSABLE_MESSAGE, QUEUE_UNSUPPORTED_MESSAGE, createController,
} from '../web/controller.js';
import { FakeSession, fakeEngine, fakeProfiles, memoryStorage, fakeSocket, manualTime } from './web-fakes.js';

class QueueSession extends FakeSession {
  constructor(opts) {
    super(opts);
    this.state.queue = [];
  }
  async enqueue(refs, opts) {
    this.record('enqueue', { refs, opts });
    if (opts.replace) this.state.queue = [];
    const known = refs.filter((r) => !r.id.startsWith('missing'));
    this.state.queue.push(...known.map((r) => ({ id: r.id, title: r.title || r.id, artist: r.artist || 'A', artwork: 'x' })));
    this.change({});
    return { queued: known.length, skipped: refs.filter((r) => r.id.startsWith('missing')).map((r) => ({ id: r.id, reason: 'not found' })) };
  }
}

function setup({ SessionClass = QueueSession, startGuard = null, ackWithinMs = 2500 } = {}) {
  const session = new SessionClass({ provider: 'local' });
  const socket = fakeSocket();
  const time = manualTime(10_000);
  const storage = memoryStorage();
  const controller = createController({
    session, engine: fakeEngine(), storage, socket, profiles: fakeProfiles(), clock: time.clock, timers: time.timers, startGuard, ackWithinMs,
  });
  return { controller, session, socket, storage, time };
}

const SPEC = {
  label: 'Sunset to midnight',
  segments: [
    { share: 0.4, genres: ['Deep House'], energyStart: 0.35, energyEnd: 0.55, bpmMin: 118, bpmMax: 123 },
    { share: 0.6, genres: ['melodic techno'], energyStart: 0.55, energyEnd: 0.85, bpmMin: 122, bpmMax: 126 },
  ],
  familiarity: 0.5,
  searchQueries: ['Bicep Glue', 'afro house vocal'],
};
const calls = (session, name) => session.calls.filter((c) => c[0] === name);

describe('setJourney', () => {
  test('is a known command', () => {
    assert.ok(COMMANDS.includes('setJourney'));
    assert.ok(COMMANDS.includes('queueTracks'));
  });

  test('stopped: starts a set with the normalised spec and reports started: true', async () => {
    const { controller, session } = setup();
    const res = await controller.dispatch('setJourney', { spec: SPEC, text: 'sunset vibes' });
    assert.deepEqual(res, { ok: true, result: { label: 'Sunset to midnight', segments: 2, started: true } });
    const [[, opts]] = calls(session, 'start');
    assert.equal(opts.moodId, 'custom');
    assert.equal(opts.text, 'sunset vibes');
    assert.equal(opts.intensity, 0.5);
    assert.deepEqual(opts.spec.segments[0].genres, ['deep house'], 'normalised (lower-case)');
    assert.equal(controller.prefs.moodId, 'custom');
    assert.equal(controller.prefs.text, 'sunset vibes');
  });

  test('running: hands the spec to setMood; text defaults to the label', async () => {
    const { controller, session } = setup();
    await controller.dispatch('start', { mood: 'techno' });
    const res = await controller.dispatch('setJourney', { spec: SPEC });
    assert.deepEqual(res.result, { label: 'Sunset to midnight', segments: 2, started: false });
    const [[, opts]] = calls(session, 'setMood');
    assert.equal(opts.moodId, 'custom');
    assert.equal(opts.text, 'Sunset to midnight');
    assert.equal(opts.spec.label, 'Sunset to midnight');
    assert.equal(calls(session, 'start').length, 1, 'no restart');
  });

  test('refuses a plan with the wrong shape or no usable segment', async () => {
    const { controller, session } = setup();
    assert.deepEqual(await controller.dispatch('setJourney', {}), { ok: false, error: JOURNEY_SHAPE_MESSAGE });
    assert.deepEqual(await controller.dispatch('setJourney', { spec: { ...SPEC, familiarity: 'high' } }), { ok: false, error: JOURNEY_SHAPE_MESSAGE });
    const noGenres = { ...SPEC, segments: [{ share: 1, genres: [], energyStart: 0.5, energyEnd: 0.5, bpmMin: 120, bpmMax: 124 }] };
    assert.deepEqual(await controller.dispatch('setJourney', { spec: noGenres }), { ok: false, error: JOURNEY_UNUSABLE_MESSAGE });
    assert.equal(calls(session, 'start').length, 0);
  });

  test('the start guard applies when stopped', async () => {
    const { controller, session } = setup({ startGuard: () => 'Connect the decks first' });
    assert.deepEqual(await controller.dispatch('setJourney', { spec: SPEC }), { ok: false, error: 'Connect the decks first' });
    assert.equal(calls(session, 'start').length, 0);
  });

  test('the ack carries the result over the socket', async () => {
    const { controller, socket } = setup();
    await controller.handleMessage({ type: 'command', id: 'j1', cmd: 'setJourney', args: { spec: SPEC } });
    const ack = socket.sent.find((m) => m.type === 'ack');
    assert.deepEqual(ack, { type: 'ack', id: 'j1', ok: true, result: { label: 'Sunset to midnight', segments: 2, started: true } });
  });
});

describe('queueTracks', () => {
  test('needs a running set', async () => {
    const { controller } = setup();
    const res = await controller.dispatch('queueTracks', { tracks: [{ id: 't1' }] });
    assert.equal(res.ok, false);
    assert.match(res.error, /start a session/);
  });

  test('validates the track list', async () => {
    const { controller } = setup();
    await controller.dispatch('start', { mood: 'techno' });
    const bad = [
      [{ tracks: 'x' }, /tracks must be a list/],
      [{ tracks: [] }, /1 to 20/],
      [{ tracks: Array.from({ length: 21 }, (_, i) => ({ id: `t${i}` })) }, /at most 20/],
      [{ tracks: [{ id: '' }] }, /tracks\[0\]\.id/],
      [{ tracks: [{ id: 'x'.repeat(129) }] }, /tracks\[0\]\.id/],
      [{ tracks: [{ id: 't1', title: 5 }] }, /tracks\[0\]\.title/],
      [{ tracks: [{ id: 't1' }], replace: 'yes' }, /replace must be true or false/],
    ];
    for (const [args, re] of bad) {
      const res = await controller.dispatch('queueTracks', args);
      assert.equal(res.ok, false, JSON.stringify(args).slice(0, 60));
      assert.match(res.error, re);
    }
  });

  test('enqueues refs and reports queued, skipped and the queue length; DJState.queue has titles only', async () => {
    const { controller, session } = setup();
    await controller.dispatch('start', { mood: 'techno' });
    const res = await controller.dispatch('queueTracks', {
      tracks: [{ id: ' t1 ', title: 'One', artist: 'Someone' }, { id: 'missing-1' }],
    });
    assert.deepEqual(res, { ok: true, result: { queued: 1, skipped: [{ id: 'missing-1', reason: 'not found' }], queueLength: 1 } });
    assert.deepEqual(calls(session, 'enqueue')[0][1], { refs: [{ id: 't1', title: 'One', artist: 'Someone' }, { id: 'missing-1' }], opts: { replace: false } });
    assert.deepEqual(controller.getState().queue, [{ title: 'One', artist: 'Someone' }]);
    const cleared = await controller.dispatch('queueTracks', { tracks: [], replace: true });
    assert.deepEqual(cleared.result, { queued: 0, skipped: [], queueLength: 0 });
  });

  test('a session without enqueue says queueing is not supported', async () => {
    const { controller } = setup({ SessionClass: FakeSession });
    await controller.dispatch('start', { mood: 'techno' });
    assert.deepEqual(await controller.dispatch('queueTracks', { tracks: [{ id: 't1' }] }), { ok: false, error: QUEUE_UNSUPPORTED_MESSAGE });
  });
});

describe('DJState.journey', () => {
  test('null when stopped; the session journey (shape only) while running', async () => {
    const { controller, session } = setup();
    assert.equal(controller.getState().journey, null);
    assert.deepEqual(controller.getState().queue, []);
    await controller.dispatch('start', { mood: 'techno' });
    session.change({
      journey: {
        label: 'Peak', durationMin: 60, elapsedMin: 12.3456, targetEnergy: 0.7123, secret: 'x',
        segments: [{ from: 0, to: 1, genres: ['techno', 3], energy: [0.5, 0.9], bpm: [128, 134], extra: true }],
      },
    });
    assert.deepEqual(controller.getState().journey, {
      label: 'Peak', durationMin: 60, elapsedMin: 12.35, targetEnergy: 0.71,
      segments: [{ from: 0, to: 1, genres: ['techno'], energy: [0.5, 0.9], bpm: [128, 134] }],
    });
  });
});

describe('audio still locked by the browser (no click on the page yet)', () => {
  /** An engine whose AudioContext.resume() stays pending until a user gesture, like Chrome without one. */
  function lockedSetup() {
    const session = new QueueSession({ provider: 'local' });
    const socket = fakeSocket();
    const time = manualTime(10_000);
    const engine = { ...fakeEngine(), context: { state: 'suspended' }, resume: () => new Promise(() => {}) };
    const controller = createController({
      session, engine, storage: memoryStorage(), socket, profiles: fakeProfiles(), clock: time.clock, timers: time.timers,
    });
    return { controller, session, engine, time };
  }
  const settle = () => new Promise((r) => setImmediate(r));

  test('setJourney still starts the set after a short wait and reports the click notice', async () => {
    const { controller, session, engine, time } = lockedSetup();
    const out = controller.dispatch('setJourney', { spec: SPEC, text: 'sunset' });
    await settle();
    assert.equal(calls(session, 'start').length, 0, 'waits briefly for the audio unlock');
    time.advance(1000);
    await settle();
    assert.equal(calls(session, 'start').length, 1, 'starts without waiting for a click');
    const res = await out;
    assert.equal(res.ok, true);
    assert.equal(res.result.started, true);
    assert.equal(res.result.notice, AUDIO_LOCKED_MESSAGE);
    assert.equal(controller.getState().status, AUDIO_LOCKED_MESSAGE, 'get_status shows it too');
    engine.context.state = 'running'; // the user clicked the page
    assert.notEqual(controller.getState().status, AUDIO_LOCKED_MESSAGE);
  });

  test('pausing (which suspends the context on purpose) does not show the click-to-enable notice', async () => {
    const { controller, session, engine, time } = lockedSetup();
    const start = controller.dispatch('start', { mood: 'focus' });
    await settle();
    time.advance(1000);
    await start;
    engine.context.state = 'running'; // the user clicked: audio plays
    assert.notEqual(controller.getState().status, AUDIO_LOCKED_MESSAGE);
    engine.context.state = 'suspended'; // Pause: the local performer suspends the AudioContext
    session.change({ paused: true });
    assert.equal(controller.getState().paused, true);
    assert.notEqual(controller.getState().status, AUDIO_LOCKED_MESSAGE, 'paused, not blocked');
    session.change({ paused: false }); // resumed, context briefly still suspended: it already ran once, so not locked
    assert.notEqual(controller.getState().status, AUDIO_LOCKED_MESSAGE);
  });

  test('a paused set whose audio never ran is not reported as locked either', async () => {
    const { controller, session, time } = lockedSetup();
    const start = controller.dispatch('start', { mood: 'focus' });
    await settle();
    time.advance(1000);
    await start;
    assert.equal(controller.getState().status, AUDIO_LOCKED_MESSAGE);
    session.change({ paused: true });
    assert.notEqual(controller.getState().status, AUDIO_LOCKED_MESSAGE);
  });

  test('start carries the notice; an unlocked engine adds nothing', async () => {
    const { controller, time } = lockedSetup();
    const start = controller.dispatch('start', { mood: 'focus' });
    await settle();
    time.advance(1000);
    assert.deepEqual(await start, { ok: true, result: { notice: AUDIO_LOCKED_MESSAGE } });
    const { controller: plain } = setup();
    assert.deepEqual(await plain.dispatch('start', { mood: 'focus' }), { ok: true });
  });
});