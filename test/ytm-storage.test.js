import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createStorageClient, MSG } from '../extension-ytm/src/storage/client.js';
import { createBridge } from '../extension-ytm/src/storage/bridge.js';
import { createAnalysisCache, cleanAnalysis, ANALYSIS_PREFIX, INDEX_KEY } from '../extension-ytm/src/catalog/analysisCache.js';

/** A window where postMessage delivers (structured-cloned, async) to every 'message' listener with source = win. */
function fakeWindow() {
  const listeners = new Set();
  const sent = [];
  const win = {
    location: { origin: 'https://music.youtube.com' },
    sent,
    addEventListener(type, fn) {
      if (type === 'message') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      listeners.delete(fn);
    },
    postMessage(data, targetOrigin) {
      sent.push({ data, targetOrigin });
      const clone = structuredClone(data);
      setTimeout(() => {
        for (const fn of [...listeners]) fn({ source: win, origin: win.location.origin, data: clone });
      }, 0);
    },
    /** Deliver a message that came from another window (e.g. an iframe). */
    deliverForeign(data) {
      for (const fn of [...listeners]) fn({ source: {}, origin: 'https://evil.example', data });
    },
  };
  return win;
}

/** Promise-based fake of `browser.storage.local` + runtime. */
function fakeExt(initial = {}) {
  const data = structuredClone(initial);
  const msgListeners = new Set();
  return {
    data,
    msgListeners,
    storage: {
      local: {
        async get(keys) {
          if (keys === null || keys === undefined) return structuredClone(data);
          const out = {};
          for (const k of [].concat(keys)) if (k in data) out[k] = structuredClone(data[k]);
          return out;
        },
        async set(items) {
          Object.assign(data, structuredClone(items));
        },
        async remove(keys) {
          for (const k of [].concat(keys)) delete data[k];
        },
      },
    },
    runtime: {
      id: 'test',
      getURL: (p) => `chrome-extension://abc/${p}`,
      getManifest: () => ({ version: '0.1.0' }),
      onMessage: { addListener: (fn) => msgListeners.add(fn), removeListener: (fn) => msgListeners.delete(fn) },
    },
  };
}

/** Old callback-style chrome.storage.local (returns undefined, calls back). */
function callbackExt(initial = {}) {
  const p = fakeExt(initial);
  const wrap = (fn) => (...args) => {
    const cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
    if (!cb) return undefined;
    fn(...args).then(cb);
    return undefined;
  };
  p.storage.local = { get: wrap(p.storage.local.get), set: wrap(p.storage.local.set), remove: wrap(p.storage.local.remove) };
  return p;
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
/** Poll until cond() is true (Windows timers tick at ~15 ms, so fixed sleeps are flaky). */
async function waitFor(cond, ms = 2000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('waitFor timed out');
    await tick(2);
  }
}

test('client ⇄ bridge: hello handshake (bridge first), mirror preload excludes analyses', async () => {
  const win = fakeWindow();
  const ext = fakeExt({ 'sonara.session': '{"a":1}', 'sonara.ytm.settings': { mood: 'house' }, 'sonara.ytm.a.abcdefghijk': { v: 1 }, 'other.key': 'x' });
  const bridge = createBridge({ win, ext });
  bridge.start(); // posts hello before the client exists
  await tick();
  const client = createStorageClient({ win });
  const info = await client.ready();
  assert.deepEqual(info, { extBase: 'chrome-extension://abc/', version: '0.1.0' });
  assert.equal(client.isReady(), true);
  assert.equal(client.get('sonara.session'), '{"a":1}');
  assert.equal(client.get('sonara.ytm.settings'), '{"mood":"house"}');
  assert.equal(client.get('sonara.ytm.a.abcdefghijk'), null);
  assert.equal(client.get('other.key'), null);
  assert.deepEqual(await client.getAsync('sonara.ytm.a.abcdefghijk'), { v: 1 });
  assert.ok(win.sent.every((m) => m.targetOrigin === 'https://music.youtube.com'));
  client.dispose();
  bridge.stop();
});

