import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalPerformer } from '../src/providers/localPerformer.js';
import { createFakeClock, createFakeEngine, createFakeApi, flush } from './providers-fakes.js';

const structure = (beatOffset) => ({ beatOffset, introEnd: 16, outroStart: 200, drops: [64], breakdowns: [], phraseBeats: 32 });
const trackA = { id: 'a', title: 'Outgoing', bpm: 128, estimated: false, structure: structure(0.2) };
const trackB = { id: 'b', title: 'Incoming', bpm: 125.5, estimated: false, structure: structure(0.35) };

function blendPlan() {
  return {
    style: 'blend',
    label: 'Smooth blend',
    outStart: 200,
    inCue: 16,
    duration: 30,
    inRate: 1.02,
    settle: { rate: 1, after: 32, over: 8 },
    events: [
      { t: 0, deck: 'in', param: 'gain', value: 0, ramp: 'set' },
      { t: 0, deck: 'in', param: 'eqLow', value: -40, ramp: 'set' },
      { t: 0, deck: 'in', param: 'play' },
      { t: 0.5, deck: 'master', param: 'bassPunch', value: 2, ramp: 'set' },
      { t: 10, deck: 'in', param: 'gain', value: 1, ramp: 'linear' },
      { t: 15, deck: 'out', param: 'eqLow', value: -40, ramp: 'set' },
      { t: 15, deck: 'in', param: 'eqLow', value: 0, ramp: 'set' },
      { t: 28, deck: 'out', param: 'gain', value: 0, ramp: 'linear' },
      { t: 30, deck: 'out', param: 'stop' },
    ],
  };
}

async function setup({ a = trackA, b = trackB } = {}) {
  const clock = createFakeClock(1000);
  const engine = createFakeEngine(clock);
  const performer = createLocalPerformer({ engine, api: createFakeApi(), timers: clock });
  await performer.load('A', a, { cue: 0, rate: 1 });
  performer.play('A');
  await flush();
  engine.decks.A.element.currentTime = 200;
  await performer.load('B', b, { cue: 16, rate: 1.02 });
  return { clock, engine, performer };
}

const playsOf = (engine, deck) => engine.log.filter((e) => e[0] === deck && e[1] === 'play');

test('localPerformer: load uses the tokenised track URL and leaves the idle deck cued and paused', async () => {
  const { engine, performer } = await setup();
  const loadB = engine.log.find((e) => e[0] === 'B' && e[1] === 'load');
  assert.equal(loadB[2], '/api/track/b?token=tok');
  assert.deepEqual(loadB[3], { cue: 16, rate: 1.02 });
  assert.equal(performer.isPlaying('B'), false);
  assert.equal(performer.isPlaying('A'), true);
  assert.equal(engine.decks.B.rate, 1.02);
  assert.deepEqual({ ...performer.capabilities }, { tempo: true, eq: true, fx: true, reverb: true, aligned: true, loops: false, restyle: false }, 'loops and restyle: this fake engine has no worklets');
});

