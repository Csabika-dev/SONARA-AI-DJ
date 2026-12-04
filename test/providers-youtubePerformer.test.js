import test from 'node:test';
import assert from 'node:assert/strict';
import { createYouTubePerformer, createGainLane, YT_API_URL } from '../src/providers/youtubePerformer.js';
import { isSetupError } from '../src/engine/session.js';
import { createFakeClock, createFakeYT, createFakeDom, flush } from './providers-fakes.js';

/** Advance the fake clock in small steps, letting promise callbacks run in between. */
async function run(clock, ms, step = 5) {
  for (let done = 0; done < ms; done += step) {
    await flush(2);
    clock.advance(Math.min(step, ms - done));
  }
  await flush(2);
}

function setup({ videos = {}, withYT = true } = {}) {
  const clock = createFakeClock();
  const dom = createFakeDom();
  const YT = createFakeYT(clock, { videos });
  if (withYT) dom.window.YT = YT;
  const performer = createYouTubePerformer({
    container: dom.container,
    window: dom.window,
    document: dom.document,
    timers: clock,
    now: clock.now,
  });
  return { clock, dom, YT, performer };
}

const track = (id, extra = {}) => ({ id, videoId: id, title: `Song ${id}`, duration: 200, ...extra });

async function loadBoth(ctx) {
  const { clock, performer } = ctx;
  const a = performer.load('A', track('a'));
  await run(clock, 30);
  await a;
  performer.play('A');
  const b = performer.load('B', track('b'), { cue: 12 });
  await run(clock, 30);
  await b;
  const [pa, pb] = ctx.YT.players;
  return { pa, pb };
}

test('youtubePerformer: load cues the video and resolves once cued', async () => {
  const ctx = setup();
  const p = ctx.performer.load('A', track('v1'), { cue: 30 });
  await run(ctx.clock, 30);
  await p;
  const [player] = ctx.YT.players;
  assert.deepEqual(player.calls[0], ['cue', 'v1', 30]);
  assert.equal(player.volumes.at(-1), 100);
  assert.equal(ctx.performer.isPlaying('A'), false, 'cued and paused');
  assert.deepEqual(ctx.performer.capabilities, { tempo: false, eq: false, fx: false });
  assert.equal(ctx.dom.container.children.length, 1);
});

for (const code of [2, 5, 100, 101, 150]) {
  test(`youtubePerformer: player error ${code} rejects load with UNPLAYABLE`, async () => {
    const ctx = setup({ videos: { bad: { error: code } } });
    const p = ctx.performer.load('A', track('bad'));
    const check = assert.rejects(p, (err) => err.code === 'UNPLAYABLE' && err.ytError === code);
    await run(ctx.clock, 30);
    await check;
  });
}

test('youtubePerformer: a video that never cues times out after 15 s as UNPLAYABLE', async () => {
  const ctx = setup({ videos: { slow: { hang: true } } });
  const p = ctx.performer.load('A', track('slow'));
  const check = assert.rejects(p, (err) => err.code === 'UNPLAYABLE' && /15 s/.test(err.message));
  await run(ctx.clock, 15_100, 100);
  await check;
  assert.equal(ctx.clock.pending(), 0, 'no timers left behind');
});