test('client sync set writes through (latest value wins), setAsync / remove round-trip', async () => {
  const win = fakeWindow();
  const ext = fakeExt();
  const client = createStorageClient({ win });
  const ready = client.ready(); // client first: it pings until the bridge answers
  await tick(20);
  createBridge({ win, ext }).start();
  await ready;
  client.set('sonara.session', 'one');
  client.set('sonara.session', 'two');
  client.set('sonara.session', 'three');
  assert.equal(client.get('sonara.session'), 'three');
  await waitFor(() => ext.data['sonara.session'] === 'three');
  assert.equal(ext.data['sonara.session'], 'three');
  await client.setAsync('sonara.ytm.taste', '{"v":1}');
  assert.equal(ext.data['sonara.ytm.taste'], '{"v":1}');
  assert.equal(client.get('sonara.ytm.taste'), '{"v":1}');
  await client.setAsync('sonara.ytm.a.zzzzzzzzzzz', { a: 1 });
  assert.equal(client.get('sonara.ytm.a.zzzzzzzzzzz'), null, 'analyses are not mirrored');
  await client.remove(['sonara.session', 'sonara.ytm.a.zzzzzzzzzzz']);
  assert.equal(ext.data['sonara.session'], undefined);
  assert.equal(ext.data['sonara.ytm.a.zzzzzzzzzzz'], undefined);
  assert.equal(client.get('sonara.session'), null);
  assert.throws(() => client.set('evil', 'x'), (e) => e.code === 'BAD_KEY');
  await assert.rejects(client.setAsync('nope', 1), (e) => e.code === 'BAD_KEY');
  client.dispose();
});

test('sync set before ready is written once the bridge connects', async () => {
  const win = fakeWindow();
  const ext = fakeExt();
  const client = createStorageClient({ win });
  client.set('sonara.early', 'v');
  assert.equal(client.get('sonara.early'), 'v');
  createBridge({ win, ext }).start();
  await waitFor(() => ext.data['sonara.early'] === 'v');
  assert.equal(ext.data['sonara.early'], 'v');
  client.dispose();
});

test('ready() rejects with NO_BRIDGE when there is no bridge, and can be retried', async () => {
  const win = fakeWindow();
  const client = createStorageClient({ win, timeoutMs: 40 });
  await assert.rejects(client.ready(), (e) => e.code === 'NO_BRIDGE');
  await assert.rejects(client.getAsync('sonara.x'), (e) => e.code === 'NO_BRIDGE');
  createBridge({ win, ext: fakeExt({ 'sonara.x': 'y' }) }).start();
  await client.ready();
  assert.equal(client.get('sonara.x'), 'y');
  client.dispose();
});

test('security: foreign-window messages, wrong secrets and forged second hellos are ignored', async () => {
  const win = fakeWindow();
  const ext = fakeExt({ 'sonara.k': 'v' });
  const bridge = createBridge({ win, ext });
  bridge.start();
  const client = createStorageClient({ win });
  await client.ready();
  // A command without the secret gets no answer and changes nothing.
  assert.equal(await bridge.handle({ sonara: 1, kind: 'cmd', id: 'x', type: MSG.SET, payload: { items: { 'sonara.k': 'hacked' } } }), null);
  assert.equal(await bridge.handle({ sonara: 1, secret: 'f'.repeat(32), kind: 'cmd', id: 'x', type: MSG.SET, payload: { items: { 'sonara.k': 'hacked' } } }), null);
  // Messages from another window are dropped by both sides.
  win.deliverForeign({ sonara: 1, secret: bridge.secret, kind: 'cmd', id: 'y', type: MSG.SET, payload: { items: { 'sonara.k': 'hacked' } } });
  await tick(10);
  assert.equal(ext.data['sonara.k'], 'v');
  // A later forged hello cannot replace the secret.
  win.postMessage({ sonara: 1, secret: 'a'.repeat(32), kind: 'evt', type: MSG.HELLO, payload: { secret: 'a'.repeat(32), extBase: 'x', version: 'evil' } }, '*');
  await tick(10);
  client.set('sonara.k', 'ok');
  await waitFor(() => ext.data['sonara.k'] === 'ok');
  assert.equal(ext.data['sonara.k'], 'ok');
  client.dispose();
  bridge.stop();
});