test('localPerformer: runTransition maps out/in, plays B at inCue with inRate, schedules events and stops A', async () => {
  const { clock, engine, performer } = await setup();
  const start = clock.now() / 1000 + 0.05;
  let resolved = false;
  const done = performer.runTransition(blendPlan(), { from: 'A', to: 'B' }).then(() => (resolved = true));

  // Parameter events land on the right physical decks at start + t.
  const B = engine.decks.B.params;
  const A = engine.decks.A.params;
  assert.deepEqual(B.gain.calls.find((c) => c[0] === 'linear'), ['linear', 1, start + 10]);
  assert.ok(A.eqLow.calls.some((c) => c[0] === 'set' && c[1] === -40 && Math.abs(c[2] - (start + 15)) < 1e-9));
  assert.ok(A.gain.calls.some((c) => c[0] === 'linear' && c[1] === 0 && Math.abs(c[2] - (start + 28)) < 1e-9));
  assert.ok(engine.bassPunch.calls.some((c) => c[0] === 'set' && c[1] === 2));

  assert.equal(playsOf(engine, 'B').length, 0, 'nothing plays before the scheduled time');
  clock.advance(60);
  await flush();
  const [play] = playsOf(engine, 'B');
  assert.equal(play[2], 16, 'B starts at inCue');
  assert.equal(play[3], 1.02, 'B starts at inRate');

  // Both tracks analysed and tempo-matched → phase lock runs during the overlap.
  assert.equal(engine.syncs.length, 1);
  assert.equal(engine.syncs[0].outDeck, engine.decks.A);
  assert.deepEqual(engine.syncs[0].inBeat, { bpm: 125.5, offset: 0.35 });

  clock.advance(29_000);
  await flush();
  assert.equal(resolved, false, 'still mixing');
  clock.advance(1_000);
  await flush();
  assert.equal(resolved, true, 'resolves after the stop event');
  await done;

  const stopA = engine.log.filter((e) => e[0] === 'A' && e[1] === 'stop').at(-1);
  assert.ok(Math.abs(stopA[2] - (start + 30) * 1000) < 2, `A stopped at the stop event (${stopA[2]})`);
  assert.equal(engine.syncs[0].stopped, true, 'beat sync stops with the outgoing deck');
  assert.equal(performer.isPlaying('A'), false);
  assert.equal(performer.isPlaying('B'), true);
  assert.equal(performer.isTransitioning(), false);

  // Outgoing strip snapped back to neutral; master punch glides home.
  assert.deepEqual(A.gain.calls.at(-1).slice(0, 2), ['set', 1]);
  assert.deepEqual(A.eqLow.calls.at(-1).slice(0, 2), ['set', 0]);
  assert.deepEqual(A.hpf.calls.at(-1).slice(0, 2), ['set', 20]);
  assert.deepEqual(engine.bassPunch.calls.at(-1).slice(0, 2), ['linear', 0]);
});

test('localPerformer: settle glides the incoming deck back to its own tempo after A is gone', async () => {
  const { clock, engine, performer } = await setup();
  const done = performer.runTransition(blendPlan(), { from: 'A', to: 'B' });
  clock.advance(30_100);
  await done;
  assert.equal(engine.decks.B.rate, 1.02, 'no glide before settle.after');
  clock.advance(2_000 + 4_000); // 4 s into the 8 s glide
  assert.ok(Math.abs(engine.decks.B.rate - 1.01) < 0.002, `mid-glide rate ${engine.decks.B.rate}`);
  clock.advance(5_000);
  assert.equal(engine.decks.B.rate, 1);
  const pending = clock.pending();
  clock.advance(1_000);
  assert.equal(clock.pending(), pending, 'glide timer cleared');
});

test('localPerformer: beatSync only when both tracks are analysed', async () => {
  const { clock, engine, performer } = await setup({ b: { ...trackB, estimated: true, structure: null } });
  const done = performer.runTransition(blendPlan(), { from: 'A', to: 'B' });
  clock.advance(31_000);
  await done;
  assert.equal(engine.syncs.length, 0);
});

test('localPerformer: beatSync skipped when the matched tempos are too far apart', async () => {
  const { clock, engine, performer } = await setup({ b: { ...trackB, bpm: 140 } });
  const done = performer.runTransition({ ...blendPlan(), inRate: 1 }, { from: 'A', to: 'B' });
  clock.advance(31_000);
  await done;
  assert.equal(engine.syncs.length, 0);
});

test('localPerformer: an incoming deck that fails to play aborts the mix and keeps A playing', async () => {
  const { clock, engine, performer } = await setup();
  engine.decks.B.playImpl = () => Promise.reject(new Error('NotAllowedError'));
  const mark = engine.log.length;
  const stoppedA = () => engine.log.slice(mark).some((e) => e[0] === 'A' && e[1] === 'stop');
  const done = performer.runTransition(blendPlan(), { from: 'A', to: 'B' });
  clock.advance(100);
  await assert.rejects(done, { code: 'UNPLAYABLE' });
  assert.equal(performer.isPlaying('A'), true);
  assert.ok(!stoppedA());
  assert.equal(performer.isTransitioning(), false);
  const pending = clock.pending();
  clock.advance(60_000);
  assert.ok(!stoppedA(), 'the cancelled stop never fires');
  assert.ok(clock.pending() <= pending);
});

