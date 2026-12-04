// Capture mode "listening ahead": captureCatalog.onProgress events during a pre-listen (CONTRACTS §6).
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createCaptureCatalog, cacheId } from '../src/providers/captureCatalog.js';
import { createCapturePerformer } from '../src/providers/capturePerformer.js';
import {
  createFakeClock, flush, createFakeBridge, createCaptureEngine, createFakeAnalyzer, createFakeApi, settle,
} from './providers-capture-fakes.js';

const LIVE = 'LLLLLLLLLLL';
const NEXT = 'NNNNNNNNNNN';
const OTHER = 'OOOOOOOOOOO';

function setup({ cache = {}, analyzer } = {}) {
  const clock = createFakeClock(1000);
  const bridge = createFakeBridge(clock, { videos: { [LIVE]: { duration: 900 } } });
  const engine = createCaptureEngine(clock, { sampleRate: 100 });
  const performer = createCapturePerformer({ bridge, engine, timers: clock });
  const api = createFakeApi({ cache });
  const catalog = createCaptureCatalog({ api, bridge, performer, engine, analyze: analyzer || createFakeAnalyzer(), timers: clock });
  const events = [];
  const off = catalog.onProgress((e) => events.push(e));
  return { clock, bridge, engine, performer, api, catalog, events, off };
}

const ytTrack = (id, extra = {}) => ({ id, videoId: id, provider: 'youtube', title: `T ${id[0]}`, artist: 'A', duration: 240, genres: ['techno'], ...extra });

async function playLive(ctx, cue = 0) {
  await ctx.performer.load('A', ytTrack(LIVE, { duration: 900 }), { cue });
  ctx.performer.play('A');
  await flush(5);
}

test('a full pre-listen reports queued → loading → recording (rising) → analysing → done', async () => {
  const ctx = setup();
  await playLive(ctx);
  const r = await settle(ctx.clock, ctx.catalog.prepare(ytTrack(NEXT)));
  assert.ok(!r.error, r.error?.stack);

  const phases = ctx.events.map((e) => e.phase);
  assert.equal(phases[0], 'queued');
  assert.equal(phases[1], 'loading');
  assert.ok(phases.includes('recording'));
  assert.ok(phases.indexOf('analysing') > phases.lastIndexOf('recording'));
  assert.equal(phases.at(-1), 'done');
  assert.ok(ctx.events.every((e) => e.videoId === NEXT));

  const recording = ctx.events.filter((e) => e.phase === 'recording').map((e) => e.fraction);
  assert.ok(recording.length > 10, `recording progress reported in steps (${recording.length})`);
  for (let i = 1; i < recording.length; i++) assert.ok(recording[i] >= recording[i - 1], 'progress only rises within a window');
  assert.ok(recording[0] >= 0.05 && recording[0] < 0.1);
  assert.ok(recording.at(-1) > 0.85 && recording.at(-1) <= 0.9, `ends near 90 % (${recording.at(-1)})`);
  assert.ok(ctx.events.every((e) => e.fraction >= 0 && e.fraction <= 1));
  // whole-percent steps only: no two consecutive events with the same phase and percent
  for (let i = 1; i < ctx.events.length; i++) {
    const a = ctx.events[i - 1];
    const b = ctx.events[i];
    assert.ok(a.phase !== b.phase || Math.floor(a.fraction * 100) !== Math.floor(b.fraction * 100));
  }
  assert.equal(ctx.catalog.progress(), null, 'progress() is cleared after the pre-listen');
});

test('a partial pass spreads progress over both windows', async () => {
  const ctx = setup();
  await playLive(ctx, 900 - 100);
  const r = await settle(ctx.clock, ctx.catalog.prepare(ytTrack(NEXT)));
  assert.ok(!r.error, r.error?.stack);
  assert.equal(r.value.analysisPartial, true);
  const recording = ctx.events.filter((e) => e.phase === 'recording').map((e) => e.fraction);
  const mid = recording.filter((f) => f > 0.4 && f < 0.55);
  assert.ok(mid.length > 0, 'progress passes the half-way mark between the windows');
  assert.ok(recording.at(-1) > 0.85);
  const analysing = ctx.events.filter((e) => e.phase === 'analysing').map((e) => e.fraction);
  assert.ok(analysing.length >= 2, 'each analysed window moves the analysing share');
});

test('cached analyses emit nothing; unsubscribe stops events; listener errors never break the pre-listen', async () => {
  const cached = { [cacheId(OTHER)]: { duration: 200, bpm: 128, key: { camelot: '9A' }, structure: { outroStart: 180 } } };
  const ctx = setup({ cache: cached });
  await playLive(ctx);
  await settle(ctx.clock, ctx.catalog.prepare(ytTrack(OTHER)));
  assert.equal(ctx.events.length, 0);

  ctx.off();
  ctx.catalog.onProgress(() => { throw new Error('broken view'); });
  const r = await settle(ctx.clock, ctx.catalog.prepare(ytTrack(NEXT)));
  assert.ok(!r.error, r.error?.stack);
  assert.equal(r.value.bpm, 124);
  assert.equal(ctx.events.length, 0, 'the unsubscribed listener heard nothing');
  assert.equal(typeof ctx.catalog.onProgress(null), 'function', 'a bad listener gets a no-op unsubscribe');
});

test('a pre-listen that falls back to estimates still ends with done', async () => {
  const ctx = setup({ analyzer: createFakeAnalyzer({ fail: true }) });
  await playLive(ctx);
  const r = await settle(ctx.clock, ctx.catalog.prepare(ytTrack(NEXT)));
  assert.ok(!r.error, r.error?.stack);
  assert.equal(r.value.estimated, true);
  assert.equal(ctx.events.at(-1).phase, 'done');
});