test('bridge refuses non-sonara keys and unstorable values; answers unknown types with an error', async () => {
  const ext = fakeExt({ 'foreign.key': 1 });
  const bridge = createBridge({ win: fakeWindow(), ext });
  const cmd = (type, payload) => bridge.handle({ sonara: 1, secret: bridge.secret, kind: 'cmd', id: 'q', type, payload });
  const r1 = await cmd(MSG.SET, { items: { 'foreign.key': 2 } });
  assert.equal(r1.ok, false);
  assert.equal(r1.code, 'BAD_KEY');
  assert.equal(ext.data['foreign.key'], 1);
  const cyclic = {};
  cyclic.self = cyclic;
  const r2 = await cmd(MSG.SET, { items: { 'sonara.c': cyclic } });
  assert.equal(r2.code, 'BAD_VALUE');
  const r3 = await cmd(MSG.REMOVE, { keys: ['foreign.key'] });
  assert.equal(r3.code, 'BAD_KEY');
  const r4 = await cmd(MSG.GET, { keys: ['foreign.key', 'sonara.none'] });
  assert.deepEqual(r4.payload, { items: {} });
  const r5 = await cmd('storage-format-disk', {});
  assert.equal(r5.ok, false);
  const r6 = await cmd(MSG.GET, { prefix: 'foreign.' });
  assert.ok(!('foreign.key' in r6.payload.items), 'prefix is forced under sonara.');
  assert.equal(r1.secret, bridge.secret);
  assert.equal(r1.kind, 'res');
  assert.equal(r1.id, 'q');
});

test('bridge works with callback-style chrome.storage and forwards toggle-panel to MAIN', async () => {
  const win = fakeWindow();
  const ext = callbackExt({ 'sonara.a': 'b' });
  const bridge = createBridge({ win, ext });
  bridge.start();
  const client = createStorageClient({ win });
  await client.ready();
  assert.equal(client.get('sonara.a'), 'b');
  await client.setAsync('sonara.c', 'd');
  assert.equal(ext.data['sonara.c'], 'd');
  let toggles = 0;
  const off = client.on(MSG.TOGGLE_PANEL, () => toggles++);
  for (const fn of ext.msgListeners) fn({ type: 'toggle-panel' }, {}, () => {});
  for (const fn of ext.msgListeners) fn({ type: 'something-else' }, {}, () => {});
  await waitFor(() => toggles > 0);
  await tick(20);
  assert.equal(toggles, 1);
  off();
  bridge.stop();
  assert.equal(ext.msgListeners.size, 0);
  client.dispose();
});

test('request timeouts reject with TIMEOUT', async () => {
  const win = fakeWindow();
  const ext = fakeExt();
  const bridge = createBridge({ win, ext });
  bridge.start();
  const client = createStorageClient({ win, timeoutMs: 60 });
  await client.ready();
  bridge.stop(); // bridge gone (e.g. extension reloaded)
  await assert.rejects(client.setAsync('sonara.z', 1), (e) => e.code === 'TIMEOUT');
  client.dispose();
});

// ------------------------------------------------------------------------------------------------------------
// Analysis cache

function memAsyncStorage(initial = {}) {
  const data = { ...initial };
  const ops = [];
  return {
    data,
    ops,
    async getAsync(k) {
      ops.push(['get', k]);
      return k in data ? structuredClone(data[k]) : null;
    },
    async setAsync(k, v) {
      ops.push(['set', k]);
      data[k] = structuredClone(v);
    },
    async remove(keys) {
      ops.push(['remove', keys]);
      for (const k of [].concat(keys)) delete data[k];
    },
  };
}

const A = (bpm = 124) => ({ duration: 200, bpm, bpmConfidence: 0.8, beatInterval: 60 / bpm, beatOffset: 0.1, key: { tonic: 'A', mode: 'minor', camelot: '8A', confidence: 0.7 }, energy: 0.7, danceability: 0.6, loudness: { rmsDb: -12, peakDb: -1, lufs: -9 }, structure: { introEnd: 8, outroStart: 180, drops: [40, NaN], breakdowns: [{ start: 100, end: 120 }], phraseBeats: 32, sections: [{ start: 0, end: 8, energy: 0.3 }] }, waveform: Array(500).fill(0.123456) });

test('cleanAnalysis validates and bounds the stored shape', () => {
  assert.equal(cleanAnalysis(null), null);
  assert.equal(cleanAnalysis({ bpm: 0, duration: 100 }), null);
  assert.equal(cleanAnalysis({ bpm: 120, duration: 0 }), null);
  const c = cleanAnalysis(A());
  assert.equal(c.waveform.length, 400);
  assert.equal(c.waveform[0], 0.123);
  assert.deepEqual(c.structure.drops, [40]);
  assert.equal(c.key.camelot, '8A');
  const partial = cleanAnalysis({ ...A(), structure: { partial: true } });
  assert.equal(partial.structure.partial, true);
  assert.equal(partial.structure.outroStart, 200);
});

