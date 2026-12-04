// One-click free AI (docs/FREE-AI.md 2.6): finding Ollama, starting it with a fake spawn, and downloading a model
// from a fake Ollama HTTP server. Nothing here starts a real Ollama or downloads anything.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { after, before, describe, test } from 'node:test';
import { createApi } from '../server/api.js';
import {
  RECOMMENDED_MODEL, SELECTING_STATUS, applyPullLine, createOllamaSetup, findOllama, hasUsableModel, idlePull, ollamaCandidates,
  serveHost, spawnErrorText,
} from '../server/ollama-setup.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(15);
  }
}

/** A fake Ollama: /api/tags lists `models`; /api/pull streams `pullLines` (one every `lineDelayMs`). */
function createFakeOllama() {
  const state = {
    models: [],
    pullLines: null,
    pullStatus: 200,
    lineDelayMs: 5,
    holdAfter: Infinity, // stop sending after this many lines (keeps the request open)
    pullBodies: [],
    pullAborted: 0,
    down: false, // true: every request is dropped, as if nothing listened
  };
  const server = http.createServer(async (req, res) => {
    if (state.down) { req.socket.destroy(); return; }
    if (req.method === 'GET' && req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: state.models.map((name) => ({ name, details: { parameter_size: '3.1B' } })) }));
      return;
    }
    if (req.method === 'POST' && req.url === '/api/pull') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      state.pullBodies.push(JSON.parse(Buffer.concat(chunks).toString()));
      if (state.pullStatus !== 200) {
        res.writeHead(state.pullStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'pull model manifest: file does not exist' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      let closed = false;
      res.on('close', () => { if (!res.writableEnded) { closed = true; state.pullAborted++; } });
      const lines = state.pullLines || [];
      for (let i = 0; i < lines.length; i++) {
        if (closed) return;
        if (i >= state.holdAfter) return; // never ends: the client must cancel or stall out
        // Split a line across two writes to exercise the line buffer.
        const text = `${JSON.stringify(lines[i])}\n`;
        res.write(text.slice(0, 7));
        await sleep(1);
        res.write(text.slice(7));
        await sleep(state.lineDelayMs);
      }
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return {
    state,
    server,
    async listen() {
      await new Promise((r) => server.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${server.address().port}`;
    },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

const PULL_OK = [
  { status: 'pulling manifest' },
  { status: 'pulling aaa', digest: 'sha256:aaa', total: 1000, completed: 0 },
  { status: 'pulling aaa', digest: 'sha256:aaa', total: 1000, completed: 500 },
  { status: 'pulling bbb', digest: 'sha256:bbb', total: 1000, completed: 1000 },
  { status: 'pulling aaa', digest: 'sha256:aaa', total: 1000, completed: 1000 },
  { status: 'verifying sha256 digest' },
  { status: 'writing manifest' },
  { status: 'success' },
];

/** A fake child_process.spawn: records calls, optionally "starts" the fake server or emits an error. */
function fakeSpawn({ onSpawn = () => {}, error = null } = {}) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.unrefCalled = false;
    child.unref = () => { child.unrefCalled = true; };
    calls.push({ cmd, args, opts, child });
    if (error) setTimeout(() => child.emit('error', error), 5);
    else onSpawn();
    return child;
  };
  fn.calls = calls;
  return fn;
}

describe('finding Ollama', () => {
  test('Windows: PATH entries, then the per-user installer location', () => {
    const list = ollamaCandidates({
      platform: 'win32',
      env: { PATH: 'C:\\Tools;"C:\\Quoted Dir";relative\\dir', LOCALAPPDATA: 'C:\\Fake\\AppData\\Local', ProgramFiles: 'C:\\Program Files' },
      homedir: 'C:\\Fake',
    });
    assert.deepEqual(list, [
      'C:\\Tools\\ollama.exe',
      'C:\\Quoted Dir\\ollama.exe',
      'C:\\Fake\\AppData\\Local\\Programs\\Ollama\\ollama.exe',
      'C:\\Program Files\\Ollama\\ollama.exe',
    ]);
  });

  test('macOS and Linux default locations', () => {
    const mac = ollamaCandidates({ platform: 'darwin', env: { PATH: '/usr/bin' }, homedir: '/fakehome' });
    assert.equal(mac[0], '/usr/bin/ollama');
    assert.ok(mac.includes('/Applications/Ollama.app/Contents/Resources/ollama'));
    assert.ok(mac.includes('/opt/homebrew/bin/ollama'));
    const linux = ollamaCandidates({ platform: 'linux', env: { PATH: '' }, homedir: '/fakehome' });
    assert.deepEqual(linux, ['/usr/local/bin/ollama', '/usr/bin/ollama', '/bin/ollama', '/fakehome/.local/bin/ollama']);
  });

  test('findOllama returns the first existing candidate, or null', async () => {
    const env = { PATH: 'C:\\Tools', LOCALAPPDATA: 'C:\\Fake\\AppData\\Local' };
    const target = 'C:\\Fake\\AppData\\Local\\Programs\\Ollama\\ollama.exe';
    assert.equal(await findOllama({ platform: 'win32', env, homedir: 'C:\\Fake', isFile: async (f) => f === target }), target);
    assert.equal(await findOllama({ platform: 'win32', env, homedir: 'C:\\Fake', isFile: async () => false }), null);
  });

  test('serveHost keeps Ollama on loopback', () => {
    assert.equal(serveHost('http://127.0.0.1:11434'), '127.0.0.1:11434');
    assert.equal(serveHost('http://localhost:9999'), '127.0.0.1:9999');
    assert.equal(serveHost('http://[::1]:11434'), '[::1]:11434');
    assert.equal(serveHost('http://0.0.0.0:11434'), '127.0.0.1:11434'); // not loopback: the default
    assert.equal(serveHost('http://127.0.0.1'), '127.0.0.1:11434');
  });

  test('hasUsableModel ignores embedding and cloud models', () => {
    assert.equal(hasUsableModel({ running: true, models: [] }), false);
    assert.equal(hasUsableModel({ running: true, models: [{ id: 'nomic-embed-text' }] }), false);
    assert.equal(hasUsableModel({ running: true, models: [{ id: 'gpt-oss:120b-cloud', cloud: true }] }), false);
    assert.equal(hasUsableModel({ running: true, models: [{ id: 'qwen2.5:3b' }] }), true);
    assert.equal(hasUsableModel({ running: false, models: [{ id: 'qwen2.5:3b' }] }), false);
  });
});

describe('pull progress', () => {
  test('sums layers into one percentage and finishes on success', () => {
    const layers = new Map();
    let s = { ...idlePull(), state: 'running', model: 'qwen2.5:3b' };
    for (const line of PULL_OK.slice(0, 3)) s = applyPullLine(s, layers, line);
    assert.equal(s.percent, 50);
    s = applyPullLine(s, layers, PULL_OK[3]);
    assert.equal(s.total, 2000);
    assert.equal(s.percent, 75);
    for (const line of PULL_OK.slice(4)) s = applyPullLine(s, layers, line);
    assert.equal(s.state, 'done');
    assert.equal(s.percent, 100);
  });

  test('an error line fails the pull; junk is ignored', () => {
    const layers = new Map();
    let s = { ...idlePull(), state: 'running' };
    s = applyPullLine(s, layers, null);
    assert.equal(s.state, 'running');
    s = applyPullLine(s, layers, { error: 'pull model manifest: file does not exist' });
    assert.equal(s.state, 'error');
    assert.match(s.error, /does not exist/);
  });
});

describe('starting Ollama (fake spawn)', () => {
  let fake;
  let url;
  before(async () => { fake = createFakeOllama(); });
  after(async () => fake.close());

  test('already running: nothing is spawned', async () => {
    url = await fake.listen();
    const spawnImpl = fakeSpawn();
    const setup = createOllamaSetup({ getUrl: () => url, spawnImpl, findBinary: async () => '/opt/fake/ollama' });
    const r = await setup.start();
    assert.deepEqual(r, { ok: true, already: true });
    assert.equal(spawnImpl.calls.length, 0);
  });

  test('not running: spawns `ollama serve` detached on loopback and waits until it answers', async () => {
    let up = false;
    const fetchImpl = async (u, init) => {
      if (!up) throw new TypeError('fetch failed');
      return fetch(u, init);
    };
    const spawnImpl = fakeSpawn({ onSpawn: () => setTimeout(() => { up = true; }, 30) });
    const port = new URL(url).port;
    const setup = createOllamaSetup({
      getUrl: () => `http://localhost:${port}/`, fetchImpl, spawnImpl, findBinary: async () => '/opt/fake/ollama', pollMs: 10, env: { KEEP: '1' },
    });
    const [a, b] = await Promise.all([setup.start(), setup.start()]); // a double click spawns once
    assert.deepEqual(a, { ok: true });
    assert.equal(a, b);
    assert.equal(spawnImpl.calls.length, 1);
    const { cmd, args, opts, child } = spawnImpl.calls[0];
    assert.equal(cmd, '/opt/fake/ollama');
    assert.deepEqual(args, ['serve']);
    assert.equal(opts.detached, true);
    assert.equal(opts.stdio, 'ignore');
    assert.equal(opts.windowsHide, true);
    assert.equal(opts.env.OLLAMA_HOST, `127.0.0.1:${port}`);
    assert.equal(opts.env.KEEP, '1');
    assert.equal(child.unrefCalled, true);
  });

  test('not installed: a clear error and no spawn', async () => {
    const spawnImpl = fakeSpawn();
    const setup = createOllamaSetup({
      getUrl: () => 'http://127.0.0.1:9', fetchImpl: async () => { throw new TypeError('fetch failed'); }, spawnImpl, findBinary: async () => null,
    });
    const r = await setup.start();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'not-installed');
    assert.equal(spawnImpl.calls.length, 0);
    const info = await setup.info({ running: false, models: [], error: 'not running' });
    assert.equal(info.installed, false);
    assert.equal(info.downloadUrl, 'https://ollama.com/download');
    assert.match(info.startError, /not installed/);
  });

  test('spawn error and timeout are reported', async () => {
    const down = async () => { throw new TypeError('fetch failed'); };
    const failing = createOllamaSetup({
      getUrl: () => 'http://127.0.0.1:9', fetchImpl: down, findBinary: async () => '/opt/fake/ollama', pollMs: 10,
      spawnImpl: fakeSpawn({ error: Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }) }),
    });
    const r1 = await failing.start();
    assert.equal(r1.code, 'spawn');
    assert.match(r1.error, /EACCES/);
    // Node's spawn error message carries the absolute binary path (and so the account name): never passed on.
    const secretPath = 'C:\\Users\\someone\\AppData\\Local\\Programs\\Ollama\\ollama.exe';
    const logged = [];
    const leaky = createOllamaSetup({
      getUrl: () => 'http://127.0.0.1:9', fetchImpl: down, findBinary: async () => secretPath, pollMs: 10,
      log: (level, msg) => logged.push(msg),
      spawnImpl: fakeSpawn({ error: Object.assign(new Error(`spawn ${secretPath} EPERM`), { code: 'EPERM' }) }),
    });
    const r3 = await leaky.start();
    assert.equal(r3.code, 'spawn');
    assert.equal(r3.error, 'Could not start Ollama (EPERM)');
    const info = await leaky.info({ running: false, models: [], error: 'not running' });
    for (const text of [r3.error, info.startError, ...logged, JSON.stringify(info)]) {
      assert.ok(!/someone|AppData/.test(text), `no path in: ${text}`);
    }
    const throwing = createOllamaSetup({
      getUrl: () => 'http://127.0.0.1:9', fetchImpl: down, findBinary: async () => '/home/someone/.local/bin/ollama',
      spawnImpl: () => { throw Object.assign(new Error('spawn /home/someone/.local/bin/ollama EACCES'), { code: 'EACCES' }); },
    });
    const r4 = await throwing.start();
    assert.equal(r4.error, 'Could not start Ollama (EACCES)');
    assert.equal(spawnErrorText(new Error('spawn /home/someone/x')), 'Could not start Ollama');
    assert.equal(spawnErrorText({ code: '/home/someone' }), 'Could not start Ollama');
    const slow = createOllamaSetup({
      getUrl: () => 'http://127.0.0.1:9', fetchImpl: down, findBinary: async () => '/opt/fake/ollama', pollMs: 10, startWaitMs: 60, spawnImpl: fakeSpawn(),
    });
    const r2 = await slow.start();
    assert.equal(r2.code, 'timeout');
  });

  test('a non-loopback URL is refused before anything runs', async () => {
    const spawnImpl = fakeSpawn();
    const setup = createOllamaSetup({ getUrl: () => 'http://192.168.1.5:11434', spawnImpl, findBinary: async () => '/opt/fake/ollama' });
    assert.equal((await setup.start()).code, 'bad-url');
    assert.equal(setup.pull({}).code, 'bad-url');
    assert.equal(spawnImpl.calls.length, 0);
  });
});

