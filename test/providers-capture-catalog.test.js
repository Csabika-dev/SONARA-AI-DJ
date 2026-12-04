import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createCaptureCatalog, shiftAnalysis, combinePartial, cacheId, defaultAnalyze } from '../src/providers/captureCatalog.js';
import { createCapturePerformer } from '../src/providers/capturePerformer.js';
import { isSetupError } from '../src/engine/session.js';
import {
  createFakeClock, flush, createFakeBridge, createCaptureEngine, createFakeAnalyzer, createFakeApi, run, settle,
} from './providers-capture-fakes.js';
import { beatTrack } from './analysis-synth.js';

const LIVE = 'LLLLLLLLLLL';
const NEXT = 'NNNNNNNNNNN';
const SR = 100; // fake engine sample rate

function setup({ videos = {}, analyzer, results = [], cache = {}, signal, options } = {}) {
  const clock = createFakeClock(1000);
  const bridge = createFakeBridge(clock, { videos: { [LIVE]: { duration: 900 }, ...videos } });
  const engine = createCaptureEngine(clock, { sampleRate: SR, signal });
  const logs = [];
  const log = (l, m) => logs.push([l, m]);
  const performer = createCapturePerformer({ bridge, engine, timers: clock, log });
  const api = createFakeApi({ results, cache });
  const analyze = analyzer || createFakeAnalyzer();
  const catalog = createCaptureCatalog({ api, bridge, performer, engine, analyze, timers: clock, log, options });
  return { clock, bridge, engine, performer, api, analyze, catalog, logs };
}

const ytTrack = (id, extra = {}) => ({ id, videoId: id, provider: 'youtube', title: `T ${id[0]}`, artist: 'A', duration: 240, genres: ['techno'], ...extra });

async function playLive(ctx, cue = 0) {
  await ctx.performer.load('A', ytTrack(LIVE, { duration: 900 }), { cue });
  ctx.performer.play('A');
  await flush(5);
}

test('discover reuses the YouTube Music search', async () => {
  const ctx = setup({ results: [{ id: 'xxxxxxxxxxx', title: 'Deep thing', artist: 'Z', duration: 300 }] });
  const tracks = await ctx.catalog.discover({ genres: ['techno'], bpm: [120, 130] }, { limit: 5 });
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].videoId, 'xxxxxxxxxxx');
  assert.ok(ctx.api.calls.some((c) => c[1].startsWith('/api/yt/search?q=techno')));
  assert.equal(ctx.catalog.id, 'youtube-capture');
  assert.deepEqual(ctx.catalog.capabilities, { tempo: true, eq: true, fx: true });
});

test('full pre-listen: idle deck, fader closed, 2x without pitch correction, analysed at half the record rate, cached', async () => {
  const ctx = setup();
  await playLive(ctx);
  const r = await settle(ctx.clock, ctx.catalog.prepare(ytTrack(NEXT)));
  assert.ok(!r.error, r.error?.stack);
  const t = r.value;

  assert.deepEqual(ctx.bridge.callsOf('load').at(-1), ['load', 'B', NEXT, 0, false]);
  assert.ok(ctx.bridge.callsOf('rate').some((c) => c[1] === 'B' && c[2] === 2 && c[3] === false));
  assert.equal(ctx.engine.recordings.length, 1);
  const rec = ctx.engine.recordings[0];
  assert.equal(rec.deck, 'B');
  assert.equal(rec.mutedAtStart, true, 'captured audio never reaches the mix');
  assert.ok(Math.abs(rec.seconds - (240 - 1) / 2) < 0.2, `recorded ${rec.seconds} s`);
  assert.equal(ctx.analyze.calls.length, 1);
  assert.equal(ctx.analyze.calls[0].sampleRate, SR / 2, 'recorded at 2x: the track sampled at half the record rate');

  assert.equal(t.estimated, false);
  assert.equal(t.bpm, 124);
  assert.equal(t.key, '8A');
  assert.equal(t.videoId, NEXT);
  assert.equal(t.structure.partial, undefined);
  assert.ok(t.structure.outroStart > 200);
  assert.ok(ctx.api.store.has(cacheId(NEXT)), 'cached as yt-<videoId>');
  assert.ok(ctx.api.calls.some((c) => c[0] === 'put' && c[1] === `/api/analysis/yt-${NEXT}`));

  // the deck is left paused, at normal tempo with pitch correction, fader open again
  assert.deepEqual(ctx.bridge.callsOf('rate').at(-1), ['rate', 'B', 1, true]);
  assert.ok(ctx.bridge.callsOf('pause').some((c) => c[1] === 'B'));
  assert.equal(ctx.engine.decks.B.muted, false, 'deck B unmuted again');
  assert.equal(ctx.engine.decks.B.params.gain.value, 1);
  assert.equal(ctx.performer.isPlaying('A'), true, 'the live deck kept playing');

  // the performer then only cues the pre-listened video (no second load, no second ad)
  const loads = ctx.bridge.callsOf('load').length;
  await ctx.performer.load('B', t, { cue: 8 });
  assert.equal(ctx.bridge.callsOf('load').length, loads);
  assert.deepEqual(ctx.bridge.callsOf('seek').at(-1), ['seek', 'B', 8]);
});