test('analysis cache: put/get/has with index persistence', async () => {
  const storage = memAsyncStorage();
  let t = 1000;
  const cache = createAnalysisCache({ storage, now: () => t, timers: { setTimeout: () => 0, clearTimeout: () => {} } });
  assert.equal(cache.has('abcdefghijk'), false);
  assert.equal(await cache.get('abcdefghijk'), null);
  await cache.put('abcdefghijk', A());
  assert.equal(cache.has('abcdefghijk'), true);
  assert.equal(storage.data[ANALYSIS_PREFIX + 'abcdefghijk'].a.bpm, 124);
  assert.deepEqual(storage.data[INDEX_KEY], { v: 1, ids: { abcdefghijk: 1000 } });
  await cache.put('bad', A());
  await cache.put('zzzzzzzzzzz', { bpm: NaN });
  assert.equal(cache.size(), 1);

  // A fresh cache over the same storage loads the index and reads the entry.
  const again = createAnalysisCache({ storage, now: () => t, timers: { setTimeout: () => 0, clearTimeout: () => {} } });
  await again.load();
  assert.equal(again.has('abcdefghijk'), true);
  const got = await again.get('abcdefghijk');
  assert.equal(got.bpm, 124);
  assert.equal(got.key.camelot, '8A');
});

test('analysis cache: LRU eviction removes the least recently used entries', async () => {
  const storage = memAsyncStorage();
  let t = 0;
  const cache = createAnalysisCache({ storage, max: 3, now: () => ++t, timers: { setTimeout: () => 0, clearTimeout: () => {} } });
  const ids = ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'];
  for (const id of ids) await cache.put(id, A());
  await cache.get('aaaaaaaaaaa'); // a is now the most recent
  await cache.put('ddddddddddd', A());
  assert.equal(cache.has('bbbbbbbbbbb'), false);
  assert.equal(storage.data[ANALYSIS_PREFIX + 'bbbbbbbbbbb'], undefined);
  assert.ok(cache.has('aaaaaaaaaaa'));
  assert.ok(cache.has('ddddddddddd'));
  assert.equal(cache.size(), 3);
  await cache.clear();
  assert.equal(cache.size(), 0);
  assert.deepEqual(Object.keys(storage.data), [INDEX_KEY]);
});

test('analysis cache: corrupt entries and index are dropped, not thrown', async () => {
  const storage = memAsyncStorage({ [INDEX_KEY]: '{oops', [ANALYSIS_PREFIX + 'eeeeeeeeeee']: { v: 1, a: { bpm: 'x' } } });
  const logs = [];
  const cache = createAnalysisCache({ storage, log: (l, m) => logs.push(m) });
  await cache.load();
  assert.equal(cache.size(), 0);
  assert.equal(logs.length, 1);
  const c2 = createAnalysisCache({ storage: memAsyncStorage({ [INDEX_KEY]: { v: 1, ids: { eeeeeeeeeee: 5, 'not-an-id!': 3 } }, [ANALYSIS_PREFIX + 'eeeeeeeeeee']: { v: 1, a: { bpm: 'x' } } }), timers: { setTimeout: () => 0, clearTimeout: () => {} } });
  await c2.load();
  assert.equal(c2.size(), 1);
  assert.equal(await c2.get('eeeeeeeeeee'), null);
  assert.equal(c2.has('eeeeeeeeeee'), false);
});

test('analysis cache works end-to-end over the storage client and bridge', async () => {
  const win = fakeWindow();
  const ext = fakeExt();
  createBridge({ win, ext }).start();
  const client = createStorageClient({ win });
  await client.ready();
  const cache = createAnalysisCache({ storage: client, indexDelayMs: 1 });
  await cache.put('fffffffffff', A(128));
  assert.equal(ext.data[ANALYSIS_PREFIX + 'fffffffffff'].a.bpm, 128);
  assert.ok(ext.data[INDEX_KEY].ids.fffffffffff);
  const fresh = createAnalysisCache({ storage: client, indexDelayMs: 1 });
  assert.equal((await fresh.get('fffffffffff')).bpm, 128);
  client.dispose();
});
