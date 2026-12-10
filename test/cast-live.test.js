// Casting the live mix: the WebM relay (late listeners join at a Cluster), the server's cast routes end to end, and
// the encoder that feeds them.
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { CLUSTER_ID, MAX_HEADER_BYTES, createLiveRelay, findCluster } from '../src/cast/webmLive.js';
import { castBlocker, createCastEncoder, CAST_MIME } from '../src/cast/castEncoder.js';
import { createServer } from '../server/index.js';

const HEADER = Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4);
const cluster = (n) => Uint8Array.of(...CLUSTER_ID, n, n, n);
const cat = (...parts) => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
};
const collect = () => {
  const got = [];
  return { got, write: (b) => got.push(...b), bytes: () => Uint8Array.from(got) };
};

describe('live WebM relay', () => {
  test('findCluster finds the Cluster id, also from an offset', () => {
    const b = cat(HEADER, cluster(1), cluster(2));
    assert.equal(findCluster(b), HEADER.length);
    assert.equal(findCluster(b, HEADER.length + 1), HEADER.length + 7);
    assert.equal(findCluster(HEADER), -1);
  });

  test('an early listener gets the whole stream; a late one gets header + whole Clusters only', () => {
    const relay = createLiveRelay();
    const early = collect();
    relay.subscribe(early.write);
    relay.push(cat(HEADER, cluster(1).subarray(0, 2)));
    relay.push(cat(cluster(1).subarray(2), cluster(2).subarray(0, 5)));
    const late = collect();
    relay.subscribe(late.write);
    assert.deepEqual(late.bytes(), HEADER, 'the header is sent at once');
    relay.push(cat(cluster(2).subarray(5), cluster(3)));
    assert.deepEqual(early.bytes(), cat(HEADER, cluster(1), cluster(2), cluster(3)));
    assert.deepEqual(late.bytes(), cat(HEADER, cluster(3)), 'joins at the next Cluster, never mid-Cluster');
  });

  test('a Cluster id split across two pushes is still found for a late listener', () => {
    const relay = createLiveRelay();
    relay.push(cat(HEADER, cluster(1)));
    const late = collect();
    relay.subscribe(late.write);
    const c2 = cluster(2);
    relay.push(cat(Uint8Array.of(9, 9), c2.subarray(0, 2)));
    relay.push(c2.subarray(2));
    assert.deepEqual(late.bytes(), cat(HEADER, c2));
  });

  test('end() closes every listener; a throwing listener is dropped without hurting others', () => {
    const relay = createLiveRelay();
    let ended = 0;
    relay.subscribe(() => { throw new Error('gone'); });
    const ok = collect();
    relay.subscribe(ok.write, () => { ended += 1; });
    relay.push(cat(HEADER, cluster(1)));
    assert.equal(relay.listeners(), 1);
    assert.deepEqual(ok.bytes(), cat(HEADER, cluster(1)));
    relay.end();
    assert.equal(ended, 1);
    assert.equal(relay.listeners(), 0);
  });

  test('a stream with no Cluster is refused instead of buffering forever', () => {
    const relay = createLiveRelay();
    assert.throws(() => relay.push(new Uint8Array(MAX_HEADER_BYTES + 1)), /not live WebM/);
  });
});