describe('downloading a model (fake Ollama server)', () => {
  let fake;
  let url;
  before(async () => { fake = createFakeOllama(); url = await fake.listen(); });
  after(async () => fake.close());

  test('streams progress, finishes and reports the model ready', async () => {
    fake.state.pullLines = PULL_OK;
    fake.state.holdAfter = Infinity;
    const ready = [];
    const setup = createOllamaSetup({ getUrl: () => url, onModelReady: async (m) => ready.push(m) });
    const r = setup.pull({});
    assert.equal(r.ok, true);
    assert.equal(r.pull.state, 'running');
    assert.equal(r.pull.model, RECOMMENDED_MODEL.name);
    assert.equal(setup.pull({}).code, 'busy');
    const seen = new Set();
    await waitFor(() => { const p = setup.pullState(); if (p.percent != null) seen.add(p.percent); return p.state === 'done'; });
    assert.deepEqual(fake.state.pullBodies.at(-1), { model: 'qwen2.5:3b', stream: true });
    assert.deepEqual(ready, ['qwen2.5:3b']);
    assert.equal(setup.pullState().percent, 100);
    assert.ok([...seen].some((p) => p > 0 && p < 100), `saw intermediate progress: ${[...seen]}`);
  });

  test("'done' is only reported after the model is selected and saved", async () => {
    fake.state.pullLines = PULL_OK;
    fake.state.holdAfter = Infinity;
    let selected = false;
    let release;
    const gate = new Promise((r) => { release = r; });
    const setup = createOllamaSetup({ getUrl: () => url, onModelReady: async () => { await gate; selected = true; } });
    setup.pull({});
    await waitFor(() => setup.pullState().status === SELECTING_STATUS);
    const mid = setup.pullState();
    assert.equal(mid.state, 'running');
    assert.equal(mid.percent, 100);
    // Nothing left to cancel while the model is selected.
    assert.equal(setup.cancelPull().state, 'running');
    await sleep(40);
    assert.equal(setup.pullState().state, 'running');
    release();
    await waitFor(() => setup.pullState().state === 'done');
    assert.equal(selected, true);
    assert.equal(setup.pullState().status, 'success');
  });

  test('only the recommended models can be pulled', () => {
    const setup = createOllamaSetup({ getUrl: () => url });
    assert.equal(setup.pull({ model: 'some/other:70b' }).code, 'bad-model');
    assert.equal(setup.pullState().state, 'idle');
  });

  test('an error line from Ollama and an HTTP error are reported', async () => {
    fake.state.pullLines = [{ status: 'pulling manifest' }, { error: 'max retries exceeded: connection reset' }];
    const ready = [];
    const setup = createOllamaSetup({ getUrl: () => url, onModelReady: async (m) => ready.push(m) });
    setup.pull({ model: 'llama3.2:3b' });
    await waitFor(() => setup.pullState().state === 'error');
    assert.match(setup.pullState().error, /max retries/);
    assert.equal(ready.length, 0);

    fake.state.pullStatus = 500;
    setup.pull({});
    await waitFor(() => setup.pullState().state === 'error' && /HTTP 500/.test(setup.pullState().error));
    fake.state.pullStatus = 200;
  });

  test('a stream that ends without success is an error', async () => {
    fake.state.pullLines = PULL_OK.slice(0, 3);
    const setup = createOllamaSetup({ getUrl: () => url });
    setup.pull({});
    await waitFor(() => setup.pullState().state === 'error');
    assert.match(setup.pullState().error, /stopped before it finished/);
  });

  test('cancel aborts the request to Ollama', async () => {
    fake.state.pullLines = PULL_OK;
    fake.state.holdAfter = 3;
    const abortedBefore = fake.state.pullAborted;
    const ready = [];
    const setup = createOllamaSetup({ getUrl: () => url, onModelReady: async (m) => ready.push(m) });
    setup.pull({});
    await waitFor(() => setup.pullState().percent === 50);
    const p = setup.cancelPull();
    assert.equal(p.state, 'cancelled');
    await waitFor(() => fake.state.pullAborted > abortedBefore);
    await sleep(30);
    assert.equal(setup.pullState().state, 'cancelled');
    assert.equal(ready.length, 0);
    fake.state.holdAfter = Infinity;
  });

  test('a stalled download times out', async () => {
    fake.state.pullLines = PULL_OK;
    fake.state.holdAfter = 2;
    const setup = createOllamaSetup({ getUrl: () => url, stallMs: 80 });
    setup.pull({});
    await waitFor(() => setup.pullState().state === 'error');
    assert.match(setup.pullState().error, /sent nothing/);
    fake.state.holdAfter = Infinity;
  });
});