test('analysed on the track timeline: a real 2x capture gives the real tempo (analyzeTrack, recordRate / 2)', async () => {
  // A 124 BPM track at 22.05 kHz, played at 2x without pitch correction and captured at 44.1 kHz: recorded sample i
  // is the track at 2i / 44100 = i / 22050 s, i.e. exactly the original samples.
  const original = beatTrack(124, 60, 22050);
  const clock = createFakeClock(1000);
  const bridge = createFakeBridge(clock, { videos: { [NEXT]: { duration: 60 } } });
  const engine = createCaptureEngine(clock, { sampleRate: 44100, signal: (i) => original[i] || 0 });
  const performer = createCapturePerformer({ bridge, engine, timers: clock });
  const catalog = createCaptureCatalog({ api: createFakeApi(), bridge, performer, engine, timers: clock }); // default analyzer
  const r = await settle(clock, catalog.prepare(ytTrack(NEXT, { duration: 60 })), { step: 500 });
  assert.ok(!r.error, r.error?.stack);
  assert.ok(Math.abs(r.value.bpm - 124) < 1.5, `bpm ${r.value.bpm}`);
  assert.equal(r.value.duration, 60);
  assert.equal(r.value.estimated, false);
});

test('partial pass (first 60 s + last 60 s) when the live track ends too soon; not cached', async () => {
  const ctx = setup();
  await playLive(ctx, 900 - 100); // 100 s left < 240 / 2 + 20
  const r = await settle(ctx.clock, ctx.catalog.prepare(ytTrack(NEXT)));
  assert.ok(!r.error, r.error?.stack);
  const t = r.value;
  assert.equal(ctx.engine.recordings.length, 2);
  for (const rec of ctx.engine.recordings) assert.ok(Math.abs(rec.seconds - 30) <= 0.6, `window ${rec.seconds}`);
  assert.deepEqual(ctx.bridge.callsOf('seek').filter((c) => c[1] === 'B').map((c) => c[2]), [180]);
  assert.equal(ctx.analyze.calls.length, 2);
  assert.equal(t.structure.partial, true);
  assert.equal(t.analysisPartial, true);
  assert.ok(t.structure.outroStart >= 180);
  assert.ok(t.structure.introEnd <= 60);
  assert.equal(t.bpm, 124);
  assert.equal(t.estimated, false);
  assert.equal(ctx.api.calls.filter((c) => c[0] === 'put').length, 0);
});

test('nothing playing yet: partial pass, on deck A', async () => {
  const ctx = setup();
  const r = await settle(ctx.clock, ctx.catalog.prepare(ytTrack(NEXT)));
  assert.ok(!r.error);
  assert.equal(r.value.structure.partial, true);
  assert.ok(ctx.engine.recordings.every((x) => x.deck === 'A'));
});