test('youtubePerformer: the IFrame API never loading rejects with a clear error, then fails fast', async () => {
  const ctx = setup({ withYT: false });
  const p = ctx.performer.load('A', track('v1'));
  // setup: true, so DJSession holds and retries instead of marking every candidate unplayable.
  const check = assert.rejects(p, (err) => err.code === 'YT_API_UNAVAILABLE' && err.setup === true && isSetupError(err) && /YouTube player didn't load/.test(err.message));
  assert.equal(ctx.dom.scripts.length, 1);
  assert.equal(ctx.dom.scripts[0].src, YT_API_URL);
  await run(ctx.clock, 15_100, 100);
  await check;
  assert.equal(ctx.dom.document.head.children.length, 0, 'failed script removed');
  // Within the retry window a new load fails immediately instead of waiting another 15 s.
  await assert.rejects(ctx.performer.load('B', track('v2')), { code: 'YT_API_UNAVAILABLE', setup: true });
});

test('youtubePerformer: a blocked API script rejects immediately; a late success resolves', async () => {
  const ctx = setup({ withYT: false });
  const p = ctx.performer.load('A', track('v1'));
  const check = assert.rejects(p, /could not be downloaded/);
  ctx.dom.scripts[0].onerror();
  await check;

  const ok = setup({ withYT: false });
  const p2 = ok.performer.load('A', track('v1'));
  await flush();
  ok.dom.window.YT = ok.YT;
  ok.dom.window.onYouTubeIframeAPIReady();
  await run(ok.clock, 30);
  await p2;
});

test('createGainLane: linear ramps are equal-power, set holds, values end at the plan', () => {
  const out = createGainLane([{ t: 10, deck: 'out', param: 'gain', value: 0, ramp: 'linear' }], 1);
  const inn = createGainLane([
    { t: 0, deck: 'in', param: 'gain', value: 0, ramp: 'set' },
    { t: 10, deck: 'in', param: 'gain', value: 1, ramp: 'linear' },
  ]);
  for (const t of [0, 2.5, 5, 7.5, 10]) {
    const power = out.valueAt(t) ** 2 + inn.valueAt(t) ** 2;
    assert.ok(Math.abs(power - 1) < 1e-9, `constant power at ${t}`);
  }
  assert.ok(Math.abs(out.valueAt(5) - Math.SQRT1_2) < 1e-9);
  assert.equal(inn.valueAt(99), 1);
  assert.equal(out.valueAt(99), 0);
  const held = createGainLane([{ t: 4, param: 'gain', value: 0.2, ramp: 'set' }], 0.8);
  assert.equal(held.valueAt(3.9), 0.8);
  assert.equal(held.valueAt(4), 0.2);
  const exp = createGainLane([{ t: 2, param: 'gain', value: 0.25, ramp: 'exp' }], 1);
  assert.ok(Math.abs(exp.valueAt(1) - 0.5) < 1e-9, 'exponential ramp halfway = geometric mean');
});

function crossfadePlan() {
  return {
    style: 'crossfade',
    inCue: 12,
    duration: 10,
    inRate: 1,
    events: [
      { t: 0, deck: 'in', param: 'gain', value: 0, ramp: 'set' },
      { t: 0, deck: 'in', param: 'play' },
      { t: 0, deck: 'out', param: 'eqLow', value: -40, ramp: 'set' }, // ignored on YouTube
      { t: 10, deck: 'out', param: 'gain', value: 0, ramp: 'linear' },
      { t: 10, deck: 'in', param: 'gain', value: 1, ramp: 'linear' },
      { t: 10, deck: 'out', param: 'stop' },
    ],
  };
}

test('youtubePerformer: runTransition automates volume at 20 Hz, equal-power, ending at plan values', async () => {
  const ctx = setup();
  const { pa, pb } = await loadBoth(ctx);
  let resolved = false;
  const done = ctx.performer.runTransition(crossfadePlan(), { from: 'A', to: 'B' }).then(() => (resolved = true));
  assert.deepEqual(pb.calls.at(-1), ['play'], 'in deck starts at t = 0');
  assert.equal(pb.volumes.at(-1), 0);

  const before = pa.volumes.length;
  await run(ctx.clock, 5_000, 50);
  assert.ok(pa.volumes.length - before >= 95, `about 20 updates per second (${pa.volumes.length - before})`);
  assert.ok(Math.abs(pa.volumes.at(-1) - 71) <= 1, `out at -3 dB mid-fade (${pa.volumes.at(-1)})`);
  assert.ok(Math.abs(pb.volumes.at(-1) - 71) <= 1, `in at -3 dB mid-fade (${pb.volumes.at(-1)})`);
  assert.equal(resolved, false);

  await run(ctx.clock, 5_100, 50);
  await done;
  assert.equal(pb.volumes.at(-1), 100, 'incoming deck ends at gain 1');
  assert.equal(pa.volumes.at(-1), 0, 'outgoing deck ends at gain 0');
  assert.deepEqual(pa.calls.at(-1), ['stop']);
  assert.equal(ctx.performer.isPlaying('A'), false);
  assert.equal(ctx.performer.isPlaying('B'), true);
  assert.equal(ctx.clock.pending(), 0, 'automation timer cleared');
});

test('youtubePerformer: master volume scales every deck', async () => {
  const ctx = setup();
  const { pa } = await loadBoth(ctx);
  ctx.performer.setVolume(0.5);
  assert.equal(pa.volumes.at(-1), 50);
});

test('youtubePerformer: pause freezes the fade, resume continues it', async () => {
  const ctx = setup();
  const { pa, pb } = await loadBoth(ctx);
  let resolved = false;
  const done = ctx.performer.runTransition(crossfadePlan(), { from: 'A', to: 'B' }).then(() => (resolved = true));
  await run(ctx.clock, 5_000, 50);
  ctx.performer.pause();
  assert.deepEqual(pa.calls.at(-1), ['pause']);
  assert.deepEqual(pb.calls.at(-1), ['pause']);
  const frozen = pa.volumes.at(-1);
  await run(ctx.clock, 20_000, 500);
  assert.equal(resolved, false);
  assert.equal(pa.volumes.at(-1), frozen);
  ctx.performer.resume();
  await run(ctx.clock, 5_100, 50);
  await done;
  assert.equal(resolved, true);
});

test('youtubePerformer: an error on the incoming video aborts the fade and restores the outgoing deck', async () => {
  const ctx = setup();
  const { pa, pb } = await loadBoth(ctx);
  const errors = [];
  ctx.performer.onError((deck, err) => errors.push([deck, err.code]));
  const done = ctx.performer.runTransition(crossfadePlan(), { from: 'A', to: 'B' });
  const check = assert.rejects(done, { code: 'UNPLAYABLE' });
  await run(ctx.clock, 2_000, 50);
  pb.opts.events.onError({ data: 150 });
  await check;
  assert.equal(pa.volumes.at(-1), 100);
  assert.equal(ctx.performer.isPlaying('A'), true);
  assert.deepEqual(errors, [], 'reported once, through the runTransition rejection');
  assert.equal(ctx.clock.pending(), 0);
});

test('youtubePerformer: ended and playback errors are reported; stop stops the video', async () => {
  const ctx = setup();
  const { pa } = await loadBoth(ctx);
  const ended = [];
  const errors = [];
  ctx.performer.onEnded((d) => ended.push(d));
  ctx.performer.onError((d, e) => errors.push([d, e.code, e.ytError]));
  pa.emitState(0);
  assert.deepEqual(ended, ['A']);
  assert.equal(ctx.performer.isPlaying('A'), false);
  ctx.performer.play('A');
  pa.opts.events.onError({ data: 5 });
  assert.deepEqual(errors, [['A', 'UNPLAYABLE', 5]]);
  ctx.performer.stop('A');
  assert.deepEqual(pa.calls.at(-1), ['stop']);
  assert.equal(ctx.performer.track('A'), null);
});

test('youtubePerformer: dispose destroys both players and removes their elements', async () => {
  const ctx = setup();
  const { pa, pb } = await loadBoth(ctx);
  ctx.performer.dispose();
  assert.equal(pa.destroyed, true);
  assert.equal(pb.destroyed, true);
  assert.equal(ctx.dom.container.children.length, 0);
});