describe('/api/ai/ollama routes', () => {
  let fake;
  let ollamaUrl;
  let server;
  let port;
  let settings;
  const saved = [];
  let spawnImpl;
  let binary = '/opt/fake/ollama';
  const HOST = 'host-token';

  const planner = {
    getSettings: () => structuredClone(settings),
    setSettings: (next) => { settings = structuredClone(next); return structuredClone(settings); },
    async status() {
      let ollama;
      try {
        const res = await fetch(`${ollamaUrl}/api/tags`);
        const body = await res.json();
        ollama = { running: true, url: ollamaUrl, models: body.models.map((m) => ({ id: m.name, label: m.name })) };
      } catch {
        ollama = { running: false, url: ollamaUrl, models: [], error: 'not running' };
      }
      return { provider: settings.provider, active: 'builtin', claude: false, local: { ollama, lmstudio: { running: false, models: [] }, selected: null } };
    },
    available: async () => false,
  };

  function request(method, p, { token = HOST, host = `127.0.0.1:${port}`, body } = {}) {
    return new Promise((resolve, reject) => {
      const headers = { Host: host };
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(Buffer.concat(chunks).toString()); } catch { /* not JSON */ }
          resolve({ status: res.statusCode, json });
        });
      });
      req.on('error', reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }

  before(async () => {
    fake = createFakeOllama();
    ollamaUrl = await fake.listen();
    // Ollama starts "down": the fake drops every request until the fake spawn switches it on.
    fake.state.down = true;
    settings = { provider: 'auto', local: { backend: 'auto', model: null, ollamaUrl, lmstudioUrl: 'http://127.0.0.1:1234' } };
    spawnImpl = fakeSpawn({ onSpawn: () => { fake.state.down = false; } });
    const auth = { isValidToken: (t) => t === HOST, isHostToken: (t) => t === HOST };
    const handleApi = createApi({
      auth, hub: {}, library: {}, planner, youtube: {}, version: 'test', log: () => {},
      saveConfig: async (patch) => { saved.push(structuredClone(patch)); },
      ollamaOptions: { spawnImpl, findBinary: async () => binary, pollMs: 10 },
    });
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      try {
        if (!(await handleApi(req, res, url))) { res.writeHead(404); res.end(); }
      } catch (err) {
        res.writeHead(err.status || 500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    port = server.address().port;
  });
  after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await fake.close();
  });

  test('host only: no token → 401, a LAN Host header → 403', async () => {
    assert.equal((await request('GET', '/api/ai/ollama', { token: null })).status, 401);
    assert.equal((await request('POST', '/api/ai/ollama/start', { host: '192.168.1.20:4870', body: {} })).status, 403);
    assert.equal((await request('POST', '/api/ai/ollama/pull', { token: 'paired-phone', body: {} })).status, 401);
    assert.equal(spawnImpl.calls.length, 0);
  });

  test('not installed → the info says so; GET never spawns or downloads', async () => {
    binary = null;
    const r = await request('GET', '/api/ai/ollama?refresh=1');
    assert.equal(r.status, 200);
    assert.equal(r.json.installed, false);
    assert.equal(r.json.running, false);
    assert.equal(r.json.recommended.name, 'qwen2.5:3b');
    assert.equal(r.json.recommended.size, '1.9 GB');
    binary = '/opt/fake/ollama';
    const r2 = await request('GET', '/api/ai/ollama');
    assert.equal(r2.json.installed, true);
    assert.equal(spawnImpl.calls.length, 0);
    assert.equal(fake.state.pullBodies.length, 0);
  });

  test('pull before Ollama runs → 409', async () => {
    const r = await request('POST', '/api/ai/ollama/pull', { body: {} });
    assert.equal(r.status, 409);
  });

  test('Start Ollama → spawned once, then running with no model', async () => {
    const r = await request('POST', '/api/ai/ollama/start', { body: {} });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.info.running, true);
    assert.equal(r.json.info.hasModel, false);
    assert.equal(spawnImpl.calls.length, 1);
    assert.deepEqual(spawnImpl.calls[0].args, ['serve']);
  });

  test('Download → progress, then the model is selected and saved', async () => {
    fake.state.pullLines = PULL_OK;
    fake.state.models = [];
    const bad = await request('POST', '/api/ai/ollama/pull', { body: { model: 'mystery:405b' } });
    assert.equal(bad.status, 400);
    const r = await request('POST', '/api/ai/ollama/pull', { body: {} });
    assert.equal(r.status, 202);
    assert.equal(r.json.pull.state, 'running');
    // The fake server lists the model once the stream ends (as Ollama does).
    fake.state.models = ['qwen2.5:3b'];
    const done = await waitFor(async () => {
      const s = await request('GET', '/api/ai/ollama/pull');
      return s.json.pull.state === 'done' ? s.json.pull : null;
    });
    assert.equal(done.model, 'qwen2.5:3b');
    // 'done' is reported only after the selection is saved: no wait needed here.
    assert.equal(settings.local.model, 'qwen2.5:3b');
    assert.equal(settings.local.backend, 'ollama');
    assert.equal(settings.provider, 'auto');
    assert.deepEqual(saved.at(-1).ai.local.model, 'qwen2.5:3b');
    const info = await request('GET', '/api/ai/ollama?refresh=1');
    assert.equal(info.json.hasModel, true);
  });

  test('Cancel answers with the pull state', async () => {
    fake.state.holdAfter = 2;
    const r = await request('POST', '/api/ai/ollama/pull', { body: { model: 'llama3.2:3b' } });
    assert.equal(r.status, 202);
    assert.equal((await request('POST', '/api/ai/ollama/pull', { body: {} })).status, 409);
    const c = await request('POST', '/api/ai/ollama/pull/cancel', { body: {} });
    assert.equal(c.json.pull.state, 'cancelled');
    fake.state.holdAfter = Infinity;
  });
});
