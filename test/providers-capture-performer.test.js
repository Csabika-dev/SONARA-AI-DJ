import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createCapturePerformer, captureMessage } from '../src/providers/capturePerformer.js';
import { isSetupError } from '../src/engine/session.js';
import { createFakeClock, flush, createFakeBridge, createCaptureEngine, run, settle } from './providers-capture-fakes.js';

const VID1 = 'aaaaaaaaaaa';
const VID2 = 'bbbbbbbbbbb';
const track = (id, extra = {}) => ({ id, videoId: id, title: `Song ${id.slice(0, 1)}`, artist: 'X', duration: 240, ...extra });
const analysed = (id, bpm, beatOffset = 0) => track(id, { bpm, estimated: false, structure: { beatOffset, introEnd: 8, outroStart: 200, drops: [], breakdowns: [], phraseBeats: 32 } });

function setup(opts = {}) {
  const clock = createFakeClock(1000);
  const bridge = createFakeBridge(clock, opts.bridge);
  const engine = createCaptureEngine(clock);
  const logs = [];
  const performer = createCapturePerformer({ bridge, engine, timers: clock, log: (l, m) => logs.push([l, m]), ...opts.performer });
  const errors = [];
  const ended = [];
  const statuses = [];
  performer.onError((deck, err) => errors.push([deck, err]));
  performer.onEnded((deck) => ended.push(deck));
  performer.onStatus((s) => statuses.push(s));
  return { clock, bridge, engine, performer, errors, ended, statuses, logs };
}

async function loadAndPlay(ctx, deck, t, opts) {
  await ctx.performer.load(deck, t, opts);
  ctx.performer.play(deck);
  await flush(5);
}

test('load captures the deck tab, attaches the stream and cues the video paused at the given rate', async () => {
  const { bridge, engine, performer } = setup();
  await performer.load('A', track(VID1), { cue: 12, rate: 1.04 });
  assert.deepEqual(bridge.callsOf('getDeckStream'), [['getDeckStream', 'A']]);
  assert.equal(engine.decks.A.stream.id, 'stream-A-1');
  assert.deepEqual(bridge.callsOf('load'), [['load', 'A', VID1, 12, false]]);
  assert.deepEqual(bridge.callsOf('rate').at(-1), ['rate', 'A', 1.04, true]);
  assert.equal(performer.track('A').videoId, VID1);
  assert.equal(performer.isPlaying('A'), false);
  assert.equal(performer.position('A'), 12);
  assert.equal(performer.duration('A'), 240);
  assert.equal(performer.capabilities.tempo && performer.capabilities.eq && performer.capabilities.fx, true);
});

test('load reuses a video the deck already holds (pre-listened) and only cues it', async () => {
  const { bridge, performer } = setup();
  await bridge.load('B', VID2, { startSeconds: 0, autoplay: true });
  bridge.calls.length = 0;
  await performer.load('B', track(VID2), { cue: 30 });
  assert.equal(bridge.callsOf('load').length, 0);
  assert.deepEqual(bridge.callsOf('pause'), [['pause', 'B']]);
  assert.deepEqual(bridge.callsOf('seek'), [['seek', 'B', 30]]);
  assert.equal(performer.position('B'), 30);
});

test('load errors: unavailable video is UNPLAYABLE, pairing problems keep their code and set a status', async () => {
  const { bridge, performer } = setup({ bridge: { videos: { [VID1]: { error: 'UNAVAILABLE' } } } });
  await assert.rejects(performer.load('A', track(VID1)), (e) => e.code === 'UNPLAYABLE');
  await assert.rejects(performer.load('A', track('bad id')), (e) => e.code === 'UNPLAYABLE');
  bridge.load = () => Promise.reject(Object.assign(new Error('not paired'), { code: 'NOT_PAIRED' }));
  await assert.rejects(performer.load('A', track(VID2)), (e) => e.code === 'NOT_PAIRED' && isSetupError(e));
  assert.match(performer.status().message, /SONARA icon while this page is in front/);
});