test('localPerformer: plans without explicit play/stop still start B and stop A', async () => {
  const { clock, engine, performer } = await setup();
  const plan = { ...blendPlan(), events: [{ t: 0, deck: 'in', param: 'gain', value: 1, ramp: 'set' }], duration: 4, settle: null };
  const done = performer.runTransition(plan, { from: 'A', to: 'B' });
  clock.advance(5_000);
  await done;
  assert.equal(playsOf(engine, 'B').length, 1);
  assert.ok(engine.log.some((e) => e[0] === 'A' && e[1] === 'stop'));
});

test('localPerformer: load errors and timeouts become UNPLAYABLE', async () => {
  const clock = createFakeClock();
  const engine = createFakeEngine(clock);
  const performer = createLocalPerformer({ engine, api: createFakeApi(), timers: clock, loadTimeoutMs: 20_000 });
  engine.decks.A.loadImpl = () => Promise.reject(new Error('MEDIA_ERR_SRC_NOT_SUPPORTED'));
  await assert.rejects(performer.load('A', { id: 'x', title: 'Bad' }), (e) => e.code === 'UNPLAYABLE' && /SRC_NOT_SUPPORTED/.test(e.message));

  engine.decks.B.loadImpl = () => new Promise(() => {});
  const hanging = performer.load('B', { id: 'y', title: 'Slow' });
  clock.advance(20_000);
  await assert.rejects(hanging, (e) => e.code === 'UNPLAYABLE' && /did not load/.test(e.message));
  assert.equal(clock.pending(), 0, 'no timers left behind');
});

test('localPerformer: a load cancelled by the engine (SUPERSEDED) is passed through, not UNPLAYABLE', async () => {
  const clock = createFakeClock();
  const engine = createFakeEngine(clock);
  const performer = createLocalPerformer({ engine, api: createFakeApi(), timers: clock });
  engine.decks.A.loadImpl = () => Promise.reject(Object.assign(new Error('deck load superseded'), { code: 'SUPERSEDED' }));
  await assert.rejects(performer.load('A', { id: 'x', title: 'Skipped' }), { code: 'SUPERSEDED' });
});

test('localPerformer: media errors, stalls and ended events are reported', async () => {
  const { clock, engine, performer } = await setup();
  const errors = [];
  const ended = [];
  performer.onError((deck, err) => errors.push([deck, err.code]));
  const off = performer.onEnded((deck) => ended.push(deck));
  const el = engine.decks.A.element;

  el.error = { code: 3 };
  el.dispatch('error');
  assert.deepEqual(errors, [['A', 'UNPLAYABLE']]);

  el.dispatch('waiting');
  clock.advance(5_000);
  el.dispatch('timeupdate'); // playback resumed: no stall
  clock.advance(5_000);
  assert.equal(errors.length, 1);

  el.dispatch('stalled');
  clock.advance(8_000);
  assert.deepEqual(errors[1], ['A', 'STALLED']);

  el.dispatch('ended');
  assert.deepEqual(ended, ['A']);
  off();
  el.dispatch('ended');
  assert.deepEqual(ended, ['A'], 'unsubscribed');
});

test('localPerformer: pause suspends the context and resume restarts the playing decks', async () => {
  const { engine, performer } = await setup();
  performer.pause();
  assert.equal(engine.context.state, 'suspended');
  assert.equal(engine.decks.A.playing, false);
  assert.equal(performer.isPlaying('A'), false);
  performer.resume();
  await flush();
  assert.equal(engine.context.state, 'running');
  assert.equal(engine.decks.A.playing, true);
  assert.equal(performer.isPlaying('A'), true);
});

test('localPerformer: automate schedules relative to track time and drops late builds', async () => {
  const { clock, engine, performer } = await setup();
  engine.decks.A.element.currentTime = 100;
  const now = clock.now() / 1000;
  performer.automate(
    'A',
    [
      { t: 0, deck: 'current', param: 'eqLow', value: -6, ramp: 'linear' },
      { t: 8, deck: 'current', param: 'eqLow', value: 0, ramp: 'set' },
      { t: 8, deck: 'master', param: 'bassPunch', value: 3, ramp: 'set' },
    ],
    110,
  );
  const eqLow = engine.decks.A.params.eqLow.calls;
  assert.ok(eqLow.some((c) => c[0] === 'linear' && c[1] === -6 && Math.abs(c[2] - (now + 10)) < 1e-9));
  assert.ok(eqLow.some((c) => c[0] === 'set' && c[1] === 0 && Math.abs(c[2] - (now + 18)) < 1e-9));
  assert.ok(engine.bassPunch.calls.some((c) => c[0] === 'set' && c[1] === 3));

  const before = engine.decks.A.params.hpf.calls.length;
  performer.automate('A', [{ t: 0, deck: 'current', param: 'hpf', value: 120, ramp: 'linear' }], 90);
  assert.equal(engine.decks.A.params.hpf.calls.length, before, 'late automation is skipped');
});