describe('cast encoder', () => {
  class FakeRecorder {
    static isTypeSupported(t) { return t === CAST_MIME; }
    constructor(stream, opts) { this.stream = stream; this.opts = opts; this.state = 'inactive'; FakeRecorder.last = this; }
    start(slice) { this.slice = slice; this.state = 'recording'; }
    stop() { this.state = 'inactive'; }
  }
  const blob = (bytes) => ({ size: bytes.length, arrayBuffer: async () => Uint8Array.from(bytes).buffer });
  const fakeEngine = () => {
    const e = { released: 0, masterRecordStream: () => ({ stream: 'S', release: () => { e.released += 1; } }) };
    return e;
  };

  test('castBlocker explains what stops a cast', () => {
    const engine = fakeEngine();
    assert.equal(castBlocker({ provider: 'youtube', running: true, engine, MediaRecorderImpl: FakeRecorder }), 'youtube');
    assert.equal(castBlocker({ provider: 'local', running: true, engine: null, MediaRecorderImpl: FakeRecorder }), 'no-engine');
    assert.equal(castBlocker({ provider: 'local', running: true, engine }), 'no-recorder');
    assert.equal(castBlocker({ provider: 'local', running: false, engine, MediaRecorderImpl: FakeRecorder }), 'not-running');
    assert.equal(castBlocker({ provider: 'local', running: true, engine, MediaRecorderImpl: FakeRecorder }), null);
  });

  test('encodes the master tap as WebM/Opus slices and hands the bytes on in order', async () => {
    const engine = fakeEngine();
    const chunks = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    const enc = createCastEncoder({
      engine, MediaRecorderImpl: FakeRecorder,
      onChunk: async (b) => { if (!chunks.length) await gate; chunks.push([...b]); },
    });
    enc.start();
    const rec = FakeRecorder.last;
    assert.equal(rec.stream, 'S');
    assert.equal(rec.opts.mimeType, CAST_MIME);
    assert.equal(rec.slice, 250);
    rec.ondataavailable({ data: blob([1]) });
    rec.ondataavailable({ data: blob([2]) });
    rec.ondataavailable({ data: { size: 0 } });
    release();
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(chunks, [[1], [2]], 'never overlapping, never reordered');
    enc.stop();
    assert.equal(engine.released, 1, 'the tap is released');
    assert.equal(enc.active(), false);
  });

  test('a failing upload stops the encoder and reports once', async () => {
    const engine = fakeEngine();
    const errors = [];
    const enc = createCastEncoder({
      engine, MediaRecorderImpl: FakeRecorder,
      onChunk: async () => { throw new Error('server gone'); }, onError: (e) => errors.push(e.message),
    });
    enc.start();
    FakeRecorder.last.ondataavailable({ data: blob([1]) });
    FakeRecorder.last.ondataavailable?.({ data: blob([2]) });
    await new Promise((r) => setTimeout(r, 5));
    assert.deepEqual(errors, ['server gone']);
    assert.equal(enc.active(), false);
    assert.equal(engine.released, 1);
  });
});

describe('server cast routes', () => {
  let app;
  let dir;
  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'sonara-cast-'));
    app = await createServer({ port: 0, host: '127.0.0.1', dataDir: dir, musicDir: dir, log: () => {} });
  });
  after(async () => {
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  });

  function req(method, p, { headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: app.port, method, path: p, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* not JSON */ }
          resolve({ status: res.statusCode, json });
        });
      });
      r.on('error', reject);
      r.end(body);
    });
  }
  const host = () => ({ Authorization: `Bearer ${app.auth.hostToken}` });

  test('start, chunk and stop need the host token', async () => {
    for (const p of ['/api/cast/start', '/api/cast/chunk', '/api/cast/stop']) {
      assert.equal((await req('POST', p)).status, 401, p);
    }
  });

  test('the stream needs its own random token and dies with the cast', async () => {
    assert.equal((await req('GET', '/api/cast/live.webm?t=nope')).status, 404);
    const start = await req('POST', '/api/cast/start', { headers: host() });
    assert.equal(start.status, 200);
    assert.match(start.json.token, /^[0-9a-f]{32}$/);
    assert.ok(Array.isArray(start.json.urls));
    for (const u of start.json.urls) assert.ok(u.endsWith(`/api/cast/live.webm?t=${start.json.token}`));
    assert.equal((await req('GET', '/api/cast/live.webm?t=0123')).status, 404, 'a wrong token gets nothing');

    // The page uploads the header and a first Cluster; a player joins; more Clusters follow.
    const up = (bytes) => req('POST', '/api/cast/chunk', { headers: { ...host(), 'Content-Type': 'application/octet-stream' }, body: Buffer.from(bytes) });
    assert.equal((await up(cat(HEADER, cluster(1)))).status, 200);
    const received = [];
    const player = await new Promise((resolve, reject) => {
      const r = http.get({ host: '127.0.0.1', port: app.port, path: `/api/cast/live.webm?t=${start.json.token}` }, (res) => {
        res.on('data', (c) => received.push(...c));
        resolve({ res, ended: new Promise((done) => res.on('end', done)) });
      });
      r.on('error', reject);
    });
    assert.equal(player.res.statusCode, 200);
    assert.equal(player.res.headers['content-type'], 'audio/webm');
    const second = await up(cluster(2));
    assert.equal(second.json.listeners, 1);
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(Uint8Array.from(received), cat(HEADER, cluster(2)), 'header, then whole Clusters');

    assert.equal((await req('POST', '/api/cast/stop', { headers: host() })).status, 200);
    await player.ended;
    assert.equal((await req('GET', `/api/cast/live.webm?t=${start.json.token}`)).status, 404);
    assert.equal((await up(cluster(3))).status, 409, 'no cast running');
  });
});