test('load errors that are not the video (player, autoplay, internal) are setup errors, not UNPLAYABLE', async () => {
  const { bridge, performer } = setup();
  for (const code of ['PLAYER_NOT_FOUND', 'INTERNAL', 'AUTOPLAY_BLOCKED']) {
    bridge.load = () => Promise.reject(Object.assign(new Error(code.toLowerCase()), { code }));
    await assert.rejects(performer.load('A', track(VID1)), (e) => e.code === code && e.setup === true && isSetupError(e), code);
  }
  assert.match(performer.status().message, /Chrome blocked playback on Deck A/);
  bridge.load = () => Promise.reject(Object.assign(new Error('gone'), { code: 'UNAVAILABLE' }));
  await assert.rejects(performer.load('A', track(VID1)), (e) => e.code === 'UNPLAYABLE' && !isSetupError(e));
});

test('stopping a deck cancels its pending drop-build master punch', async () => {
  const ctx = setup();
  await loadAndPlay(ctx, 'A', track(VID1), { cue: 50 });
  ctx.performer.automate('A', [{ t: 8, deck: 'master', param: 'bassPunch', value: 3, ramp: 'set' }], 60);
  assert.ok(ctx.engine.bassPunch.calls.some((c) => c[0] === 'set' && c[1] === 3));
  ctx.engine.bassPunch.calls.length = 0;
  ctx.performer.stop('A');
  assert.ok(ctx.engine.bassPunch.calls.some((c) => c[0] === 'cancel'), 'pending master events cancelled');
  assert.equal(ctx.engine.bassPunch.value, 0);
});

test('pause also pauses a pre-listening tab and tells listeners; resume reports once the clock runs', async () => {
  const ctx = setup();
  await loadAndPlay(ctx, 'A', track(VID1));
  const claim = ctx.performer.claimPrelisten();
  await ctx.bridge.load('B', VID2, { autoplay: true });
  const seen = [];
  ctx.performer.onPause((p) => seen.push([p, ctx.engine.context.state]));
  ctx.bridge.calls.length = 0;
  ctx.performer.pause();
  await flush(5);
  assert.deepEqual(ctx.bridge.callsOf('pause').map((c) => c[1]).sort(), ['A', 'B']);
  assert.equal(ctx.performer.isPaused(), true);
  ctx.performer.resume();
  await flush(5);
  assert.deepEqual(ctx.bridge.callsOf('play'), [['play', 'A']], 'only the live deck resumes; the catalog restarts its window');
  assert.equal(ctx.performer.isPaused(), false);
  assert.deepEqual(seen, [[true, 'suspended'], [false, 'running']]);
  claim.release();
});

test('position is extrapolated from deck reports and follows the rate', async () => {
  const ctx = setup();
  await loadAndPlay(ctx, 'A', track(VID1), { cue: 10, rate: 1.05 });
  await run(ctx.clock, 2000);
  assert.ok(Math.abs(ctx.performer.position('A') - 12.1) < 0.05, `position ${ctx.performer.position('A')}`);
  assert.equal(ctx.performer.isPlaying('A'), true);
  assert.equal(ctx.performer.liveDeck(), 'A');
  assert.equal(ctx.performer.idleDeck(), 'B');
  assert.ok(Math.abs(ctx.performer.timeLeft() - (240 - 12.1) / 1.05) < 0.1);
});

test('runTransition plays the incoming deck, automates the strips and stops the outgoing deck', async () => {
  const ctx = setup();
  const { performer, bridge, engine, clock } = ctx;
  await loadAndPlay(ctx, 'A', track(VID1), { cue: 0 });
  await performer.load('B', track(VID2), { cue: 0 });
  const plan = {
    style: 'crossfade', inCue: 5, inRate: 1.02, duration: 4,
    settle: { rate: 1, after: 6, over: 2 },
    events: [
      { t: 0, deck: 'in', param: 'gain', value: 0, ramp: 'set' },
      { t: 0, deck: 'in', param: 'play' },
      { t: 4, deck: 'in', param: 'gain', value: 1, ramp: 'linear' },
      { t: 4, deck: 'out', param: 'gain', value: 0, ramp: 'linear' },
      { t: 4, deck: 'out', param: 'stop' },
    ],
  };
  const p = performer.runTransition(plan, { from: 'A', to: 'B' });
  await flush(5);
  assert.deepEqual(bridge.callsOf('seek').at(-1), ['seek', 'B', 5]);
  assert.deepEqual(bridge.callsOf('rate').at(-1), ['rate', 'B', 1.02, true]);
  await run(clock, 500);
  assert.equal(performer.isPlaying('B'), true);
  assert.equal(performer.isTransitioning(), true);
  const r = await settle(clock, p, { maxMs: 10000 });
  assert.ok(!r.error, r.error?.message);
  assert.equal(performer.isPlaying('A'), false);
  assert.ok(bridge.callsOf('pause').some((c) => c[1] === 'A'));
  assert.equal(performer.liveDeck(), 'B');
  assert.ok(engine.decks.B.params.gain.calls.some((c) => c[0] === 'linear' && c[1] === 1));
  await run(clock, 9000);
  assert.deepEqual(bridge.callsOf('rate').at(-1), ['rate', 'B', 1, true], 'settles back to the own tempo');
});