test('localPerformer: stop resets the strip and dispose removes element listeners', async () => {
  const { engine, performer } = await setup();
  engine.decks.A.params.eqHigh.setValueAtTime(-12, 0);
  performer.stop('A');
  assert.deepEqual(engine.decks.A.params.eqHigh.calls.at(-1).slice(0, 2), ['set', 0]);
  assert.equal(performer.isPlaying('A'), false);
  assert.ok(engine.decks.A.element.listenerCount() > 0);
  performer.dispose();
  assert.equal(engine.decks.A.element.listenerCount(), 0);
  assert.equal(engine.decks.B.element.listenerCount(), 0);
});

test('localPerformer: stopping or reloading a deck cancels its pending master-bus punch', async () => {
  for (const how of ['stop', 'load']) {
    const { engine, performer } = await setup();
    engine.decks.A.element.currentTime = 100;
    performer.automate('A', [{ t: 8, deck: 'master', param: 'bassPunch', value: 3, ramp: 'set' }], 110);
    assert.ok(engine.bassPunch.calls.some((c) => c[0] === 'set' && c[1] === 3), 'punch scheduled');
    engine.bassPunch.calls.length = 0;
    if (how === 'stop') performer.stop('A');
    else await performer.load('A', { id: 'c', title: 'Other' });
    assert.ok(engine.bassPunch.calls.some((c) => c[0] === 'cancel'), `${how}: pending master events cancelled`);
    assert.equal(engine.bassPunch.value, 0, `${how}: master punch back at neutral`);
  }
});

test('localPerformer: reloading the incoming deck aborts a running transition', async () => {
  const { clock, engine, performer } = await setup();
  const done = performer.runTransition(blendPlan(), { from: 'A', to: 'B' });
  clock.advance(1_000);
  await flush();
  const reload = performer.load('B', { id: 'c', title: 'Other' });
  await assert.rejects(done, { code: 'ABORTED' });
  await reload;
  assert.equal(performer.isPlaying('A'), true);
  assert.equal(engine.decks.B.playing, false);
});

test('localPerformer: a held loop outlives its track; without one the mix just finishes', async () => {
  for (const hold of [{ from: 4 }, null]) {
    const { clock, engine, performer } = await setup();
    engine.decks.A.param = ((param, loop) => (n) => (n === 'loop' ? loop : param(n)))(engine.decks.A.param, engine.decks.A.param('eqMid'));
    const done = performer.runTransition({ ...blendPlan(), hold }, { from: 'A', to: 'B' });
    clock.advance(10_000);
    engine.decks.A.element.dispatch('ended');
    assert.equal(performer.isTransitioning(), Boolean(hold));
    clock.advance(31_000);
    await done;
    assert.equal(performer.isTransitioning(), false);
    assert.equal(performer.isPlaying('B'), true);
  }
});

test('localPerformer: beats not locked before the handover → the rest of the plan is replaced by plan B', async () => {
  const bailout = { at: 10, maxError: 0.12, events: [{ t: 12, deck: 'in', param: 'gain', value: 1, ramp: 'linear' }, { t: 14, deck: 'out', param: 'stop', value: 0, ramp: 'set' }] };
  for (const [error, seconds] of [[0.3, 14], [0.02, 30], [null, 30]]) {
    const { clock, engine, performer } = await setup();
    engine.beatSync = () => Object.assign(() => {}, { error: () => error });
    let finished = false;
    const done = performer.runTransition({ ...blendPlan(), bailout }, { from: 'A', to: 'B' }).then(() => { finished = true; });
    clock.advance((seconds - 1) * 1000);
    await flush();
    assert.equal(finished, false, `error ${error}: still mixing after ${seconds - 1} s`);
    clock.advance(1200);
    await done;
    assert.equal(performer.isPlaying('B'), true);
  }
});