test('cached analyses skip the pre-listen', async () => {
  const cached = { duration: 240, bpm: 128, bpmConfidence: 0.9, beatOffset: 0.1, key: { tonic: 'C', mode: 'major', camelot: '8B', confidence: 0.7 }, energy: 0.6, danceability: 0.7, structure: { introEnd: 16, outroStart: 210, drops: [64], breakdowns: [], phraseBeats: 32 } };
  const ctx = setup({ cache: { [cacheId(NEXT)]: cached } });
  const t = await ctx.catalog.prepare(ytTrack(NEXT));
  assert.equal(t.bpm, 128);
  assert.equal(t.key, '8B');
  assert.equal(t.estimated, false);
  assert.equal(ctx.bridge.callsOf('load').length, 0);
  // and the session-local memo answers the second time without the server
  const before = ctx.api.calls.length;
  await ctx.catalog.prepare(ytTrack(NEXT));
  assert.equal(ctx.api.calls.length, before);
});

test('an ad interrupting the recording restarts that part after the ad', async () => {
  const ctx = setup();
  await playLive(ctx);
  const p = ctx.catalog.prepare(ytTrack(NEXT));
  await run(ctx.clock, 20000);
  assert.equal(ctx.engine.recordings.length, 1);
  ctx.bridge.startAd('B');
  await run(ctx.clock, 5000);
  assert.equal(ctx.engine.recordings[0].aborted, true);
  assert.equal(ctx.engine.recordings.length, 1, 'no recording during the ad');
  assert.equal(ctx.engine.decks.B.muted, true, 'the ad stays out of the mix');
  ctx.bridge.endAd('B');
  const r = await settle(ctx.clock, p);
  assert.ok(!r.error, r.error?.stack);
  assert.equal(ctx.engine.recordings.length, 2);
  assert.equal(ctx.engine.recordings[1].aborted, false);
  assert.ok(ctx.bridge.callsOf('seek').some((c) => c[1] === 'B' && c[2] === 0), 'rewound to the start');
  assert.equal(ctx.analyze.calls.length, 1);
  assert.equal(r.value.estimated, false);
});

test('an unavailable video is UNPLAYABLE; a video failing mid pre-listen too', async () => {
  const ctx = setup({ videos: { [NEXT]: { error: 'UNAVAILABLE' } } });
  await playLive(ctx);
  await assert.rejects(ctx.catalog.prepare(ytTrack(NEXT)), (e) => e.code === 'UNPLAYABLE');

  const other = 'OOOOOOOOOOO';
  const p = ctx.catalog.prepare(ytTrack(other));
  await run(ctx.clock, 3000);
  ctx.bridge.deckError('B', 'playback_error');
  const r = await settle(ctx.clock, p);
  assert.equal(r.error.code, 'UNPLAYABLE');
  assert.equal(ctx.engine.decks.B.muted, false);
});

test('silence or a failed analysis falls back to genre estimates (track stays playable)', async () => {
  const ctx = setup({ signal: () => 0 });
  await playLive(ctx);
  const r = await settle(ctx.clock, ctx.catalog.prepare(ytTrack(NEXT)));
  assert.ok(!r.error);
  assert.equal(r.value.estimated, true);
  assert.ok(ctx.logs.some(([l, m]) => l === 'warn' && /silence/.test(m)));

  const ctx2 = setup({ analyzer: createFakeAnalyzer({ fail: true }) });
  await playLive(ctx2);
  const r2 = await settle(ctx2.clock, ctx2.catalog.prepare(ytTrack(NEXT)));
  assert.ok(!r2.error);
  assert.equal(r2.value.estimated, true);
  assert.equal(ctx2.api.calls.filter((c) => c[0] === 'put').length, 0);
});