test('beat sync nudges the incoming tab rate through the bridge and restores it afterwards', async () => {
  const ctx = setup();
  const { performer, bridge, clock } = ctx;
  await loadAndPlay(ctx, 'A', analysed(VID1, 120), { cue: 0 });
  await performer.load('B', analysed(VID2, 120, 0.1), { cue: 0 }); // 0.2 beats off
  const plan = { inCue: 0, inRate: 1, duration: 6, events: [{ t: 0, deck: 'in', param: 'play' }, { t: 6, deck: 'out', param: 'stop' }] };
  const p = performer.runTransition(plan, { from: 'A', to: 'B' });
  await run(clock, 3000);
  const nudges = bridge.callsOf('rate').filter((c) => c[1] === 'B' && c[2] !== 1);
  assert.ok(nudges.length > 0, 'rate nudged');
  assert.ok(nudges.every((c) => c[3] === true && Math.abs(c[2] - 1) <= 0.02 + 1e-9));
  await settle(clock, p, { maxMs: 10000 });
  assert.equal(bridge.callsOf('rate').filter((c) => c[1] === 'B').at(-1)[2], 1);
});

test('never transitions into a deck showing an ad: waits for it to end', async () => {
  const ctx = setup();
  const { performer, bridge, clock } = ctx;
  await loadAndPlay(ctx, 'A', track(VID1), { cue: 0 });
  await performer.load('B', track(VID2), { cue: 0 });
  bridge.startAd('B');
  const plan = { inCue: 0, inRate: 1, duration: 2, events: [{ t: 0, deck: 'in', param: 'play' }, { t: 2, deck: 'out', param: 'stop' }] };
  const p = performer.runTransition(plan, { from: 'A', to: 'B' });
  await run(clock, 3000);
  assert.equal(bridge.callsOf('play').filter((c) => c[1] === 'B').length, 0, 'B not started during the ad');
  assert.equal(performer.isPlaying('A'), true);
  bridge.endAd('B');
  const r = await settle(clock, p, { maxMs: 10000 });
  assert.ok(!r.error);
  assert.equal(performer.liveDeck(), 'B');
});

test('stop, dispose, a reload or a newer transition cancel a transition still waiting for an ad', async () => {
  const plan = { inCue: 0, inRate: 1, duration: 2, events: [{ t: 0, deck: 'in', param: 'play' }, { t: 2, deck: 'out', param: 'stop' }] };
  for (const how of ['stop', 'dispose', 'reload', 'newer']) {
    const ctx = setup();
    const { performer, bridge, clock } = ctx;
    await loadAndPlay(ctx, 'A', track(VID1));
    await performer.load('B', track(VID2));
    bridge.startAd('B');
    const p = performer.runTransition(plan, { from: 'A', to: 'B' });
    let out = null;
    p.then((v) => (out = { v }), (e) => (out = { e }));
    await run(clock, 2000);
    assert.equal(out, null, `${how}: still waiting for the ad`);
    let newer = null;
    if (how === 'stop') performer.stop();
    else if (how === 'dispose') performer.dispose();
    else if (how === 'reload') await performer.load('B', track('ccccccccccc'));
    else newer = performer.runTransition(plan, { from: 'A', to: 'B' });
    await flush(5);
    assert.equal(out?.e?.code, 'ABORTED', `${how}: the waiting transition is rejected as ABORTED`);
    bridge.endAd('B');
    await run(clock, 3000);
    if (how === 'newer') {
      const r = await settle(clock, newer, { maxMs: 10000 });
      assert.ok(!r.error, r.error?.message);
      assert.equal(performer.liveDeck(), 'B', 'only the newer transition ran');
      assert.equal(bridge.callsOf('play').filter((c) => c[1] === 'B').length, 1);
      continue;
    }
    assert.equal(bridge.callsOf('play').filter((c) => c[1] === 'B').length, 0, `${how}: deck B never started`);
    assert.equal(performer.isPlaying('B'), false);
    assert.notEqual(performer.liveDeck(), 'B');
  }
});

