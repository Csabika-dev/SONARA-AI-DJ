// Remix Studio phase 3: the 'vocal-remix' job kind through the same queue and cache (server/remix/jobs.js) with a fake
// worker: separate → arrange (vocal regions from the vocal stem, the RenderPlan) → render → analyse (the rendered
// file in the worker_thread; its grid is the remix tempo) → register. Reuse of stems and regions, refusals, cancel,
// and the HTTP route. No Python, no real audio.

import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { after, describe, test } from 'node:test';
import { createLibrary, trackId } from '../server/library.js';
import { createRemix } from '../server/remix/index.js';
import { MAX_SOURCE_SECONDS, VOCAL_REMIX_STAGES, boundedAnalysis } from '../server/remix/jobs.js';
import { createServer } from '../server/index.js';
import { SOURCE_ANALYSIS, fakeMusic, fakeRemixWorld, gate, waitFor } from './remix-fakes.js';

const roots = [];
after(async () => { for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

const SONG = trackId('Artist - Song.mp3');

async function setup({ world = fakeRemixWorld(), analysis = SOURCE_ANALYSIS } = {}) {
  const m = await fakeMusic();
  roots.push(m.root);
  const library = createLibrary({ dataDir: m.dataDir, musicDir: m.musicDir });
  await library.init();
  await library.scan();
  if (analysis) await library.analysis.put(SONG, { ...analysis });
  const remix = createRemix({ dataDir: m.dataDir, library, hub: { state: null }, runtime: world.runtime, jobOptions: { pollMs: 0, freemem: () => 64 * 1024 ** 3 } });
  await remix.init();
  await remix.start();
  return { remix, library, world };
}

const doneJob = (remix, id) => waitFor(() => { const j = remix.jobs.get(id); return j && j.state !== 'queued' && j.state !== 'running' ? j : null; }, 15000);
const VOCAL = { trackId: SONG, kind: 'vocal-remix', style: 'house' };

describe('vocal remix jobs', () => {
  test('separate → arrange → render → analyse → register; the asset’s grid is the remix tempo', async () => {
    const { remix, library, world } = await setup();
    const r = await remix.jobs.submit(VOCAL);
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.job.plan, [...VOCAL_REMIX_STAGES]);
    assert.equal(r.job.kind, 'vocal-remix');
    assert.equal(r.job.title, 'Song (House Remix)');
    const job = await doneJob(remix, r.job.id);
    assert.equal(job.state, 'done', JSON.stringify(job.error));
    assert.equal(job.percent, 100);
    assert.deepEqual(world.requests.map((q) => q.cmd), ['separate', 'pcm', 'render', 'pcm']);
    assert.match(world.requests[1].args.input, /vocals\.flac$/);
    const plan = world.requests[2].args.plan;
    assert.equal(plan.kind, 'vocal-remix');
    assert.equal(plan.bpm, 120);
    assert.ok(plan.hits.length > 50);
    assert.match(world.requests[3].args.input, new RegExp(`${job.assetId}\\.flac$`), 'the rendered file is analysed');
    // the vocal regions measured on the stem are stored on the source analysis
    assert.equal(library.analysis.get(SONG).vocalRegions.length, 2);
    // the job reports the arrangement
    assert.equal(job.summary.bpm, 120);
    assert.equal(job.summary.sections[0].section, 'intro');
    // listed like a local track, with the style
    const t = library.tracks().find((x) => x.id === job.assetId);
    assert.deepEqual(t.remix, { kind: 'vocal-remix', preset: null, style: 'house', sources: [SONG], status: 'ready' });
    assert.equal(t.bpm, 120);
    assert.equal(t.analyzed, true);
    const a = library.analysis.get(job.assetId);
    assert.equal(a.bpm, 120);
    assert.equal(a.beatInterval, 0.5);
    assert.equal(a.beatOffset, 0);
    assert.equal(a.meter.beats, 4);
    assert.ok(a.structure.introEnd >= 32, 'the beat-only intro (16 bars at least)');
    assert.equal(a.key.camelot, '8A', 'the source key (the pitch is not changed)');
    assert.ok(a.sectionLabels.some((s) => s.label === 'drop'));
    assert.ok(a.vocalRegions.length >= 1 && a.vocalRegions[0].start >= a.structure.introEnd - 2);
    const asset = remix.assets.get(job.assetId);
    assert.equal(asset.kind, 'vocal-remix');
    assert.equal(asset.analysis, 'analysed');
    assert.ok(Math.abs(asset.render.verify.analysedBpm - 120) <= 1, JSON.stringify(asset.render.verify));
    assert.equal(asset.render.truePeakDb, -1.05);
    assert.equal(asset.settings.style, 'house');
    assert.ok(asset.arrangement.length >= 3);
    assert.equal(asset.license, 'personal-use');
    // the same request again: the existing asset
    const again = await remix.jobs.submit(VOCAL);
    assert.equal(again.job.existing, true);
  });

  test('another style on the same track reuses the stems and the vocal regions (render + analyse only)', async () => {
    const { remix, world } = await setup();
    await doneJob(remix, (await remix.jobs.submit(VOCAL)).job.id);
    const b = await remix.jobs.submit({ ...VOCAL, style: 'tech-house', seed: 9, mix: { reverb: { on: false } } });
    assert.equal(b.ok, true, b.error);
    const job = await doneJob(remix, b.job.id);
    assert.equal(job.state, 'done', JSON.stringify(job.error));
    assert.deepEqual(world.requests.map((q) => q.cmd), ['separate', 'pcm', 'render', 'pcm', 'render', 'pcm']);
    const plan = world.requests[4].args.plan;
    assert.equal(plan.style, 'tech-house');
    assert.ok(plan.stretch > 1, 'tech house starts at 122 BPM');
    assert.equal(plan.mixFlags.reverb, false);
    assert.equal(job.summary.bpm, 122);
    // a stem edit and a vocal remix of the same track share the stems too
    const edit = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    assert.equal((await doneJob(remix, edit.job.id)).state, 'done');
    assert.equal(world.requests.filter((q) => q.cmd === 'separate').length, 1);
  });

  test('refusals: no grid, drifting tempo, uncertain 3/4, a style that does not fit, no vocals, bad input', async () => {
    const none = await setup({ analysis: null });
    const r1 = await none.remix.jobs.submit(VOCAL);
    assert.deepEqual([r1.status, r1.code], [409, 'needs-analysis']);
    const drift = await setup({ analysis: { ...SOURCE_ANALYSIS, drift: { detected: true, ms: 40 } } });
    assert.deepEqual([(await drift.remix.jobs.submit(VOCAL)).code], ['drift']);
    const waltz = await setup({ analysis: { ...SOURCE_ANALYSIS, meter: { beats: 3, confidence: 0.2 } } });
    assert.equal((await waltz.remix.jobs.submit(VOCAL)).code, 'meter-uncertain');
    const { remix } = await setup({ analysis: { ...SOURCE_ANALYSIS, vocalRegions: [] } });
    const r4 = await remix.jobs.submit({ ...VOCAL, style: 'drum-and-bass' });
    assert.deepEqual([r4.status, r4.code], [409, 'style-tempo']);
    assert.match(r4.error, /does not fit the track’s tempo/);
    assert.equal((await remix.jobs.submit(VOCAL)).code, 'no-vocals');
    assert.equal((await remix.jobs.submit({ ...VOCAL, style: 'polka' })).status, 400);
    assert.equal((await remix.jobs.submit({ ...VOCAL, kind: 'mashup' })).status, 400);
    assert.equal((await remix.jobs.submit({ ...VOCAL, intensity: 3 })).status, 400);
    assert.equal(remix.jobs.list().length, 0);
  });

  test('an analysis removed before the job runs fails it with the vocal-remix text (not the extended intro’s)', async () => {
    const world = fakeRemixWorld();
    world.hold.separate = gate();
    const { remix, library } = await setup({ world });
    const r = await remix.jobs.submit(VOCAL);
    assert.equal(r.ok, true, r.error);
    await waitFor(() => world.requests.some((q) => q.cmd === 'separate'));
    await library.analysis.remove(SONG);
    world.hold.separate.open();
    const job = await doneJob(remix, r.job.id);
    assert.equal(job.state, 'error');
    assert.equal(job.error.code, 'needs-analysis');
    assert.match(job.error.message, /^A vocal remix needs the track’s beat grid/);
  });

  test('a forged stored analysis can’t size the render: duration and vocal regions are bounded by the real source', async () => {
    const { remix, library, world } = await setup();
    assert.equal((await doneJob(remix, (await remix.jobs.submit(VOCAL)).job.id)).state, 'done');
    // what any paired device could PUT: a much longer track with regions spread over it (the stems are cached now,
    // so the stored regions would be reused as they are). This tagless test file takes its listed duration from the
    // analysis, so it stays under the 20-minute submit limit here; a tagged file keeps its real duration there.
    const stored = library.analysis.get(SONG);
    const spread = Array.from({ length: 400 }, (_, i) => ({ start: 40 + i * 2.9, end: 42 + i * 2.9 }));
    await library.analysis.put(SONG, { ...stored, duration: 1190, vocalRegions: [...stored.vocalRegions, ...spread] });
    const b = await remix.jobs.submit({ ...VOCAL, length: 'extended', seed: 5 });
    assert.equal(b.ok, true, b.error);
    const job = await doneJob(remix, b.job.id);
    assert.equal(job.state, 'done', JSON.stringify(job.error));
    const plan = world.requests.filter((q) => q.cmd === 'render').at(-1).args.plan;
    assert.ok(plan.duration < 400, `the plan is ${plan.duration} s for a 30 s source`);
    assert.ok(plan.clips.every((c) => c.to <= 30 + 1e-6), 'no clip past the real end');
    // the helper itself
    const b2 = boundedAnalysis({ duration: 86390, vocalRegions: [{ start: 10, end: 50 }, { start: 70, end: 80 }] }, 60);
    assert.equal(b2.duration, 60);
    assert.deepEqual(b2.vocalRegions, [{ start: 10, end: 50 }]);
    assert.equal(boundedAnalysis({ duration: 86390 }, null).duration, MAX_SOURCE_SECONDS);
    assert.deepEqual(boundedAnalysis({ duration: 20, vocalRegions: [{ start: 5, end: 25 }] }, 30).vocalRegions, [{ start: 5, end: 20 }]);
    assert.equal(boundedAnalysis(null, 30), null);
  });

  test('cancel while the vocal regions are measured: no render, no asset', async () => {
    const world = fakeRemixWorld();
    world.hold.pcm = gate();
    const { remix } = await setup({ world });
    const r = await remix.jobs.submit(VOCAL);
    await waitFor(() => remix.jobs.get(r.job.id).stage === 'arrange' && world.requests.some((q) => q.cmd === 'pcm'));
    assert.equal(remix.jobs.cancel(r.job.id).ok, true);
    world.hold.pcm.open();
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(remix.jobs.get(r.job.id).state, 'cancelled');
    assert.ok(!world.requests.some((q) => q.cmd === 'render'));
    assert.equal(remix.assets.size, 0);
  });

  test('a failing render fails the job with its code; the job can be made again', async () => {
    const world = fakeRemixWorld();
    world.fail.render = { code: 'stretch', message: 'old engine' };
    const { remix } = await setup({ world });
    const job = await doneJob(remix, (await remix.jobs.submit(VOCAL)).job.id);
    assert.equal(job.state, 'error');
    assert.equal(job.error.code, 'stretch');
    assert.match(job.error.message, /newer remix engine/);
    world.fail.render = null;
    const again = await doneJob(remix, (await remix.jobs.submit(VOCAL)).job.id);
    assert.equal(again.state, 'done');
  });
});

describe('vocal remix route', () => {
  test('POST /api/remix with kind vocal-remix → 202; refusals as 409 with a plain message', async () => {
    const music = await fakeMusic();
    roots.push(music.root);
    const world = fakeRemixWorld();
    const app = await createServer({ port: 0, host: '127.0.0.1', dataDir: music.dataDir, musicDir: music.musicDir, log: () => {}, remixOptions: { runtime: world.runtime, jobOptions: { pollMs: 0, freemem: () => 64 * 1024 ** 3 } } });
    try {
      await app.ready;
      await app.library.analysis.put(SONG, { ...SOURCE_ANALYSIS });
      const call = (body) => fetch(`${app.url}/api/remix`, { method: 'POST', headers: { Authorization: `Bearer ${app.auth.hostToken}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const bad = await call({ ...VOCAL, style: 'drum-and-bass' });
      assert.equal(bad.status, 409);
      assert.match((await bad.json()).error, /pick another style/);
      const res = await call({ ...VOCAL, intensity: 0.8, vocalLevel: 2, length: 'short', mix: { delay: { on: false } } });
      assert.equal(res.status, 202);
      const { job } = await res.json();
      assert.equal(job.kind, 'vocal-remix');
      assert.equal(job.spec.length, 'short');
      const done = await waitFor(async () => {
        const r = await fetch(`${app.url}/api/remix/jobs/${job.id}`, { headers: { Authorization: `Bearer ${app.auth.hostToken}` } });
        const j = (await r.json()).job;
        return j.state === 'done' || j.state === 'error' ? j : null;
      }, 15000);
      assert.equal(done.state, 'done', JSON.stringify(done.error));
      const lib = await (await fetch(`${app.url}/api/library`, { headers: { Authorization: `Bearer ${app.auth.hostToken}` } })).json();
      const t = lib.tracks.find((x) => x.id === done.assetId);
      assert.equal(t.remix.kind, 'vocal-remix');
      assert.equal(t.bpm, 120);
    } finally {
      await app.close();
    }
  });
});
