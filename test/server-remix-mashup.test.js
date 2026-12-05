// Remix Studio phase 4: the 'mashup' job kind (server/remix/jobs.js) and its routes (server/api.js) with the fake
// worker: both tracks separated (stem cache), scored, aligned, rendered, analysed and registered; refusals with the
// scorer's codes; cancel; the candidates / score routes (host only) and the `auto` setting. No Python, no audio.

import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createLibrary, trackId } from '../server/library.js';
import { createRemix } from '../server/remix/index.js';
import { MASHUP_STAGES } from '../server/remix/jobs.js';
import { createServer } from '../server/index.js';
import { POP_SONG, fakeMusic, fakeRemixWorld, gate, vocalAnalysis, waitFor } from './remix-fakes.js';

const roots = [];
after(async () => { for (const r of roots) await rm(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

const FILES = ['Singer - Vocal Song.mp3', 'Producer - Beat Song.flac', 'Band - Clash.mp3'];
const VOC = trackId(FILES[0]);
const INST = trackId(FILES[1]);
const CLASH = trackId(FILES[2]);
const VOCAL_A = vocalAnalysis({ bpm: 124, offset: 0.3, meterConfidence: 0.6, ...POP_SONG });
const INST_B = vocalAnalysis({ bpm: 126, offset: 0.5, meterConfidence: 0.6, bars: 112, labels: [[0, 16, 'intro'], [16, 48, 'verse'], [48, 64, 'drop'], [96, 112, 'outro']], lufs: -10 });
const CLASH_C = { ...INST_B, key: { tonic: 'D#', mode: 'major', camelot: '5B', confidence: 0.8 } };
const quiet = () => {};

/** A fake worker_thread analyser: the vocal regions and the measured render are given. */
function fakeAnalyser(regions = VOCAL_A.vocalRegions) {
  const calls = [];
  return {
    calls,
    async vocalRegions() { calls.push('vocalRegions'); return regions.map((r) => ({ ...r })); },
    async analyse() { calls.push('analyse'); return { bpm: 126, loudness: { rmsDb: -11, peakDb: -1, lufs: -10.1 } }; },
  };
}

async function setup({ world = fakeRemixWorld(), analyser = fakeAnalyser(), analyses = { [VOC]: VOCAL_A, [INST]: INST_B, [CLASH]: CLASH_C } } = {}) {
  world.separateSeconds = 300;
  const m = await fakeMusic(FILES);
  roots.push(m.root);
  const library = createLibrary({ dataDir: m.dataDir, musicDir: m.musicDir });
  await library.init();
  await library.scan();
  for (const [id, a] of Object.entries(analyses)) {
    const { vocalRegions: _v, ...rest } = a; // the vocal regions of a source are measured on its stem
    await library.analysis.put(id, rest);
  }
  const remix = createRemix({ dataDir: m.dataDir, library, hub: { state: null }, runtime: world.runtime, jobOptions: { pollMs: 0, freemem: () => 64 * 1024 ** 3, analyser } });
  await remix.init();
  await remix.start();
  return { remix, library, world, analyser, dataDir: m.dataDir };
}

const doneJob = (remix, id) => waitFor(() => { const j = remix.jobs.get(id); return j && j.state !== 'queued' && j.state !== 'running' ? j : null; }, 15000);
const MASHUP = { kind: 'mashup', vocalTrackId: VOC, instTrackId: INST };

describe('mashup jobs', () => {
  test('separate both → arrange → render → analyse → register', async () => {
    const { remix, library, world, analyser } = await setup();
    const r = await remix.jobs.submit(MASHUP);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.job.kind, 'mashup');
    assert.deepEqual(r.job.plan, [...MASHUP_STAGES]);
    assert.equal(r.job.title, 'Vocal Song x Beat Song (Mashup)');
    const job = await doneJob(remix, r.job.id);
    assert.equal(job.state, 'done', JSON.stringify(job.error));
    assert.equal(job.percent, 100);
    assert.deepEqual(world.requests.map((q) => q.cmd), ['separate', 'separate', 'pcm', 'render', 'pcm']);
    assert.ok(world.requests[0].args.outDir.includes(VOC), 'the vocal track first');
    assert.ok(world.requests[1].args.outDir.includes(INST));
    assert.match(world.requests[2].args.input, /vocals\.flac$/);
    const render = world.requests[3].args;
    assert.equal(render.plan.kind, 'mashup');
    assert.ok(render.stemsDir.includes(INST) && render.vocalStemsDir.includes(VOC));
    const vocalClips = render.plan.clips.filter((c) => c.stem === 'vocals');
    assert.ok(vocalClips.length >= 2 && vocalClips.every((c) => Math.abs(c.rate - 126 / 124) < 1e-4));
    assert.deepEqual(analyser.calls, ['vocalRegions', 'analyse']);
    // the measured regions are stored on the vocal source
    assert.equal(library.analysis.get(VOC).vocalRegions.length, VOCAL_A.vocalRegions.length);
    assert.ok(job.summary.clips >= 2 && job.score > 0);
    // listed with both sources and their roles
    const t = library.tracks().find((x) => x.id === job.assetId);
    assert.deepEqual(t.remix.sources, [{ trackId: VOC, role: 'vocals' }, { trackId: INST, role: 'instrumental' }]);
    assert.equal(t.remix.kind, 'mashup');
    assert.equal(t.remix.status, 'ready');
    assert.ok(t.remix.score > 0);
    // the analysis is B's grid and key
    const a = library.analysis.get(job.assetId);
    assert.equal(a.bpm, 126);
    assert.equal(a.beatOffset, 0.5);
    assert.equal(a.key.camelot, '8A');
    assert.equal(a.loudness.lufs, -10.1);
    assert.ok(a.vocalRegions.length >= 2);
    const asset = remix.assets.get(job.assetId);
    assert.equal(asset.kind, 'mashup');
    assert.equal(asset.render.truePeakDb, -1.02);
    assert.equal(asset.sources[0].semitones, 0);

    // the same request again: the ready asset; another setting: cached stems and regions (no separation, no pcm)
    const again = await remix.jobs.submit(MASHUP);
    assert.equal(again.job.existing, true);
    world.requests.length = 0;
    const louder = await remix.jobs.submit({ ...MASHUP, vocalLevel: 2 });
    const j2 = await doneJob(remix, louder.job.id);
    assert.equal(j2.state, 'done', JSON.stringify(j2.error));
    assert.deepEqual(world.requests.map((q) => q.cmd), ['render', 'pcm']);
    assert.notEqual(j2.assetId, job.assetId);
  });

  test('refusals before the job: scorer codes, local tracks only', async () => {
    const { remix } = await setup();
    const clash = await remix.jobs.submit({ ...MASHUP, instTrackId: CLASH });
    assert.deepEqual([clash.status, clash.code], [409, 'key-clash']);
    const same = await remix.jobs.submit({ ...MASHUP, instTrackId: VOC });
    assert.deepEqual([same.status, same.code], [409, 'same-track']);
    assert.equal((await remix.jobs.submit({ ...MASHUP, vocalTrackId: 'yt-dQw4w9WgXcQ' })).code, 'not-local');
    assert.equal((await remix.jobs.submit({ ...MASHUP, instTrackId: undefined })).status, 400);
    assert.equal((await remix.jobs.submit({ ...MASHUP, vocalLevel: 20 })).status, 400);
  });

  test('a track without analysis is refused as not-analysed', async () => {
    const { remix } = await setup({ analyses: { [VOC]: VOCAL_A } });
    const r = await remix.jobs.submit(MASHUP);
    assert.deepEqual([r.status, r.code], [409, 'not-analysed']);
  });

  test('too little singing on the measured vocal stem fails the job with the scorer’s code', async () => {
    const { remix, world } = await setup({ analyser: fakeAnalyser([{ start: 40, end: 44 }]) });
    const r = await remix.jobs.submit(MASHUP);
    const job = await doneJob(remix, r.job.id);
    assert.equal(job.state, 'error');
    assert.equal(job.error.code, 'too-few-vocals');
    assert.ok(!world.requests.some((q) => q.cmd === 'render'));
    assert.equal(remix.assets.size, 0);
  });

  test('cancel while rendering: no asset, stems kept for next time', async () => {
    const world = fakeRemixWorld();
    world.hold.render = gate();
    const { remix } = await setup({ world });
    const r = await remix.jobs.submit(MASHUP);
    await waitFor(() => world.requests.some((q) => q.cmd === 'render'));
    assert.equal(remix.jobs.cancel(r.job.id).ok, true);
    world.hold.render.open();
    await new Promise((res) => setTimeout(res, 50));
    assert.equal(remix.jobs.get(r.job.id).state, 'cancelled');
    assert.equal(remix.assets.size, 0);
    assert.ok(world.aborted.includes('render'));
    assert.ok(await remix.stems.lookup(VOC, 'htdemucs', r.job.vocalFingerprint));
    assert.ok(await remix.stems.lookup(INST, 'htdemucs', r.job.fingerprint));
  });

  test('a mashup job that was running resumes after a restart', async () => {
    const world = fakeRemixWorld();
    world.hold.render = gate();
    const { remix, library, dataDir } = await setup({ world });
    const r = await remix.jobs.submit(MASHUP);
    await waitFor(() => world.requests.some((q) => q.cmd === 'render'));
    await remix.close();
    const world2 = fakeRemixWorld();
    world2.separateSeconds = 300;
    const again = createRemix({ dataDir, library, hub: { state: null }, runtime: world2.runtime, jobOptions: { pollMs: 0, freemem: () => 64 * 1024 ** 3, analyser: fakeAnalyser() } });
    await again.init();
    await again.start();
    const job = await doneJob(again, r.job.id);
    assert.equal(job.state, 'done', JSON.stringify(job.error));
    assert.ok(!world2.requests.some((q) => q.cmd === 'separate'), 'the stems were cached');
    world.hold.render.open();
    await again.close();
  });
});

describe('mashup routes', () => {
  let app;
  let music;
  let remoteToken;
  const host = () => ({ Authorization: `Bearer ${app.auth.hostToken}` });
  const remote = () => ({ Authorization: `Bearer ${remoteToken}` });
  const call = (method, p, { headers = {}, body } = {}) => fetch(`${app.url}${p}`, {
    method, headers: { ...headers, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  before(async () => {
    music = await fakeMusic(FILES);
    const world = fakeRemixWorld();
    world.separateSeconds = 300;
    app = await createServer({ port: 0, host: '127.0.0.1', dataDir: music.dataDir, musicDir: music.musicDir, log: quiet, remixOptions: { runtime: world.runtime, jobOptions: { pollMs: 0, freemem: () => 64 * 1024 ** 3, analyser: fakeAnalyser() } } });
    await app.ready;
    await app.library.analysis.put(VOC, { ...VOCAL_A });
    await app.library.analysis.put(INST, { ...INST_B });
    await app.library.analysis.put(CLASH, { ...CLASH_C });
    const pair = await call('POST', '/api/pair', { body: { code: app.auth.pairingCode } });
    remoteToken = (await pair.json()).token;
  });
  after(async () => {
    await app?.close();
    await rm(music.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  test('host only', async () => {
    for (const p of ['/api/remix/mashup/candidates', `/api/remix/mashup/score?vocal=${VOC}&inst=${INST}`]) {
      assert.equal((await call('GET', p)).status, 401);
      assert.equal((await call('GET', p, { headers: remote() })).status, 401);
    }
  });

  test('candidates: ranked pairs over the analysed library, one side may be fixed', async () => {
    const r = await call('GET', `/api/remix/mashup/candidates?vocal=${VOC}&limit=5`, { headers: host() });
    assert.equal(r.status, 200);
    const { candidates } = await r.json();
    assert.ok(candidates.length >= 1);
    const c = candidates[0];
    assert.deepEqual(Object.keys(c).sort(), ['inst', 'rate', 'reasons', 'score', 'semitones', 'targetBpm', 'vocal']);
    assert.equal(c.vocal.id, VOC);
    assert.equal(c.inst.id, INST, 'the key-clashing track is never offered');
    assert.deepEqual(Object.keys(c.vocal).sort(), ['artist', 'bpm', 'id', 'key', 'title']);
    assert.ok(c.reasons.every((x) => typeof x.code === 'string' && typeof x.text === 'string'));
    assert.equal((await call('GET', `/api/remix/mashup/candidates?vocal=${VOC}&inst=${INST}`, { headers: host() })).status, 400);
    assert.equal((await call('GET', '/api/remix/mashup/candidates?vocal=nope', { headers: host() })).status, 404);
    assert.equal((await call('GET', '/api/remix/mashup/candidates?limit=0', { headers: host() })).status, 400);
    const all = await call('GET', '/api/remix/mashup/candidates', { headers: host() });
    assert.equal(all.status, 200);
  });

  test('score: one pair with reasons, refusals with their code', async () => {
    const ok = await (await call('GET', `/api/remix/mashup/score?vocal=${VOC}&inst=${INST}`, { headers: host() })).json();
    assert.equal(ok.ok, true);
    assert.ok(ok.score > 0 && Math.abs(ok.rate - 126 / 124) < 1e-4 && ok.semitones === 0 && ok.targetBpm === 126);
    assert.equal(ok.refuse, undefined);
    const bad = await (await call('GET', `/api/remix/mashup/score?vocal=${VOC}&inst=${CLASH}`, { headers: host() })).json();
    assert.equal(bad.ok, false);
    assert.equal(bad.refuse, 'key-clash');
    assert.equal((await call('GET', `/api/remix/mashup/score?vocal=${VOC}`, { headers: host() })).status, 400);
  });

  test('POST /api/remix kind mashup: 202 job, 409 with the refusal code', async () => {
    const r = await call('POST', '/api/remix', { headers: host(), body: MASHUP });
    assert.equal(r.status, 202);
    assert.equal((await r.json()).job.kind, 'mashup');
    const bad = await call('POST', '/api/remix', { headers: host(), body: { ...MASHUP, instTrackId: CLASH } });
    assert.equal(bad.status, 409);
    const body = await bad.json();
    assert.equal(body.code, 'key-clash');
    assert.equal(typeof body.error, 'string');
    assert.equal((await call('POST', '/api/remix', { headers: remote(), body: MASHUP })).status, 401);
  });

  test('settings: auto level (default suggest), saved with the other remix config', async () => {
    const g = await (await call('GET', '/api/remix/settings', { headers: host() })).json();
    assert.equal(g.settings.auto, 'suggest');
    assert.equal((await call('POST', '/api/remix/settings', { headers: host(), body: { auto: 'always' } })).status, 400);
    assert.equal((await call('POST', '/api/remix/settings', { headers: host(), body: {} })).status, 400);
    const r = await call('POST', '/api/remix/settings', { headers: host(), body: { auto: 'auto' } });
    assert.equal(r.status, 200);
    const s = (await r.json()).settings;
    assert.equal(s.auto, 'auto');
    assert.equal(typeof s.stemCacheGB, 'number');
    const cfg = JSON.parse(await readFile(path.join(music.dataDir, 'config.json'), 'utf8'));
    assert.equal(cfg.remix.auto, 'auto');
    assert.equal(cfg.remix.stemCacheGB, s.stemCacheGB);
    assert.equal((await call('POST', '/api/remix/settings', { headers: remote(), body: { auto: 'off' } })).status, 401);
  });
});