test('a transition gives up when the ad on the incoming deck does not end', async () => {
  const ctx = setup({ performer: { adWaitMs: 5000 } });
  await loadAndPlay(ctx, 'A', track(VID1));
  await ctx.performer.load('B', track(VID2));
  ctx.bridge.startAd('B');
  const r = await settle(ctx.clock, ctx.performer.runTransition({ inCue: 0, duration: 2, events: [] }, { from: 'A', to: 'B' }));
  assert.equal(r.error.code, 'AD');
  assert.equal(ctx.performer.isPlaying('A'), true);
});

test('live deck hits an ad: it is ducked and the cued next deck is started through onEnded', async () => {
  const ctx = setup();
  const { performer, bridge, engine, clock, ended } = ctx;
  await loadAndPlay(ctx, 'A', track(VID1));
  await performer.load('B', track(VID2));
  bridge.startAd('A');
  await run(clock, 200);
  const gain = engine.decks.A.params.gain;
  assert.equal(gain.value, 0, 'ducked');
  assert.deepEqual(ended, ['A']);
  await run(clock, 2000);
  assert.deepEqual(ended, ['A'], 'reported once');
});

test('live deck ad with nothing cued: ducks, hands off once the next track is loaded, or comes back after the ad', async () => {
  const ctx = setup();
  const { performer, bridge, engine, clock, ended } = ctx;
  await loadAndPlay(ctx, 'A', track(VID1));
  bridge.startAd('A');
  await run(clock, 200);
  assert.equal(engine.decks.A.params.gain.value, 0);
  assert.deepEqual(ended, []);
  bridge.endAd('A');
  await run(clock, 200);
  assert.equal(engine.decks.A.params.gain.value, 1, 'back after the ad');

  bridge.startAd('A');
  await run(clock, 200);
  await performer.load('B', track(VID2));
  assert.deepEqual(ended, ['A'], 'handed off as soon as the next track was cued');
});

test('an ad on the incoming deck mid-transition aborts it and keeps the outgoing track', async () => {
  const ctx = setup();
  const { performer, bridge, clock } = ctx;
  await loadAndPlay(ctx, 'A', track(VID1));
  await performer.load('B', track(VID2));
  const p = performer.runTransition({ inCue: 0, duration: 8, events: [{ t: 0, deck: 'in', param: 'play' }, { t: 8, deck: 'out', param: 'stop' }] }, { from: 'A', to: 'B' });
  await run(clock, 1000);
  bridge.startAd('B');
  const r = await settle(clock, p, { maxMs: 2000 });
  assert.equal(r.error.code, 'AD');
  assert.equal(performer.isPlaying('A'), true);
  assert.equal(performer.isPlaying('B'), false);
  assert.equal(performer.liveDeck(), 'A', 'the outgoing deck is live again');
  assert.equal(performer.idleDeck(), 'B', 'pre-listens keep away from the deck the audience hears');
  assert.ok(performer.track('B'), 'the cued track stays for a later retry');
});

test('fatal deck errors on the playing deck reach onError; idle deck errors drop the cued track', async () => {
  const ctx = setup();
  const { performer, bridge, errors } = ctx;
  await loadAndPlay(ctx, 'A', track(VID1));
  await performer.load('B', track(VID2));
  bridge.deckError('A', 'unavailable');
  assert.equal(errors.length, 1);
  assert.equal(errors[0][0], 'A');
  assert.equal(errors[0][1].code, 'UNPLAYABLE');
  assert.equal(performer.isPlaying('A'), false);
  bridge.deckError('B', 'deck_lost');
  assert.equal(errors[1][0], 'B');
  assert.equal(errors[1][1].code, 'DECK_LOST');
  assert.equal(performer.track('B'), null);
  bridge.deckError('A', 'rate_reset', { fatal: false });
  assert.equal(errors.length, 2);
});

