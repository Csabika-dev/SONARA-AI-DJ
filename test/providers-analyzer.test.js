import test from 'node:test';
import assert from 'node:assert/strict';
import { createAnalyzer, createWorkerRunner } from '../src/providers/analyzerClient.js';

const RATE = 22050;

/** OfflineAudioContext double: "decodes" every file to 2 s of stereo and renders `length` mono samples. */
function fakeOfflineContexts(log) {
  return (channels, length, sampleRate) => ({
    decodeAudioData: async (bytes) => {
      log.push(['decode', bytes.byteLength, sampleRate]);
      return { duration: 2, numberOfChannels: 2, sampleRate };
    },
    createBufferSource: () => ({ connect() {}, start() {} }),
    destination: {},
    startRendering: async () => {
      log.push(['render', channels, length, sampleRate]);
      return { getChannelData: () => new Float32Array(length).fill(0.25) };
    },
  });
}

/** Worker double. `reply(msg)` decides the response; return undefined to stay silent (hang). */
function fakeWorkers(reply) {
  const created = [];
  const create = () => {
    const listeners = { message: new Set(), error: new Set() };
    const w = {
      posted: [],
      terminated: false,
      addEventListener: (t, fn) => listeners[t].add(fn),
      removeEventListener: (t, fn) => listeners[t].delete(fn),
      postMessage(msg) {
        w.posted.push(msg);
        const res = reply(msg, w);
        if (res) setImmediate(() => listeners[res.type || 'message'].forEach((fn) => fn(res.event)));
      },
      terminate() {
        w.terminated = true;
      },
      listenerCount: () => listeners.message.size + listeners.error.size,
    };
    created.push(w);
    return w;
  };
  create.created = created;
  return create;
}

function fakeApi() {
  const calls = [];
  return {
    calls,
    raw: async (path) => {
      calls.push(['RAW', path]);
      return { arrayBuffer: async () => new ArrayBuffer(16) };
    },
    put: async (path, body) => {
      calls.push(['PUT', path, body]);
      return null;
    },
  };
}

const ok = (msg) => ({ event: { data: { id: msg.id, ok: true, result: { bpm: 120, duration: msg.samples.length / msg.sampleRate } } } });

test('analyzer: downloads, decodes, renders 22.05 kHz mono and analyses in the worker', async () => {
  const log = [];
  const api = fakeApi();
  const createWorker = fakeWorkers(ok);
  const analyzer = createAnalyzer({ api, createWorker, createOfflineContext: fakeOfflineContexts(log) });
  const result = await analyzer.analyze({ id: 'abc', title: 'x' });
  assert.deepEqual(api.calls[0], ['RAW', '/api/track/abc']);
  assert.deepEqual(log, [['decode', 16, RATE], ['render', 1, 2 * RATE, RATE]]);
  const [msg] = createWorker.created[0].posted;
  assert.equal(msg.sampleRate, RATE);
  assert.ok(msg.samples instanceof Float32Array);
  assert.equal(msg.samples.length, 2 * RATE);
  assert.deepEqual(result, { bpm: 120, duration: 2 });
  assert.equal(createWorker.created[0].listenerCount(), 0, 'listeners removed after the reply');
});

test('analyzer: worker errors reject; a timed-out worker is terminated and replaced', async () => {
  let mode = 'fail';
  const createWorker = fakeWorkers((msg) => {
    if (mode === 'fail') return { event: { data: { id: msg.id, ok: false, error: 'no beats found' } } };
    if (mode === 'crash') return { type: 'error', event: { message: 'SyntaxError in module' } };
    if (mode === 'ok') return ok(msg);
    return undefined; // hang
  });
  const analyzer = createAnalyzer({ api: fakeApi(), createWorker, createOfflineContext: fakeOfflineContexts([]), jobTimeoutMs: 30 });
  await assert.rejects(analyzer.analyze({ id: '1' }), /no beats found/);
  mode = 'hang';
  await assert.rejects(analyzer.analyze({ id: '2' }), /timed out/);
  assert.equal(createWorker.created[0].terminated, true);
  mode = 'crash';
  await assert.rejects(analyzer.analyze({ id: '3' }), /crashed: SyntaxError/);
  mode = 'ok';
  assert.equal((await analyzer.analyze({ id: '4' })).bpm, 120);
  assert.equal(createWorker.created.length, 3, 'fresh worker after each fatal failure');
});

test('analyzer: a stalled download times out, aborts the fetch and frees the queue', async () => {
  const api = fakeApi();
  let seenSignal = null;
  api.raw = (path, opts = {}) => {
    api.calls.push(['RAW', path]);
    if (path.endsWith('/stuck')) {
      seenSignal = opts.signal;
      return new Promise(() => {}); // the server never answers
    }
    return Promise.resolve({ arrayBuffer: async () => new ArrayBuffer(16) });
  };
  const analyzer = createAnalyzer({ api, createWorker: fakeWorkers(ok), createOfflineContext: fakeOfflineContexts([]), decodeTimeoutMs: 30 });
  const stuck = analyzer.analyze({ id: 'stuck', title: 'Stuck' });
  const next = analyzer.analyze({ id: 'next' });
  await assert.rejects(stuck, (e) => e.code === 'ANALYSIS_TIMEOUT' && /timed out/.test(e.message));
  assert.equal(seenSignal?.aborted, true, 'the download was aborted');
  assert.equal((await next).bpm, 120, 'the queue moved on');
});