test('recorder failures fall back to genre estimates instead of rejecting the track', async () => {
  for (const code of ['RECORDER_UNAVAILABLE', 'RECORD_TIMEOUT']) {
    const ctx = setup();
    ctx.engine.decks.B.record = () => Promise.reject(Object.assign(new Error(code.toLowerCase()), { code }));
    await playLive(ctx);
    const r = await settle(ctx.clock, ctx.catalog.prepare(ytTrack(NEXT)));
    assert.ok(!r.error, `${code}: ${r.error?.message}`);
    assert.equal(r.value.estimated, true);
    assert.equal(ctx.api.calls.filter((c) => c[0] === 'put').length, 0);
  }
});

test('deck-level failures (autoplay blocked, player missing, deck busy) are setup errors, never the track', async () => {
  const ctx = setup();
  await playLive(ctx);
  ctx.bridge.failPlay = 'AUTOPLAY_BLOCKED';
  const r = await settle(ctx.clock, ctx.catalog.prepare(ytTrack(NEXT)));
  assert.equal(r.error.code, 'AUTOPLAY_BLOCKED');
  assert.ok(isSetupError(r.error), 'the session holds instead of marking the track unplayable');
  assert.match(r.error.message, /Chrome blocked playback on Deck B/);
  ctx.bridge.failPlay = null;

  ctx.bridge.load = () => Promise.reject(Object.assign(new Error('no player'), { code: 'PLAYER_NOT_FOUND' }));
  const r2 = await settle(ctx.clock, ctx.catalog.prepare(ytTrack('PPPPPPPPPPP')));
  assert.equal(r2.error.code, 'PLAYER_NOT_FOUND');
  assert.ok(isSetupError(r2.error));

  ctx.performer.claimPrelisten = () => {
    throw Object.assign(new Error('Deck B is playing'), { code: 'DECK_BUSY' });
  };
  const r3 = await settle(ctx.clock, ctx.catalog.prepare(ytTrack('RRRRRRRRRRR')));
  assert.equal(r3.error.code, 'DECK_BUSY');
  assert.ok(isSetupError(r3.error));

  const ctx2 = setup();
  await playLive(ctx2);
  ctx2.bridge.failPlay = 'PLAY_FAILED';
  const r4 = await settle(ctx2.clock, ctx2.catalog.prepare(ytTrack(NEXT)));
  assert.ok(!r4.error, 'a pre-listen that would not start keeps the track (estimates)');
  assert.equal(r4.value.estimated, true);
});

test('pausing SONARA during a pre-listen pauses the 2x tab and records the window again after the resume', async () => {
  const ctx = setup();
  await playLive(ctx);
  const p = ctx.catalog.prepare(ytTrack(NEXT));
  await run(ctx.clock, 20000);
  assert.equal(ctx.engine.recordings.length, 1);
  ctx.performer.pause();
  await run(ctx.clock, 20000);
  assert.equal(ctx.engine.recordings[0].aborted, true, 'the recording with a gap is thrown away');
  assert.equal(ctx.bridge.getState('B').playing, false, 'the pre-listening tab is paused too');
  assert.equal(ctx.engine.recordings.length, 1, 'nothing recorded while paused');
  ctx.performer.resume();
  const r = await settle(ctx.clock, p);
  assert.ok(!r.error, r.error?.stack);
  assert.equal(ctx.engine.recordings.length, 2);
  const rec = ctx.engine.recordings[1];
  assert.equal(rec.aborted, false);
  assert.ok(Math.abs(rec.seconds - (240 - 1) / 2) < 0.2, 'the whole window again, from the start');
  assert.ok(ctx.bridge.callsOf('seek').some((c) => c[1] === 'B' && c[2] === 0), 'rewound to the window start');
  assert.equal(r.value.estimated, false);
  assert.ok(ctx.api.store.has(cacheId(NEXT)));
});