test('a track ending on the live deck emits onEnded', async () => {
  const ctx = setup({ bridge: { videos: { [VID1]: { duration: 20 } } } });
  await loadAndPlay(ctx, 'A', track(VID1, { duration: 20 }), { cue: 15 });
  await run(ctx.clock, 6000);
  assert.deepEqual(ctx.ended, ['A']);
  assert.equal(ctx.performer.isPlaying('A'), false);
});

test('capture ended on the live deck: tab paused, onError, status asks for the click, re-capture re-attaches', async () => {
  const ctx = setup({ bridge: { needsClick: true } });
  const { performer, bridge, engine, clock, errors } = ctx;
  const p = performer.load('A', track(VID1));
  await flush(5);
  assert.equal(performer.status().A.code, 'capture_needed');
  assert.equal(performer.status().message, captureMessage('A'));
  bridge.click('A');
  await p;
  assert.equal(performer.status().A, null);
  performer.play('A');
  await flush(5);
  bridge.calls.length = 0;

  bridge.endStream('A', 'navigated_away');
  await flush(5);
  assert.deepEqual(bridge.callsOf('pause'), [['pause', 'A']]);
  assert.equal(errors.at(-1)[0], 'A');
  assert.equal(errors.at(-1)[1].code, 'STREAM_ENDED');
  assert.match(performer.status().A.message, /Click the SONARA icon on Deck A/);
  assert.ok(engine.log.some((e) => e[0] === 'A' && e[1] === 'detachStream'));
  assert.deepEqual(bridge.callsOf('getDeckStream'), [['getDeckStream', 'A']], 're-capture started');

  bridge.click('A');
  await run(clock, 100);
  assert.equal(engine.decks.A.streams.length, 2);
  assert.equal(performer.status().A, null);
  assert.equal(performer.status().connected.A, true);
});

test('connect opens the decks and captures both, one click each', async () => {
  const ctx = setup({ bridge: { needsClick: true } });
  const p = ctx.performer.connect();
  await flush(5);
  assert.deepEqual(ctx.bridge.callsOf('openDecks'), [['openDecks']]);
  assert.equal(ctx.performer.status().A.code, 'capture_needed');
  ctx.bridge.click('A');
  await flush(5);
  assert.equal(ctx.performer.status().B.code, 'capture_needed');
  ctx.bridge.click('B');
  const status = await p;
  assert.deepEqual(status.connected, { A: true, B: true });
  assert.equal(status.message, null);
});

test('pause and resume pause the tabs and the audio clock together', async () => {
  const ctx = setup();
  await loadAndPlay(ctx, 'A', track(VID1));
  ctx.bridge.calls.length = 0;
  ctx.performer.pause();
  await flush(5);
  assert.deepEqual(ctx.bridge.callsOf('pause'), [['pause', 'A']]);
  assert.equal(ctx.engine.context.state, 'suspended');
  assert.equal(ctx.performer.isPlaying('A'), false);
  ctx.performer.resume();
  await flush(5);
  assert.deepEqual(ctx.bridge.callsOf('play'), [['play', 'A']]);
  assert.equal(ctx.engine.context.state, 'running');
  assert.equal(ctx.performer.isPlaying('A'), true);
});

test('automate schedules FX events relative to the extrapolated track position', async () => {
  const ctx = setup();
  await loadAndPlay(ctx, 'A', track(VID1), { cue: 50 });
  const t0 = ctx.engine.context.currentTime;
  ctx.performer.automate('A', [{ t: 0, deck: 'current', param: 'eqLow', value: -6, ramp: 'linear' }], 60);
  const call = ctx.engine.decks.A.params.eqLow.calls.find((c) => c[0] === 'linear');
  assert.ok(call);
  assert.ok(Math.abs(call[2] - (t0 + 10)) < 0.1, `scheduled at ${call[2]}`);
});

test('claimPrelisten reserves the idle deck; load on it aborts the pre-listen and pauses the tab first', async () => {
  const ctx = setup();
  await loadAndPlay(ctx, 'A', track(VID1));
  assert.throws(() => ctx.performer.claimPrelisten('A'), (e) => e.code === 'DECK_BUSY');
  const claim = ctx.performer.claimPrelisten();
  assert.equal(claim.deck, 'B');
  ctx.bridge.calls.length = 0;
  await ctx.performer.load('B', track(VID2));
  assert.equal(claim.signal.aborted, true);
  assert.deepEqual(ctx.bridge.calls[0], ['pause', 'B']);
});
