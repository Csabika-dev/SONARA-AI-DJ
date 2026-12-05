// Remix Studio HTTP routes (server/api.js) on a real test server (127.0.0.1:0) with a fake runtime (no Python):
// host-only jobs and runtime routes, rx- assets readable with any token like tracks, YouTube ids refused, the id
// patterns, delete, settings, and the feature switch.

import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { ANALYSIS_ID_RE, RX_ID_RE } from '../server/analysis-store.js';
import { createServer } from '../server/index.js';
import { trackId } from '../server/library.js';
import { SOURCE_ANALYSIS, fakeMusic, fakeRemixWorld, waitFor } from './remix-fakes.js';

const quiet = () => {};
const SONG = trackId('Artist - Song.mp3');

describe('id patterns', () => {
  test('rx- ids are analysis ids; other shapes are not', () => {
    assert.ok(RX_ID_RE.test('rx-0123456789abcdef'));
    assert.ok(ANALYSIS_ID_RE.test('rx-0123456789abcdef'));
    assert.ok(ANALYSIS_ID_RE.test('0123456789abcdef'));
    assert.ok(ANALYSIS_ID_RE.test('yt-dQw4w9WgXcQ'));
    for (const bad of ['rx-0123456789ABCDEF', 'rx-0123', 'rx-0123456789abcdef0', 'rx-../../x', 'RX-0123456789abcdef']) {
      assert.equal(ANALYSIS_ID_RE.test(bad), false, bad);
    }
  });
});