test('the 2x rate must be confirmed: a dropped rate restarts the window, a rate never held gives estimates (not cached)', async () => {
  const ctx = setup();
  await playLive(ctx);
  const p = ctx.catalog.prepare(ytTrack(NEXT));
  await run(ctx.clock, 10000);
  assert.equal(ctx.engine.recordings.length, 1);
  ctx.bridge.deckError('B', 'rate_reset', { fatal: false });
  await run(ctx.clock, 500);
  assert.equal(ctx.engine.recordings[0].aborted, true, 'rate_reset interrupts the recording');
  const r = await settle(ctx.clock, p);
  assert.ok(!r.error, r.error?.stack);
  assert.equal(ctx.engine.recordings.length, 2);
  assert.equal(r.value.estimated, false);

  // A tab that keeps playing at 1x (YouTube resets the rate and it never sticks).
  const ctx2 = setup();
  await playLive(ctx2);
  const setRate = ctx2.bridge.setRate;
  ctx2.bridge.setRate = (deck, rate, opts) => (deck === 'B' && rate === 2 ? setRate(deck, 1, opts) : setRate(deck, rate, opts));
  const r2 = await settle(ctx2.clock, ctx2.catalog.prepare(ytTrack(NEXT)));
  assert.ok(!r2.error, r2.error?.stack);
  assert.equal(r2.value.estimated, true, 'falls back to the genre estimates');
  assert.equal(ctx2.engine.recordings.length, 0, 'never recorded at the wrong rate');
  assert.equal(ctx2.api.calls.filter((c) => c[0] === 'put').length, 0, 'nothing cached');
  assert.ok(ctx2.logs.some(([l, m]) => l === 'warn' && /rate/.test(m)));
});

test('defaultAnalyze runs analyzeTrack in the analysis worker when workers exist', async () => {
  const posted = [];
  const createWorker = (url) => {
    const listeners = { message: new Set(), error: new Set() };
    return {
      url,
      addEventListener: (t, fn) => listeners[t].add(fn),
      removeEventListener: (t, fn) => listeners[t].delete(fn),
      postMessage(msg, transfer) {
        posted.push({ url, msg, transfer });
        setImmediate(() => listeners.message.forEach((fn) => fn({ data: { id: msg.id, ok: true, result: { bpm: 99 } } })));
      },
      terminate() {},
    };
  };
  const samples = new Float32Array(100);
  const result = await defaultAnalyze(samples, 50, { createWorker });
  assert.deepEqual(result, { bpm: 99 });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].url, '/web/analysis-worker.js');
  assert.equal(posted[0].msg.sampleRate, 50);
  assert.equal(posted[0].transfer[0], samples.buffer, 'samples transferred, not copied');

  // A worker that can't be created: analysed on the main thread instead.
  const original = beatTrack(124, 20, 11025);
  const fallback = await defaultAnalyze(original, 11025, { createWorker: () => { throw new Error('no workers'); } });
  assert.ok(Number.isFinite(fallback.bpm));
});

test('loading the deck during a pre-listen cancels it', async () => {
  const ctx = setup();
  await playLive(ctx);
  const p = ctx.catalog.prepare(ytTrack(NEXT));
  await run(ctx.clock, 5000);
  const loaded = ctx.performer.load('B', ytTrack('QQQQQQQQQQQ'));
  const r = await settle(ctx.clock, p);
  assert.equal(r.error.code, 'ABORTED');
  await loaded;
  assert.equal(ctx.performer.track('B').videoId, 'QQQQQQQQQQQ');
  assert.equal(ctx.engine.recordings[0].aborted, true);
  assert.equal(ctx.engine.decks.B.muted, false, 'the performer reopened the deck after pausing the 2x tab');
});

test('stopping the idle deck during a pre-listen cancels it, pauses the 2x tab, then unmutes the deck', async () => {
  const ctx = setup();
  await playLive(ctx);
  const p = ctx.catalog.prepare(ytTrack(NEXT));
  await run(ctx.clock, 5000);
  assert.equal(ctx.engine.decks.B.muted, true);
  assert.equal(ctx.bridge.getState('B').playing, true, 'pre-listening at 2x');
  ctx.performer.stop('B');
  const r = await settle(ctx.clock, p);
  assert.equal(r.error.code, 'ABORTED');
  await run(ctx.clock, 500);
  assert.equal(ctx.bridge.getState('B').playing, false, 'the tab no longer plays at 2x');
  assert.equal(ctx.engine.decks.B.muted, false);
  const log = ctx.engine.log.filter((e) => e[0] === 'B' && e[1] === 'setMuted');
  assert.deepEqual(log.map((e) => e[2]), [true, false]);
  assert.equal(ctx.performer.isPlaying('A'), true, 'the live deck is untouched');
});

