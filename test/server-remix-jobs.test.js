// Remix Studio job queue (server/remix/jobs.js + assets.js) with a fake worker: lifecycle, cancel at any stage, a
// stale run that cannot overwrite, recovery after a crash, busy → 409 answers, CPU deferral during a set, refusals.
// No Python, no real audio.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { createLibrary, trackId } from '../server/library.js';
import { createRemix } from '../server/remix/index.js';
import { MAX_QUEUED } from '../server/remix/jobs.js';
import { FAKE_VOCAL_REGIONS, SOURCE_ANALYSIS, fakeMusic, fakeRemixWorld, gate, waitFor } from './remix-fakes.js';

const roots = [];
after(async () => { for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

const SONG = trackId('Artist - Song.mp3');
const OTHER = trackId('Other - Track.flac');

async function setup({ world = fakeRemixWorld(), hub = { state: null }, analysed = true, dataDir: reuse = null, music = null } = {}) {
  const m = music || (await fakeMusic());
  if (!music) roots.push(m.root);
  const dataDir = reuse || m.dataDir;
  const library = createLibrary({ dataDir, musicDir: m.musicDir });
  await library.init();
  await library.scan();
  if (analysed) await library.analysis.put(SONG, { ...SOURCE_ANALYSIS });
  const remix = createRemix({ dataDir, library, hub, runtime: world.runtime, jobOptions: { pollMs: 0, freemem: () => 64 * 1024 ** 3 } });
  await remix.init();
  await remix.start();
  return { remix, library, world, hub, dataDir, music: m };
}

const doneJob = (remix, id) => waitFor(() => { const j = remix.jobs.get(id); return j && j.state !== 'queued' && j.state !== 'running' ? j : null; });

describe('remix jobs: lifecycle', () => {
  test('instrumental: separate → render → analyse → register; listed, streamable, analysis inherited', async () => {
    const { remix, library, world } = await setup();
    const r = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    assert.equal(r.ok, true);
    assert.match(r.job.assetId, /^rx-[0-9a-f]{16}$/);
    assert.equal(r.job.title, 'Song (Instrumental)');
    const job = await doneJob(remix, r.job.id);
    assert.equal(job.state, 'done', JSON.stringify(job.error));
    assert.equal(job.percent, 100);
    assert.equal(job.device, 'cuda');
    // analysis v2: the vocal stem is decoded (pcm) for the vocal regions
    assert.deepEqual(world.requests.map((q) => q.cmd), ['separate', 'render', 'pcm']);
    const render = world.requests[1].args;
    assert.deepEqual(render.plan.stems, ['drums', 'bass', 'other']);
    assert.ok(!JSON.stringify(job).includes(path.sep === '\\' ? ':\\' : '/tmp/'), 'no absolute paths in the job');
    // listed in the library like a local track, with the remix field and the source's analysis
    const t = library.tracks().find((x) => x.id === job.assetId);
    assert.equal(t.provider, 'local');
    assert.deepEqual(t.remix, { kind: 'stem-edit', preset: 'instrumental', sources: [SONG], status: 'ready' });
    assert.equal(t.bpm, 120);
    assert.equal(t.key, '8A');
    assert.equal(t.analyzed, true);
    assert.equal(library.getFile(job.assetId).mime, 'audio/flac');
    const a = library.analysis.get(job.assetId);
    assert.equal(a.duration, 30.01);
    assert.deepEqual(a.structure.drops, SOURCE_ANALYSIS.structure.drops);
    assert.equal(remix.assets.get(job.assetId).analysis, 'inherited');
    assert.equal(remix.assets.get(job.assetId).license, 'personal-use');
    // the same request again: the existing asset, nothing re-run
    const again = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    assert.equal(again.job.state, 'done');
    assert.equal(again.job.existing, true);
    assert.equal(world.requests.length, 3);
  });

  test('a second edit of the same track reuses the cached stems (no second separation)', async () => {
    const { remix, world } = await setup();
    const a = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    await doneJob(remix, a.job.id);
    const b = await remix.jobs.submit({ trackId: SONG, preset: 'rebalance', gains: { vocals: 6 } });
    const job = await doneJob(remix, b.job.id);
    assert.equal(job.state, 'done');
    assert.deepEqual(world.requests.map((q) => q.cmd), ['separate', 'render', 'pcm', 'render'], 'vocal regions measured once');
  });

  test('extended intro: the analysis is shifted onto the new grid', async () => {
    const { remix, library } = await setup();
    const r = await remix.jobs.submit({ trackId: SONG, preset: 'extended-intro', introBars: 8 });
    const job = await doneJob(remix, r.job.id);
    assert.equal(job.state, 'done');
    const a = library.analysis.get(job.assetId);
    assert.equal(a.beatOffset, 0);
    assert.equal(a.structure.drops[0], 8.25 + 15.75);
  });

  test('an unanalysed source is analysed on the server (worker_thread, PCM from the sidecar); the edit inherits it', async () => {
    const { remix, library, world, dataDir } = await setup({ analysed: false });
    const ext = await remix.jobs.submit({ trackId: SONG, preset: 'extended-intro' });
    assert.deepEqual([ext.ok, ext.status, ext.code], [false, 409, 'needs-analysis'], 'the grid is needed before rendering');
    const r = await remix.jobs.submit({ trackId: SONG, preset: 'acapella' });
    const job = await doneJob(remix, r.job.id);
    assert.equal(job.state, 'done', JSON.stringify(job.error));
    assert.deepEqual(world.requests.map((q) => q.cmd), ['separate', 'render', 'pcm', 'pcm']);
    assert.match(world.requests[2].args.input, /vocals\.flac$/);
    assert.equal(world.requests[2].args.sampleRate, 22050);
    const source = library.analysis.get(SONG);
    assert.equal(source.version, 2);
    assert.ok(Math.abs(source.bpm - 120) <= 1, `bpm ${source.bpm}`);
    assert.equal(source.meter.beats, 4);
    assert.ok(Array.isArray(source.sectionLabels));
    assert.equal(source.vocalRegions.length, FAKE_VOCAL_REGIONS.length, JSON.stringify(source.vocalRegions));
    const asset = library.analysis.get(job.assetId);
    assert.deepEqual(asset.vocalRegions, source.vocalRegions, 'an acapella keeps the vocal regions');
    assert.equal(remix.assets.get(job.assetId).analysis, 'analysed');
    assert.equal(library.getTrack(SONG).analyzed, true);
    // the decoded audio is not kept
    assert.equal(existsSync(path.join(dataDir, 'remix', 'pcm', `${job.id}-vocals.f32`)), false);
    assert.equal(existsSync(path.join(dataDir, 'remix', 'pcm', `${job.id}-source.f32`)), false);
    // now that the track has a grid, the extended intro is possible
    assert.equal((await remix.jobs.submit({ trackId: SONG, preset: 'extended-intro' })).ok, true);
  });

  test('vocal regions are stored on the source analysis and on the asset; an instrumental has none', async () => {
    const { remix, library } = await setup();
    const r = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    const job = await doneJob(remix, r.job.id);
    assert.equal(job.state, 'done');
    const source = library.analysis.get(SONG);
    assert.equal(source.bpm, SOURCE_ANALYSIS.bpm, 'the stored analysis is kept, only the regions are added');
    assert.equal(source.vocalRegions.length, 2);
    for (const [i, ref] of FAKE_VOCAL_REGIONS.entries()) {
      assert.ok(Math.abs(source.vocalRegions[i].start - ref.start) < 0.3 && Math.abs(source.vocalRegions[i].end - ref.end) < 0.4, JSON.stringify(source.vocalRegions));
    }
    assert.deepEqual(library.analysis.get(job.assetId).vocalRegions, []);
    assert.deepEqual(remix.assets.get(job.assetId).vocalRegions, []);
    assert.deepEqual(library.getTrack(SONG).vocalRegions, source.vocalRegions, 'library tracks carry the regions');
  });

  test('a failing analysis never fails the edit', async () => {
    const world = fakeRemixWorld();
    world.fail.pcm = { code: 'decode', message: 'no' };
    const { remix, library } = await setup({ world, analysed: false });
    const r = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    const job = await doneJob(remix, r.job.id);
    assert.equal(job.state, 'done');
    assert.equal(library.analysis.get(job.assetId), null);
    assert.equal(remix.assets.get(job.assetId).analysis, 'pending');
  });

  test('cancel during the analyse stage stops the decode', async () => {
    const world = fakeRemixWorld();
    world.hold.pcm = gate();
    const { remix, library } = await setup({ world });
    const r = await remix.jobs.submit({ trackId: SONG, preset: 'acapella' });
    await waitFor(() => world.requests.some((q) => q.cmd === 'pcm'));
    assert.equal(remix.jobs.cancel(r.job.id).ok, true);
    assert.deepEqual(world.aborted, ['pcm']);
    world.hold.pcm.open();
    assert.equal(library.analysis.get(r.job.assetId), null);
    assert.equal(library.analysis.get(SONG).vocalRegions, undefined);
  });

  test('FIFO, one at a time', async () => {
    const world = fakeRemixWorld();
    world.hold.separate = gate();
    const { remix } = await setup({ world });
    const a = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    const b = await remix.jobs.submit({ trackId: OTHER, preset: 'acapella' });
    await waitFor(() => remix.jobs.get(a.job.id).state === 'running');
    assert.equal(remix.jobs.get(b.job.id).state, 'queued');
    world.hold.separate.open();
    assert.equal((await doneJob(remix, a.job.id)).state, 'done');
    assert.equal((await doneJob(remix, b.job.id)).state, 'done');
    assert.deepEqual(remix.jobs.list().map((j) => j.id), [b.job.id, a.job.id], 'newest first');
  });
});

describe('remix jobs: cancel, stale runs, failures', () => {
  test('cancel while separating kills the request; the run cannot finish afterwards; the next job starts', async () => {
    const world = fakeRemixWorld();
    world.hold.separate = gate();
    const { remix, library } = await setup({ world });
    const a = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    const b = await remix.jobs.submit({ trackId: SONG, preset: 'acapella' });
    await waitFor(() => world.requests.length === 1);
    const c = remix.jobs.cancel(a.job.id);
    assert.equal(c.ok, true);
    assert.equal(c.job.state, 'cancelled');
    assert.deepEqual(world.aborted, ['separate']);
    world.hold.separate.open();
    world.hold.separate = null;
    await doneJob(remix, b.job.id);
    assert.equal(remix.jobs.get(a.job.id).state, 'cancelled', 'the stale run never overwrote the cancel');
    assert.equal(library.getTrack(a.job.assetId), null, 'nothing registered for the cancelled job');
    assert.equal(remix.jobs.cancel(a.job.id).status, 409);
    assert.equal(remix.jobs.cancel('job-000000000000').status, 404);
  });

  test('cancel while rendering, and cancel of a queued job', async () => {
    const world = fakeRemixWorld();
    world.hold.render = gate();
    const { remix } = await setup({ world });
    const a = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    const b = await remix.jobs.submit({ trackId: OTHER, preset: 'instrumental' });
    await waitFor(() => remix.jobs.get(a.job.id).stage === 'render' && world.requests.some((q) => q.cmd === 'render'));
    assert.equal(remix.jobs.cancel(b.job.id).job.state, 'cancelled');
    assert.equal(remix.jobs.cancel(a.job.id).job.state, 'cancelled');
    assert.deepEqual(world.aborted, ['render']);
    assert.equal(remix.assets.size, 0);
  });

  test('worker errors map to plain messages; low memory refuses before separating', async () => {
    const world = fakeRemixWorld();
    world.fail.separate = { code: 'low-vram', message: 'C:\\Users\\someone\\x.py CUDA out of memory' };
    const { remix } = await setup({ world });
    const a = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    const job = await doneJob(remix, a.job.id);
    assert.equal(job.state, 'error');
    assert.equal(job.error.code, 'low-vram');
    assert.match(job.error.message, /graphics memory/);
    assert.doesNotMatch(job.error.message, /Users/);

    const lowRam = await setup({ jobOptions: {} });
    const remix2 = createRemix({ dataDir: lowRam.dataDir + '-2', library: lowRam.library, runtime: fakeRemixWorld().runtime, jobOptions: { pollMs: 0, freemem: () => 1024 } });
    await remix2.init();
    await remix2.start();
    const b = await remix2.jobs.submit({ trackId: OTHER, preset: 'instrumental' });
    const j2 = await doneJob(remix2, b.job.id);
    assert.equal(j2.error.code, 'low-memory');
    await remix2.close(); // its last job-file write must finish before the folder goes
    await rm(lowRam.dataDir + '-2', { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  test('a source file edited after the request fails the job instead of using old stems', async () => {
    const world = fakeRemixWorld();
    world.hold.separate = gate();
    const { remix, music } = await setup({ world });
    const blocker = await remix.jobs.submit({ trackId: OTHER, preset: 'instrumental' });
    const a = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    await writeFile(path.join(music.musicDir, 'Artist - Song.mp3'), Buffer.alloc(4096, 1));
    world.hold.separate.open();
    await doneJob(remix, blocker.job.id);
    const job = await doneJob(remix, a.job.id);
    assert.equal(job.error.code, 'source-changed');
  });
});

describe('remix jobs: refusals and busy', () => {
  test('YouTube ids, remixes, unknown tracks, bad presets, missing runtime, full queue', async () => {
    const world = fakeRemixWorld();
    world.hold.separate = gate();
    const { remix } = await setup({ world });
    const r = (body) => remix.jobs.submit(body);
    assert.deepEqual(await r({ trackId: 'yt-dQw4w9WgXcQ', preset: 'instrumental' }).then((x) => [x.status, x.code]), [400, 'not-local']);
    assert.deepEqual(await r({ trackId: 'rx-0123456789abcdef', preset: 'instrumental' }).then((x) => [x.status, x.code]), [400, 'not-local']);
    assert.equal((await r({ trackId: '0000000000000000', preset: 'instrumental' })).status, 404);
    assert.equal((await r({ trackId: '../../etc/passwd', preset: 'instrumental' })).status, 404);
    assert.equal((await r({ trackId: SONG, preset: 'karaoke' })).status, 400);
    assert.equal((await r({ preset: 'instrumental' })).status, 400);
    // Fill the queue: the first runs (held), MAX_QUEUED wait, one more is refused with 409.
    const presets = ['instrumental', 'acapella'];
    let n = 0;
    for (let v = -60; n < MAX_QUEUED + 1; v += 0.5) {
      const x = await r({ trackId: SONG, preset: 'rebalance', gains: { vocals: v } });
      assert.equal(x.ok, true);
      n += 1;
    }
    const full = await r({ trackId: SONG, preset: presets[0] });
    assert.deepEqual([full.status, full.code], [409, 'busy']);
    world.ready = false;
  });

  test('no runtime → 409 not-installed', async () => {
    const { remix } = await setup({ world: fakeRemixWorld({ ready: false }) });
    const x = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    assert.deepEqual([x.status, x.code], [409, 'not-installed']);
  });
});

describe('remix jobs: never disturbing a set', () => {
  test('GPU: runs during a set at below-normal priority', async () => {
    const hub = { state: { running: true } };
    const { remix, world } = await setup({ hub });
    const a = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    assert.equal((await doneJob(remix, a.job.id)).state, 'done');
    assert.equal(world.priorities[0], 'below-normal');
  });

  test('CPU: waits while a set plays, until "Run now" or the set stops', async () => {
    const hub = { state: { running: true } };
    const world = fakeRemixWorld({ device: 'cpu' });
    const { remix } = await setup({ hub, world });
    const a = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    const b = await remix.jobs.submit({ trackId: OTHER, preset: 'instrumental' });
    remix.jobs.pump();
    assert.equal(remix.jobs.get(a.job.id).state, 'queued');
    assert.equal(remix.jobs.get(a.job.id).waiting, 'set-running');
    assert.equal(world.requests.length, 0);
    assert.equal(remix.jobs.runNow(a.job.id).ok, true);
    assert.equal((await doneJob(remix, a.job.id)).state, 'done');
    remix.jobs.pump();
    assert.equal(remix.jobs.get(b.job.id).waiting, 'set-running', 'Run now was for that job only');
    hub.state = { running: false };
    remix.jobs.pump();
    assert.equal((await doneJob(remix, b.job.id)).state, 'done');
    assert.equal(remix.jobs.runNow(b.job.id).status, 409);
  });
});

describe('remix jobs: recovery after a crash', () => {
  test('a job running when the server died goes back to the queue and finishes; cached stages are skipped', async () => {
    const world = fakeRemixWorld();
    world.hold.render = gate();
    const first = await setup({ world });
    const a = await first.remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    await waitFor(() => first.remix.jobs.get(a.job.id).stage === 'render');
    await first.remix.close(); // "crash": the run stops, the saved queue still says running
    const saved = JSON.parse(await readFile(path.join(first.dataDir, 'remix', 'jobs.json'), 'utf8'));
    assert.equal(saved.jobs[0].state, 'running');

    const world2 = fakeRemixWorld();
    const second = await setup({ world: world2, dataDir: first.dataDir, music: first.music });
    const job = await doneJob(second.remix, a.job.id);
    assert.equal(job.state, 'done');
    assert.deepEqual(world2.requests.map((q) => q.cmd), ['render', 'pcm'], 'the stems were cached: no second separation');
    assert.ok(second.library.getTrack(job.assetId));
  });

  test('saved remixes are listed again after a restart; a changed source marks them stale; delete removes all', async () => {
    const first = await setup();
    const a = await first.remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    const job = await doneJob(first.remix, a.job.id);
    await first.remix.close();
    await writeFile(path.join(first.music.musicDir, 'Artist - Song.mp3'), Buffer.alloc(5000, 4));
    const second = await setup({ dataDir: first.dataDir, music: first.music });
    const t = second.library.getTrack(job.assetId);
    assert.equal(t.remix.status, 'stale');
    assert.equal(second.remix.assets.get(job.assetId).status, 'stale');
    assert.equal(await second.remix.assets.remove(job.assetId), true);
    assert.equal(second.library.getTrack(job.assetId), null);
    assert.equal(second.library.analysis.get(job.assetId), null);
    assert.ok(!existsSync(second.remix.assets.fileFor(job.assetId)));
  });
});

describe('remix jobs: review fixes', () => {
  test('a job submitted before the queue starts never loses the saved queue, and nothing runs twice', async () => {
    const world = fakeRemixWorld();
    world.hold.separate = gate();
    const first = await setup({ world });
    const a = await first.remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    const b = await first.remix.jobs.submit({ trackId: OTHER, preset: 'instrumental' });
    await waitFor(() => first.remix.jobs.get(a.job.id).state === 'running');
    await first.remix.close();

    // Session 2: the routes are live and the library is listed, but start() (after the stale check) has not run yet.
    const world2 = fakeRemixWorld();
    const library = createLibrary({ dataDir: first.dataDir, musicDir: first.music.musicDir });
    await library.init();
    await library.scan();
    const remix = createRemix({ dataDir: first.dataDir, library, hub: { state: null }, runtime: world2.runtime, jobOptions: { pollMs: 0, freemem: () => 64 * 1024 ** 3 } });
    await remix.init();
    const c = await remix.jobs.submit({ trackId: SONG, preset: 'acapella' });
    assert.equal(c.ok, true);
    assert.deepEqual(remix.jobs.list().map((j) => j.id).sort(), [a.job.id, b.job.id, c.job.id].sort(), 'the saved jobs are kept');
    assert.equal(remix.jobs.get(a.job.id).state, 'queued', 'the interrupted job goes back to the queue');
    assert.equal(world2.requests.length, 0, 'nothing runs before start()');
    const saved = JSON.parse(await readFile(path.join(first.dataDir, 'remix', 'jobs.json'), 'utf8'));
    assert.equal(saved.jobs.length, 3, 'the saved queue on disk was not overwritten by the new job');
    await remix.start();
    for (const id of [a.job.id, b.job.id, c.job.id]) assert.equal((await doneJob(remix, id)).state, 'done');
    assert.equal(world2.requests.filter((q) => q.cmd === 'render').length, 3, 'each job rendered once');
    assert.equal(new Set(remix.jobs.list().map((j) => j.id)).size, 3);
    await remix.close();
  });

  test('cancel while the analysis is being stored: no orphan analysis, no asset', async () => {
    const { remix, library } = await setup();
    const held = gate();
    const put = library.analysis.put;
    let entered = false;
    let stored = false;
    library.analysis.put = async (id, a) => {
      if (!id.startsWith('rx-')) return put(id, a);
      entered = true;
      await held.promise;
      const out = await put(id, a);
      stored = true;
      return out;
    };
    const r = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    await waitFor(() => entered);
    assert.equal(remix.jobs.cancel(r.job.id).job.state, 'cancelled');
    held.open();
    await waitFor(() => stored);
    await waitFor(() => library.analysis.get(r.job.assetId) === null);
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(remix.jobs.get(r.job.id).state, 'cancelled');
    assert.equal(library.analysis.get(r.job.assetId), null, 'the analysis was rolled back');
    assert.equal(remix.assets.get(r.job.assetId), null);
    library.analysis.put = put;
  });

  test('a browser analysis stored while the vocals are analysed is kept; the regions are added to it', async () => {
    const world = fakeRemixWorld();
    world.hold.pcm = gate();
    const { remix, library } = await setup({ world });
    const r = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    await waitFor(() => world.requests.some((q) => q.cmd === 'pcm'));
    // the browser PUTs a fresh analysis of the source meanwhile (e.g. the version upgrade of the library)
    await library.analysis.put(SONG, { ...SOURCE_ANALYSIS, bpm: SOURCE_ANALYSIS.bpm + 2 });
    world.hold.pcm.open();
    const job = await doneJob(remix, r.job.id);
    assert.equal(job.state, 'done', JSON.stringify(job.error));
    const source = library.analysis.get(SONG);
    assert.equal(source.bpm, SOURCE_ANALYSIS.bpm + 2, 'the newer analysis is not overwritten by the stale snapshot');
    assert.equal(source.vocalRegions.length, FAKE_VOCAL_REGIONS.length);
    assert.equal(library.analysis.get(job.assetId).bpm, SOURCE_ANALYSIS.bpm + 2, 'the edit inherits the newer analysis');
  });

  test('an analysis store error never fails the edit (the edit analysis stays pending)', async () => {
    const { remix, library } = await setup();
    const put = library.analysis.put;
    library.analysis.put = async () => { throw new Error('disk full'); };
    const r = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    const job = await doneJob(remix, r.job.id);
    library.analysis.put = put;
    assert.equal(job.state, 'done', JSON.stringify(job.error));
    assert.equal(remix.assets.get(job.assetId).analysis, 'pending');
    assert.equal(library.analysis.get(job.assetId), null);
  });

  test('decoded audio is cleaned up: the partial file of a cancelled decode, and files of earlier jobs', async () => {
    const world = fakeRemixWorld();
    world.hold.pcm = gate();
    const { remix, dataDir } = await setup({ world });
    const pcmDir = path.join(dataDir, 'remix', 'pcm');
    await mkdir(pcmDir, { recursive: true });
    const stale = path.join(pcmDir, 'rj-earlier-source.f32.part');
    await writeFile(stale, Buffer.alloc(16));
    const r = await remix.jobs.submit({ trackId: SONG, preset: 'acapella' });
    await waitFor(() => world.requests.some((q) => q.cmd === 'pcm'));
    assert.equal(existsSync(stale), false, 'a file left by an earlier job is removed when the analysis starts');
    const part = `${world.requests.find((q) => q.cmd === 'pcm').args.output}.part`;
    await writeFile(part, Buffer.alloc(16)); // the sidecar was writing when it was killed
    assert.equal(remix.jobs.cancel(r.job.id).ok, true);
    await waitFor(() => !existsSync(part));
    world.hold.pcm.open();
  });

  test('cancel while registering: the asset is not left listed', async () => {
    const { remix, library } = await setup();
    const held = gate();
    const put = remix.assets.put;
    let entered = false;
    let stored = false;
    remix.assets.put = async (asset) => { entered = true; await held.promise; const a = await put(asset); stored = true; return a; };
    const r = await remix.jobs.submit({ trackId: SONG, preset: 'acapella' });
    await waitFor(() => entered);
    assert.equal(remix.jobs.cancel(r.job.id).job.state, 'cancelled');
    held.open();
    await waitFor(() => stored);
    await waitFor(() => !existsSync(remix.assets.fileFor(r.job.assetId)));
    assert.equal(remix.assets.get(r.job.assetId), null);
    assert.equal(remix.jobs.get(r.job.id).state, 'cancelled');
    assert.equal(library.getTrack(r.job.assetId), null, 'not in the library');
    assert.ok(!existsSync(remix.assets.fileFor(r.job.assetId)));
    remix.assets.put = put;
  });

  test('the worker is asked for the device the setup tested (no silent CPU fallback) and the length limit', async () => {
    const world = fakeRemixWorld({ device: 'cpu' });
    const { remix } = await setup({ world });
    const r = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    await doneJob(remix, r.job.id);
    const sep = world.requests.find((q) => q.cmd === 'separate');
    assert.equal(sep.args.device, 'cpu');
    assert.equal(sep.args.maxSeconds, 20 * 60);
    const gpu = fakeRemixWorld({ device: 'cuda' });
    gpu.fail.separate = { code: 'too-long', message: 'The track is 120 minutes long (the limit is 20)' };
    const g = await setup({ world: gpu });
    const j = await doneJob(g.remix, (await g.remix.jobs.submit({ trackId: OTHER, preset: 'instrumental' })).job.id);
    assert.equal(gpu.requests[0].args.device, 'cuda');
    assert.equal(j.error.code, 'too-long');
    assert.match(j.error.message, /longer than 20 minutes/);
  });

  test('a rescan (new music folder, edited source) marks remixes stale while the server runs', async () => {
    const { remix, library, music } = await setup();
    const r = await remix.jobs.submit({ trackId: SONG, preset: 'instrumental' });
    const job = await doneJob(remix, r.job.id);
    assert.equal(remix.assets.get(job.assetId).status, 'ready');
    await writeFile(path.join(music.musicDir, 'Artist - Song.mp3'), Buffer.alloc(3000, 7));
    await library.scan();
    await waitFor(() => remix.assets.get(job.assetId).status === 'stale');
    assert.equal(library.getTrack(job.assetId).remix.status, 'stale');
    await remix.close();
    await library.scan(); // after close: no listener left
  });
});