describe('remix routes', () => {
  let app;
  let music;
  let world;
  let remoteToken;
  const host = () => ({ Authorization: `Bearer ${app.auth.hostToken}` });
  const remote = () => ({ Authorization: `Bearer ${remoteToken}` });
  const call = (method, p, { headers = {}, body } = {}) => fetch(`${app.url}${p}`, {
    method, headers: { ...headers, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  before(async () => {
    music = await fakeMusic();
    world = fakeRemixWorld();
    app = await createServer({ port: 0, host: '127.0.0.1', dataDir: music.dataDir, musicDir: music.musicDir, log: quiet, remixOptions: { runtime: world.runtime, jobOptions: { pollMs: 0, freemem: () => 64 * 1024 ** 3 } } });
    await app.ready;
    await app.library.analysis.put(SONG, { ...SOURCE_ANALYSIS });
    const pair = await call('POST', '/api/pair', { body: { code: app.auth.pairingCode } });
    remoteToken = (await pair.json()).token;
    assert.ok(remoteToken);
  });
  after(async () => {
    await app?.close();
    await rm(music.root, { recursive: true, force: true });
  });

  test('runtime and jobs are host-only (a paired phone token is refused)', async () => {
    assert.equal((await call('GET', '/api/remix/runtime')).status, 401);
    assert.equal((await call('GET', '/api/remix/runtime', { headers: remote() })).status, 401);
    assert.equal((await call('GET', '/api/remix/jobs', { headers: remote() })).status, 401);
    assert.equal((await call('POST', '/api/remix', { headers: remote(), body: { trackId: SONG, preset: 'instrumental' } })).status, 401);
    assert.equal((await call('POST', '/api/remix/runtime/setup', { headers: remote(), body: {} })).status, 401);
    const r = await call('GET', '/api/remix/runtime', { headers: host() });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).runtime.installed, true);
  });

  test('YouTube ids and bad input are refused', async () => {
    const yt = await call('POST', '/api/remix', { headers: host(), body: { trackId: 'yt-dQw4w9WgXcQ', preset: 'instrumental' } });
    assert.equal(yt.status, 400);
    assert.match((await yt.json()).error, /your own music files/);
    assert.equal((await call('POST', '/api/remix', { headers: host(), body: { trackId: SONG, preset: 'nightcore' } })).status, 400);
    assert.equal((await call('POST', '/api/remix', { headers: host(), body: { trackId: 'ffffffffffffffff', preset: 'instrumental' } })).status, 404);
    assert.equal((await call('GET', '/api/remix/jobs/../../x', { headers: host() })).status, 404);
    assert.equal((await call('GET', '/api/remix/jobs/job-000000000000', { headers: host() })).status, 404);
    assert.equal((await call('GET', '/api/track/yt-dQw4w9WgXcQ', { headers: host() })).status, 404);
  });

  test('create (202) → poll → the remix streams and analyses with a phone token like any track; delete', async () => {
    const res = await call('POST', '/api/remix', { headers: host(), body: { trackId: SONG, preset: 'instrumental' } });
    assert.equal(res.status, 202);
    const { job } = await res.json();
    const done = await waitFor(async () => {
      const j = (await (await call('GET', `/api/remix/jobs/${job.id}`, { headers: host() })).json()).job;
      return j.state === 'done' ? j : null;
    });
    const id = done.assetId;
    const lib = await (await call('GET', '/api/library', { headers: remote() })).json();
    const t = lib.tracks.find((x) => x.id === id);
    assert.equal(t.provider, 'local');
    assert.equal(t.remix.kind, 'stem-edit');
    assert.equal(t.remix.status, 'ready');
    assert.equal(t.bpm, 120);
    const audio = await call('GET', `/api/track/${id}?token=${encodeURIComponent(remoteToken)}`);
    assert.equal(audio.status, 200);
    assert.equal(audio.headers.get('content-type'), 'audio/flac');
    assert.equal((await audio.arrayBuffer()).byteLength, 256);
    const range = await call('GET', `/api/track/${id}`, { headers: { ...remote(), Range: 'bytes=0-9' } });
    assert.equal(range.status, 206);
    assert.equal((await call('GET', `/api/track/${id}`)).status, 401);
    assert.equal((await call('GET', `/api/analysis/${id}`, { headers: remote() })).status, 200);
    const put = await call('PUT', `/api/analysis/${id}`, { headers: remote(), body: { ...SOURCE_ANALYSIS, duration: 30.01 } });
    assert.equal(put.status, 200);
    assert.equal((await call('PUT', '/api/analysis/rx-0000000000000000', { headers: remote(), body: SOURCE_ANALYSIS })).status, 404);
    assert.equal((await call('GET', `/api/artwork/${id}`, { headers: remote() })).status, 404);
    const assets = await (await call('GET', '/api/remix/assets', { headers: host() })).json();
    assert.equal(assets.assets.length, 1);
    assert.equal(typeof assets.usage.stems.bytes, 'number');
    assert.ok(!JSON.stringify(assets).includes(music.root), 'no absolute paths');
    assert.equal((await call('DELETE', `/api/remix/assets/${id}`, { headers: remote() })).status, 401);
    // While a set runs the remix may be on a deck or queued: deleting its file would stop the music mid-track.
    const hubState = Object.getOwnPropertyDescriptor(app.hub, 'state');
    Object.defineProperty(app.hub, 'state', { get: () => ({ running: true }), configurable: true });
    try {
      const busy = await call('DELETE', `/api/remix/assets/${id}`, { headers: host() });
      assert.equal(busy.status, 409);
      assert.match((await busy.json()).error, /after the set/);
      assert.equal((await call('GET', `/api/track/${id}`, { headers: remote() })).status, 200, 'still streamable');
    } finally {
      Object.defineProperty(app.hub, 'state', hubState);
    }
    assert.equal((await call('DELETE', `/api/remix/assets/${id}`, { headers: host() })).status, 200);
    assert.equal((await call('GET', `/api/track/${id}`, { headers: remote() })).status, 404);
    assert.equal((await call('DELETE', `/api/remix/assets/${id}`, { headers: host() })).status, 404);
  });

  test('cancel and run-now answers', async () => {
    const res = await call('POST', '/api/remix', { headers: host(), body: { trackId: SONG, preset: 'acapella' } });
    const { job } = await res.json();
    await waitFor(async () => (await (await call('GET', `/api/remix/jobs/${job.id}`, { headers: host() })).json()).job.state === 'done');
    assert.equal((await call('POST', `/api/remix/jobs/${job.id}/cancel`, { headers: host(), body: {} })).status, 409);
    assert.equal((await call('POST', `/api/remix/jobs/${job.id}/run-now`, { headers: host(), body: {} })).status, 409);
    const list = await (await call('GET', '/api/remix/jobs', { headers: host() })).json();
    assert.ok(list.jobs.some((j) => j.id === job.id));
  });

  test('runtime setup (202) and cancel', async () => {
    const r = await call('POST', '/api/remix/runtime/setup', { headers: host(), body: {} });
    assert.equal(r.status, 202);
    assert.equal((await r.json()).setup.state, 'running');
    const c = await call('POST', '/api/remix/runtime/cancel', { headers: host(), body: {} });
    assert.equal(c.status, 200);
    world.setup = { state: 'idle' };
  });

  test('stem cache size is a saved setting', async () => {
    assert.equal((await call('POST', '/api/remix/settings', { headers: host(), body: { stemCacheGB: 0 } })).status, 400);
    const r = await call('POST', '/api/remix/settings', { headers: host(), body: { stemCacheGB: 5 } });
    assert.equal(r.status, 200);
    assert.deepEqual((await r.json()).settings, { enabled: true, stemCacheGB: 5, auto: 'suggest' });
    const cfg = JSON.parse(await readFile(path.join(music.dataDir, 'config.json'), 'utf8'));
    assert.equal(cfg.remix.stemCacheGB, 5);
    assert.equal(app.remix.stems.capBytes, 5 * 1024 ** 3);
    // the automatic level (contract item 3)
    assert.equal((await call('POST', '/api/remix/settings', { headers: host(), body: { auto: 'x' } })).status, 400);
    const a = await call('POST', '/api/remix/settings', { headers: host(), body: { auto: 'auto' } });
    assert.equal(a.status, 200);
    assert.equal((await a.json()).settings.auto, 'auto');
    const cfg2 = JSON.parse(await readFile(path.join(music.dataDir, 'config.json'), 'utf8'));
    assert.equal(cfg2.remix.auto, 'auto');
    assert.equal(cfg2.remix.stemCacheGB, 5);
  });
});

describe('remix switched off', () => {
  test('config remix.enabled = false: the routes answer 404', async () => {
    const music = await fakeMusic();
    const app = await createServer({ port: 0, host: '127.0.0.1', dataDir: music.dataDir, musicDir: music.musicDir, log: quiet, remixOptions: { runtime: fakeRemixWorld().runtime, config: { enabled: false } } });
    try {
      await app.ready;
      const r = await fetch(`${app.url}/api/remix/runtime`, { headers: { Authorization: `Bearer ${app.auth.hostToken}` } });
      assert.equal(r.status, 404);
    } finally {
      await app.close();
      await rm(music.root, { recursive: true, force: true });
    }
  });
});