test('engines without a mute gate: the pre-listen closes and reopens the fader instead', async () => {
  const ctx = setup();
  delete ctx.engine.decks.B.setMuted;
  await playLive(ctx);
  const r = await settle(ctx.clock, ctx.catalog.prepare(ytTrack(NEXT)));
  assert.ok(!r.error, r.error?.stack);
  assert.equal(ctx.engine.recordings[0].gainAtStart, 0, 'fader closed while recording');
  assert.equal(ctx.engine.decks.B.params.gain.value, 1, 'fader open again');
});

test('pre-listens run one at a time', async () => {
  const ctx = setup();
  await playLive(ctx);
  const p1 = ctx.catalog.prepare(ytTrack(NEXT));
  const p2 = ctx.catalog.prepare(ytTrack('PPPPPPPPPPP'));
  await run(ctx.clock, 10000);
  assert.equal(ctx.bridge.callsOf('load').filter((c) => c[1] === 'B').length, 1);
  const r1 = await settle(ctx.clock, p1);
  const r2 = await settle(ctx.clock, p2);
  assert.ok(!r1.error && !r2.error);
  assert.equal(ctx.engine.recordings.length, 2);
  assert.ok(ctx.engine.recordings[1].startedAt >= ctx.engine.recordings[0].startedAt + 119000);
});

test('shiftAnalysis moves times onto the track timeline and folds the beat offset', () => {
  const a = { bpm: 120, beatInterval: 0.5, beatOffset: 0.25, structure: { introEnd: 10, outroStart: 50, drops: [20], breakdowns: [{ start: 30, end: 40 }], sections: [{ start: 0, end: 60, energy: 0.5 }] } };
  const s = shiftAnalysis(a, 180, 240);
  assert.equal(s.structure.introEnd, 190);
  assert.equal(s.structure.outroStart, 230);
  assert.deepEqual(s.structure.drops, [200]);
  assert.deepEqual(s.structure.breakdowns, [{ start: 210, end: 220 }]);
  assert.equal(s.beatOffset, 0.25); // 180.25 folded by 2 s bars
});

test('combinePartial agrees tempo across windows, takes the surer key, keeps intro/outro and marks partial', () => {
  const base = (bpm, conf, key, kc, s) => ({ bpm, bpmConfidence: conf, beatOffset: 0.3, key: { tonic: 'A', mode: 'minor', camelot: key, confidence: kc }, energy: 0.6, danceability: 0.7, loudness: { rmsDb: -12, peakDb: -2, lufs: -9 }, structure: s });
  const first = base(124, 0.8, '8A', 0.5, { introEnd: 16, drops: [40], breakdowns: [], phraseBeats: 32 });
  const last = base(62.1, 0.6, '9A', 0.9, { outroStart: 215, drops: [190], breakdowns: [] });
  const c = combinePartial([first, last], [{ start: 0, end: 60 }, { start: 180, end: 240 }], 240);
  assert.ok(c.bpm > 124 && c.bpm < 124.2, `bpm ${c.bpm}`);
  assert.equal(c.key.camelot, '9A');
  assert.equal(c.structure.introEnd, 16);
  assert.equal(c.structure.outroStart, 215);
  assert.deepEqual(c.structure.drops, [40, 190]);
  assert.equal(c.structure.partial, true);
  assert.equal(c.duration, 240);
  assert.equal(c.waveform, null);

  const disagree = combinePartial([base(124, 0.3, '8A', 0.5, {}), base(100, 0.9, '8A', 0.5, {})], [{ start: 0, end: 60 }, { start: 180, end: 240 }], 240);
  assert.equal(disagree.bpm, 100);
  assert.equal(disagree.structure.outroStart, 180);
});