test('createWorkerRunner: analyses samples in the worker, transferring the buffer', async () => {
  const createWorker = fakeWorkers(ok);
  const runner = createWorkerRunner({ createWorker, workerUrl: '/w.js' });
  const samples = new Float32Array(RATE);
  const result = await runner.run(samples, RATE);
  assert.deepEqual(result, { bpm: 120, duration: 1 });
  assert.equal(createWorker.created.length, 1);
  runner.dispose();
  assert.equal(createWorker.created[0].terminated, true);
  const failing = createWorkerRunner({ createWorker: () => { throw new Error('no workers here'); } });
  await assert.rejects(failing.run(new Float32Array(4), RATE), /no workers here/);
});

test('analyzer: library queue stores results, reports progress and lets foreground jobs jump ahead', async () => {
  const order = [];
  const createWorker = fakeWorkers((msg) => ok(msg));
  const api = fakeApi();
  const origRaw = api.raw;
  api.raw = (path) => {
    order.push(path.split('/').pop());
    return origRaw(path);
  };
  const analyzer = createAnalyzer({ api, createWorker, createOfflineContext: fakeOfflineContexts([]) });
  const tracks = [
    { id: 'l1', energy: 0.2 },
    { id: 'done', structure: {}, estimated: false },
    { id: 'l2', energy: 0.9 },
    { id: 'l3', energy: 0.5 },
  ];
  const progress = [];
  const lib = analyzer.analyzeLibrary(tracks, { prioritize: (t) => t.energy, onProgress: (p) => progress.push(p.done) });
  const fg = analyzer.analyze({ id: 'urgent' });
  assert.equal(analyzer.progress().active, true);
  const summary = await lib;
  await fg;
  assert.deepEqual(summary, { total: 3, done: 3, failed: 0 });
  assert.deepEqual(order, ['l2', 'urgent', 'l3', 'l1'], 'highest priority first, foreground ahead of the rest');
  assert.deepEqual(progress, [1, 2, 3]);
  assert.deepEqual(api.calls.filter((c) => c[0] === 'PUT').map((c) => c[1]), ['/api/analysis/l2', '/api/analysis/l3', '/api/analysis/l1']);
  assert.equal(analyzer.progress().active, false);
});

test('analyzer: a foreground request for a queued track shares its job; cancelLibrary drops the rest', async () => {
  const createWorker = fakeWorkers((msg) => ok(msg));
  const api = fakeApi();
  const analyzer = createAnalyzer({ api, createWorker, createOfflineContext: fakeOfflineContexts([]) });
  const lib = analyzer.analyzeLibrary([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
  const shared = analyzer.analyze({ id: 'c' });
  analyzer.cancelLibrary();
  const summary = await lib;
  assert.equal(summary.total, 3);
  assert.equal((await shared).bpm, 120, 'promoted job survives the cancel');
  const raws = api.calls.filter((c) => c[0] === 'RAW').map((c) => c[1]);
  assert.ok(!raws.includes('/api/track/b'), 'cancelled job never ran');
  analyzer.dispose();
  await assert.rejects(analyzer.analyze({ id: 'x' }), /disposed/);
});

test('analyzer: tracks analysed by an older analysis version are re-analysed lazily, after never-analysed ones', async () => {
  const order = [];
  const createWorker = fakeWorkers((msg) => ok(msg));
  const api = fakeApi();
  const origRaw = api.raw;
  api.raw = (path) => {
    order.push(path.split('/').pop());
    return origRaw(path);
  };
  const analyzer = createAnalyzer({ api, createWorker, createOfflineContext: fakeOfflineContexts([]) });
  const tracks = [
    { id: 'old', structure: {}, estimated: false, analysisVersion: 1, energy: 0.9 },
    { id: 'current', structure: {}, estimated: false, analysisVersion: 2 },
    { id: 'capture', structure: {}, estimated: false }, // no version known (capture mode): never re-analysed here
    { id: 'new', energy: 0.1 },
  ];
  const summary = await analyzer.analyzeLibrary(tracks, { prioritize: (t) => t.energy });
  assert.deepEqual(summary, { total: 2, done: 2, failed: 0 });
  assert.deepEqual(order, ['new', 'old']);
  analyzer.dispose();
});

test('analyzer: upgrades of older analyses wait while holdOutdated() says so (a set plays); new tracks do not', async () => {
  const order = [];
  const createWorker = fakeWorkers((msg) => ok(msg));
  const api = fakeApi();
  const origRaw = api.raw;
  api.raw = (path) => {
    order.push(path.split('/').pop());
    return origRaw(path);
  };
  const retries = [];
  const timers = {
    setTimeout: (fn, ms) => (ms === 15_000 ? (retries.push(fn), -1) : setTimeout(fn, ms)),
    clearTimeout: (t) => { if (t !== -1) clearTimeout(t); },
  };
  const analyzer = createAnalyzer({ api, createWorker, timers, createOfflineContext: fakeOfflineContexts([]) });
  let playing = true;
  const tracks = [
    { id: 'old', structure: {}, estimated: false, analysisVersion: 1 },
    { id: 'new' },
  ];
  const lib = analyzer.analyzeLibrary(tracks, { holdOutdated: () => playing });
  assert.equal(analyzer.progress().freshPending, 1);
  const deadline = Date.now() + 2000;
  while (!retries.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(order, ['new'], 'the never-analysed track ran; the upgrade waits');
  assert.deepEqual(analyzer.progress(), { active: true, total: 2, done: 1, failed: 0, freshPending: 0, outdatedTotal: 1, outdatedDone: 0 });
  // a foreground request is never held
  await analyzer.analyze({ id: 'urgent', structure: {}, estimated: false, analysisVersion: 1 });
  assert.deepEqual(order, ['new', 'urgent']);
  playing = false;
  retries.shift()();
  assert.deepEqual(await lib, { total: 2, done: 2, failed: 0 });
  assert.deepEqual(order, ['new', 'urgent', 'old']);
  analyzer.dispose();
});
