// "Set up free AI" (docs/FREE-AI.md 2.7): the one-button job that installs Ollama (Windows), starts it, downloads the
// recommended model, selects it and runs the Test; plus autostart on server boot. Everything here is fake: no real
// download, no installer, no PowerShell, no real Ollama, no real ports except 127.0.0.1:0 test servers.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createApi } from '../server/api.js';
import { createServer } from '../server/index.js';
import {
  EXTENSION_ORIGINS, INSTALLER_ARGS, MANUAL_INSTALL, OLLAMA_WINDOWS_INSTALLER_URL, RECOMMENDED_MODEL, createOllamaSetup,
  downloadFile, ifRangeValue, persistUserOrigins, runWindowsInstaller, serveOrigins, signatureOk, stopWindowsOllama,
  verifyAuthenticode,
} from '../server/ollama-setup.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(5);
  }
}

const OLLAMA = 'http://127.0.0.1:11434';
const GOOD_SIG = { status: 'Valid', subject: 'CN=Ollama Inc., O=Ollama Inc., L=Palo Alto, S=California, C=US' };
const PULL_LINES = [
  { status: 'pulling manifest' },
  { status: 'pulling aaa', digest: 'sha256:aaa', total: 1000, completed: 400 },
  { status: 'pulling aaa', digest: 'sha256:aaa', total: 1000, completed: 1000 },
  { status: 'verifying sha256 digest' },
  { status: 'success' },
];

/** A stream that sends `chunks`, waiting for `gate()` before each chunk index ≥ `holdFrom`; errors on abort. */
function chunkStream(chunks, { signal, holdFrom = Infinity, gate = () => new Promise(() => {}), delayMs = 1 } = {}) {
  let i = 0;
  let ctrlRef;
  signal?.addEventListener('abort', () => { try { ctrlRef?.error(new DOMException('aborted', 'AbortError')); } catch { /* closed */ } }, { once: true });
  return new ReadableStream({
    start(c) { ctrlRef = c; },
    async pull(c) {
      if (i >= chunks.length) { c.close(); return; }
      if (i >= holdFrom) await gate();
      await sleep(delayMs);
      if (signal?.aborted) return;
      try { c.enqueue(chunks[i++]); } catch { /* errored */ }
    },
  });
}

/**
 * A fake computer + internet: the installer CDN (with Range support), Ollama's /api/tags and /api/pull, the
 * installed binary, `ollama serve`, the installer and the signature check.
 */
function fakeWorld({ installed = false, running = false, models = [], sig = GOOD_SIG, installerSize = 40_000 } = {}) {
  const w = {
    installed, running, models: [...models], sig,
    installer: Buffer.alloc(installerSize, 7),
    chunk: 10_000,
    holdInstallerFrom: Infinity, installerGate: null,
    holdPullFrom: Infinity, pullGate: null,
    installerRequests: [], pullBodies: [], spawns: [], installs: [], verifies: [],
    installResult: { ok: true },
    portBusy: false,
    originProbes: [],
    etag: '"release-1"', // the installer CDN's validator (changes with each Ollama release)
    blockExtensions: false, // Ollama runs without the extension origins: answers the extension with 403
    persists: [], kills: [], persistResult: '{"changed":true}', killWorks: true,
  };
  w.fetch = async (url, init = {}) => {
    if (url === OLLAMA_WINDOWS_INSTALLER_URL) {
      const ifRange = init.headers?.['If-Range'] ?? null;
      // If-Range: a changed file (another ETag) is sent whole (200), like a real HTTP server.
      const range = init.headers?.Range && (ifRange === null || ifRange === w.etag) ? init.headers.Range : null;
      w.installerRequests.push({ range: init.headers?.Range || null, ifRange });
      let from = 0;
      if (range) from = Number(/bytes=(\d+)-/.exec(range)[1]);
      const body = w.installer.subarray(from);
      const chunks = [];
      for (let o = 0; o < body.length; o += w.chunk) chunks.push(new Uint8Array(body.subarray(o, o + w.chunk)));
      const headers = { 'Content-Length': String(body.length) };
      if (w.etag) headers.ETag = w.etag;
      if (range) headers['Content-Range'] = `bytes ${from}-${w.installer.length - 1}/${w.installer.length}`;
      return new Response(chunkStream(chunks, { signal: init.signal, holdFrom: w.holdInstallerFrom, gate: () => w.installerGate }), { status: range ? 206 : 200, headers });
    }
    if (url === `${OLLAMA}/api/tags`) {
      if (w.portBusy) return new Response('nope', { status: 403 });
      if (!w.running) throw new TypeError('fetch failed');
      if (init.headers?.Origin) w.originProbes.push(init.headers.Origin);
      if (init.headers?.Origin && w.blockExtensions) return new Response('', { status: 403 });
      return new Response(JSON.stringify({ models: w.models.map((name) => ({ name })) }));
    }
    if (url === `${OLLAMA}/api/pull`) {
      if (!w.running) throw new TypeError('fetch failed');
      const body = JSON.parse(init.body);
      w.pullBodies.push(body);
      const enc = new TextEncoder();
      const chunks = PULL_LINES.map((l) => enc.encode(`${JSON.stringify(l)}\n`));
      const stream = chunkStream(chunks, { signal: init.signal, holdFrom: w.holdPullFrom, gate: () => w.pullGate });
      // Ollama lists the model once the pull is complete.
      const reader = stream.getReader();
      const tracked = new ReadableStream({
        async pull(c) {
          try {
            const { value, done } = await reader.read();
            if (done) { if (!w.models.includes(body.model)) w.models.push(body.model); c.close(); return; }
            c.enqueue(value);
          } catch (err) { c.error(err); }
        },
      });
      return new Response(tracked, { status: 200 });
    }
    throw new TypeError(`unexpected fetch ${url}`);
  };
  w.spawn = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.unref = () => {};
    if (cmd === 'powershell.exe') { // persistUserOrigins: the user's OLLAMA_ORIGINS
      w.persists.push({ args, add: opts.env.SONARA_ADD_ORIGINS });
      child.stdout = new EventEmitter();
      setTimeout(() => { child.stdout.emit('data', w.persistResult); child.emit('close', 0); }, 2);
      return child;
    }
    if (cmd === 'taskkill.exe') { // stopWindowsOllama
      w.kills.push(args);
      setTimeout(() => {
        if (w.killWorks && args.at(-1) === 'ollama.exe') w.running = false;
        child.emit('exit', w.killWorks ? 0 : 128);
      }, 2);
      return child;
    }
    w.spawns.push({ cmd, args, opts });
    setTimeout(() => {
      w.running = true;
      if (String(opts?.env?.OLLAMA_ORIGINS || '').split(',').includes('chrome-extension://*')) w.blockExtensions = false;
    }, 5);
    return child;
  };
  w.findBinary = async () => (w.installed ? 'C:\\Fake\\Programs\\Ollama\\ollama.exe' : null);
  w.verify = async (file) => { w.verifies.push({ file, exists: existsSync(file) }); return w.sig; };
  w.runInstaller = async (file, opts) => {
    w.installs.push({ file, size: (await stat(file)).size, env: opts.env, timeoutMs: opts.timeoutMs });
    await sleep(5);
    if (w.installResult.ok) w.installed = true;
    return w.installResult;
  };
  w.status = async () => {
    if (w.portBusy) return { running: false, url: OLLAMA, models: [], error: 'forbidden (403)' };
    return w.running
      ? { running: true, url: OLLAMA, models: w.models.map((id) => ({ id, label: id })) }
      : { running: false, url: OLLAMA, models: [], error: 'not running' };
  };
  return w;
}

let tmpRoot;
before(async () => { tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'sonara-ai-setup-')); });
after(async () => { await rm(tmpRoot, { recursive: true, force: true }); });
let tmpN = 0;
const freshTmp = () => path.join(tmpRoot, `job-${++tmpN}`);

/** createOllamaSetup over a fake world; records activate / test calls and every stage the job went through. */
function setupFor(w, { platform = 'win32', testResult = { ok: true, ms: 1200, model: 'qwen2.5:3b', spec: { label: 'Warm build' } }, ...extra } = {}) {
  const calls = { activate: [], test: 0 };
  const tmpDir = freshTmp();
  const o = createOllamaSetup({
    getUrl: () => OLLAMA,
    fetchImpl: w.fetch,
    spawnImpl: w.spawn,
    findBinary: w.findBinary,
    verifySignature: w.verify,
    runInstaller: w.runInstaller,
    getStatus: w.status,
    activate: async (model) => { calls.activate.push(model); },
    runTest: async () => { calls.test++; return typeof testResult === 'function' ? testResult() : testResult; },
    platform,
    tmpDir,
    env: { PATH: '', OLLAMA_ORIGINS: '' },
    pollMs: 5,
    binaryWaitMs: 200,
    ...extra,
  });
  return { o, calls, tmpDir };
}

/** Follows a job like the page does; → { final, stages, percents } */
async function follow(o, ms = 4000) {
  const stages = [];
  const percents = [];
  const final = await waitFor(() => {
    const s = o.setupState();
    if (s.stage && stages.at(-1) !== s.stage) stages.push(s.stage);
    percents.push(s.percent);
    return s.state !== 'running' ? s : null;
  }, ms);
  if (final.stage && stages.at(-1) !== final.stage) stages.push(final.stage);
  return { final, stages, percents };
}

describe('Set up free AI: the job', () => {
  test('Windows, nothing installed: download → signature ok → silent install → start → pull → select → test → ready', async () => {
    const w = fakeWorld();
    const { o, calls, tmpDir } = setupFor(w);
    const first = o.setup();
    assert.equal(first.state, 'running');
    const { final, stages, percents } = await follow(o);
    assert.equal(final.state, 'done', JSON.stringify(final));
    assert.equal(final.stage, 'ready');
    assert.equal(final.percent, 100);
    assert.equal(final.model, RECOMMENDED_MODEL.name);
    assert.deepEqual(final.test, { ok: true, ms: 1200, model: 'qwen2.5:3b', label: 'Warm build' });
    assert.deepEqual(final.plan, ['check', 'download-ollama', 'verify', 'install', 'start', 'download-model', 'select', 'test']);
    for (const st of ['download-ollama', 'install', 'download-model']) assert.ok(stages.includes(st), `${st} in ${stages}`);
    // One bar that never goes backwards.
    for (let i = 1; i < percents.length; i++) assert.ok(percents[i] >= percents[i - 1], `percent went back: ${percents.slice(i - 1, i + 1)}`);
    // The official installer, verified before it ran, run silently with the loopback host and extension origins.
    assert.equal(w.installerRequests.length, 1);
    assert.equal(w.verifies.length, 1);
    assert.equal(w.verifies[0].exists, true);
    assert.equal(w.installs.length, 1);
    assert.equal(w.installs[0].size, w.installer.length);
    assert.equal(w.installs[0].env.OLLAMA_HOST, '127.0.0.1:11434');
    for (const origin of EXTENSION_ORIGINS) assert.ok(w.installs[0].env.OLLAMA_ORIGINS.split(',').includes(origin));
    // Started with `ollama serve`, loopback only, extension origins allowed.
    assert.equal(w.spawns.length, 1);
    assert.deepEqual(w.spawns[0].args, ['serve']);
    assert.equal(w.spawns[0].opts.env.OLLAMA_HOST, '127.0.0.1:11434');
    assert.equal(w.spawns[0].opts.env.OLLAMA_ORIGINS, 'chrome-extension://*,moz-extension://*');
    assert.deepEqual(w.pullBodies, [{ model: 'qwen2.5:3b', stream: true }]);
    assert.deepEqual(calls.activate, ['qwen2.5:3b']);
    assert.equal(calls.test, 1);
    // The installer is removed after a successful install.
    assert.equal(existsSync(path.join(tmpDir, 'OllamaSetup.exe')), false);
    assert.equal(existsSync(path.join(tmpDir, 'OllamaSetup.exe.part')), false);
  });

  test('a bad signature never runs the installer: it is deleted and the page gets the download link', async () => {
    for (const sig of [{ status: 'HashMismatch', subject: GOOD_SIG.subject }, { status: 'Valid', subject: 'CN=Someone Else, O=Evil' }, null]) {
      const w = fakeWorld({ sig });
      const { o, tmpDir } = setupFor(w);
      o.setup();
      const { final } = await follow(o);
      assert.equal(final.state, 'manual');
      assert.equal(final.manual.reason, 'signature');
      assert.equal(final.manual.url, 'https://ollama.com/download');
      assert.equal(w.installs.length, 0);
      assert.equal(w.spawns.length, 0);
      assert.equal(existsSync(path.join(tmpDir, 'OllamaSetup.exe')), false);
    }
  });

  test('an installer that fails (or needs admin) falls back to the download page', async () => {
    const w = fakeWorld();
    w.installResult = { ok: false, code: 'exit', error: 'The Ollama installer stopped: the installation was cancelled before it began' };
    const { o } = setupFor(w);
    o.setup();
    const { final } = await follow(o);
    assert.equal(final.state, 'manual');
    assert.equal(final.manual.reason, 'install');
    assert.match(final.manual.detail, /cancelled before it began/);
    assert.equal(w.spawns.length, 0);
    const w2 = fakeWorld();
    w2.installResult = { ok: false, code: 'admin', error: 'Could not start the Ollama installer (EACCES)' };
    const s2 = setupFor(w2);
    s2.o.setup();
    assert.equal((await follow(s2.o)).final.manual.reason, 'admin');
  });

  test('installed, running and the model is there: straight to ready (no download, no spawn)', async () => {
    const w = fakeWorld({ installed: true, running: true, models: ['qwen2.5:3b'] });
    const { o, calls } = setupFor(w);
    o.setup();
    const { final } = await follow(o, 1000);
    assert.equal(final.state, 'done');
    assert.equal(final.model, 'qwen2.5:3b');
    assert.deepEqual(final.plan, ['check', 'select', 'test']);
    assert.equal(w.installerRequests.length, 0);
    assert.equal(w.spawns.length, 0);
    assert.equal(w.pullBodies.length, 0);
    assert.deepEqual(calls.activate, ['qwen2.5:3b']);
    // The extension's access was checked (it is allowed here), the user's OLLAMA_ORIGINS saved, nothing restarted.
    assert.equal(final.extension, 'ok');
    assert.deepEqual(w.originProbes, ['chrome-extension://sonara-check']);
    assert.equal(w.persists.length, 1);
    assert.equal(w.kills.length, 0);
  });

  test('Windows: Ollama already running without the extension origins (its tray app) is repaired, not skipped', async () => {
    const w = fakeWorld({ installed: true, running: true, models: ['qwen2.5:3b'] });
    w.blockExtensions = true;
    const lines = [];
    const { o, calls } = setupFor(w, { log: (level, msg) => lines.push(msg) });
    o.setup();
    const { final, stages } = await follow(o);
    assert.equal(final.state, 'done', JSON.stringify(final));
    assert.deepEqual(final.plan, ['check', 'restart', 'select', 'test']);
    assert.ok(stages.includes('restart'), stages.join());
    assert.equal(final.extension, 'ok');
    // Saved for this Windows user, so it lasts after the next login (the origins in an env variable, not the command).
    assert.equal(w.persists.length, 1);
    assert.equal(w.persists[0].add, 'chrome-extension://*,moz-extension://*');
    assert.ok(!w.persists[0].args.join(' ').includes('chrome-extension'));
    // The tray app and the server were quit, then `ollama serve` started with the extension origins.
    assert.deepEqual(w.kills, [['/F', '/IM', 'ollama app.exe'], ['/F', '/IM', 'ollama.exe']]);
    assert.equal(w.spawns.length, 1);
    assert.deepEqual(w.spawns[0].args, ['serve']);
    assert.equal(w.spawns[0].opts.env.OLLAMA_ORIGINS, 'chrome-extension://*,moz-extension://*');
    assert.equal(w.blockExtensions, false);
    assert.deepEqual(calls.activate, ['qwen2.5:3b']);
    assert.ok(lines.some((l) => /restarting it/.test(l)));
  });

  test('Windows: an Ollama that cannot be quit gives a clear error (and the button again)', async () => {
    const w = fakeWorld({ installed: true, running: true, models: ['qwen2.5:3b'] });
    w.blockExtensions = true;
    w.killWorks = false;
    const { o } = setupFor(w, { startWaitMs: 60 });
    o.setup();
    const { final } = await follow(o);
    assert.equal(final.state, 'error');
    assert.equal(final.error.code, 'restart');
    assert.equal(w.spawns.length, 0);
  });

  test('Windows: a model download already running is not broken by a restart', async () => {
    const w = fakeWorld({ installed: true, running: true });
    w.blockExtensions = true;
    let release;
    w.pullGate = new Promise((r) => { release = r; });
    w.holdPullFrom = 1;
    const { o } = setupFor(w);
    assert.equal(o.pull({ model: 'qwen2.5:3b' }).ok, true);
    o.setup();
    await waitFor(() => o.setupState().stage === 'download-model');
    release();
    const { final } = await follow(o);
    assert.equal(final.state, 'done');
    assert.equal(final.extension, 'blocked');
    assert.equal(w.kills.length, 0);
  });

  test('macOS / Linux: a blocking Ollama is reported, never killed and no Windows setting is written', async () => {
    const w = fakeWorld({ installed: true, running: true, models: ['qwen2.5:3b'] });
    w.blockExtensions = true;
    const { o } = setupFor(w, { platform: 'darwin' });
    o.setup();
    const { final } = await follow(o);
    assert.equal(final.state, 'done');
    assert.equal(final.extension, 'blocked');
    assert.equal(w.kills.length, 0);
    assert.equal(w.persists.length, 0);
  });

  test('info() tells the page whether the extension is let in', async () => {
    const w = fakeWorld({ installed: true, running: true, models: ['qwen2.5:3b'] });
    const { o } = setupFor(w);
    assert.equal((await o.info(await w.status())).extensionAccess, 'ok');
    w.blockExtensions = true;
    assert.equal((await o.info(await w.status())).extensionAccess, 'blocked');
    w.running = false;
    assert.equal((await o.info(await w.status())).extensionAccess, null);
    assert.equal(w.kills.length, 0); // looking never changes anything
    assert.equal(w.persists.length, 0);
  });

  test('another chat model already downloaded is used instead of downloading 1.9 GB more', async () => {
    const w = fakeWorld({ installed: true, running: true, models: ['nomic-embed-text', 'gpt-oss:120b-cloud', 'llama3.1:8b'] });
    const { o, calls } = setupFor(w);
    o.setup();
    const { final } = await follow(o, 1000);
    assert.equal(final.state, 'done');
    assert.deepEqual(calls.activate, ['llama3.1:8b']);
    assert.equal(w.pullBodies.length, 0);
  });

  test('installed but not running, no model: start, then pull', async () => {
    const w = fakeWorld({ installed: true });
    const { o } = setupFor(w);
    o.setup();
    const { final } = await follow(o);
    assert.equal(final.state, 'done');
    assert.deepEqual(final.plan, ['check', 'start', 'download-model', 'select', 'test']);
    assert.equal(w.installerRequests.length, 0);
    assert.equal(w.spawns.length, 1);
  });

  test('pressing the button again while it runs returns the same job (idempotent)', async () => {
    const w = fakeWorld({ installed: true, running: true });
    let release;
    w.pullGate = new Promise((r) => { release = r; });
    w.holdPullFrom = 1;
    const { o } = setupFor(w);
    const a = o.setup();
    await waitFor(() => o.setupState().stage === 'download-model');
    const b = o.setup();
    assert.equal(b.startedAt, a.startedAt);
    assert.equal(w.pullBodies.length, 1);
    release();
    assert.equal((await follow(o)).final.state, 'done');
  });

  test('cancel during the installer download, then press again: the download resumes where it stopped', async () => {
    const w = fakeWorld();
    let release;
    w.installerGate = new Promise((r) => { release = r; });
    w.holdInstallerFrom = 2; // send 2 of 4 chunks, then hang
    const { o, tmpDir } = setupFor(w);
    o.setup();
    await waitFor(() => o.setupState().completed >= 20_000);
    const r = o.cancelSetup();
    assert.equal(r.ok, true);
    assert.equal(r.setup.state, 'cancelled');
    await sleep(30);
    assert.equal(o.setupState().state, 'cancelled');
    assert.equal(w.installs.length, 0);
    const part = await stat(path.join(tmpDir, 'OllamaSetup.exe.part'));
    assert.equal(part.size, 20_000);
    w.holdInstallerFrom = Infinity;
    release();
    o.setup();
    const { final } = await follow(o);
    assert.equal(final.state, 'done', JSON.stringify(final));
    assert.deepEqual(w.installerRequests.map((q) => q.range), [null, 'bytes=20000-']);
    assert.deepEqual(w.installerRequests.map((q) => q.ifRange), [null, '"release-1"']);
    assert.equal(w.installs[0].size, 40_000);
  });

  test('a new Ollama release between the cancel and the retry: the new installer comes whole, never spliced', async () => {
    const w = fakeWorld();
    let release;
    w.installerGate = new Promise((r) => { release = r; });
    w.holdInstallerFrom = 2;
    let installed = null;
    const inner = w.runInstaller;
    w.runInstaller = async (file, opts) => { installed = await readFile(file); return inner(file, opts); };
    const { o, tmpDir } = setupFor(w);
    o.setup();
    await waitFor(() => o.setupState().completed >= 20_000);
    o.cancelSetup();
    await sleep(30);
    // Ollama publishes a new release: other bytes, another size, another ETag.
    w.installer = Buffer.alloc(45_000, 9);
    w.etag = '"release-2"';
    w.holdInstallerFrom = Infinity;
    release();
    o.setup();
    const { final } = await follow(o);
    assert.equal(final.state, 'done', JSON.stringify(final));
    assert.deepEqual(w.installerRequests.map((q) => q.ifRange), [null, '"release-1"']);
    assert.equal(w.installs[0].size, 45_000);
    assert.ok(installed.every((b) => b === 9), 'only bytes of the new release');
    assert.equal(existsSync(path.join(tmpDir, 'OllamaSetup.exe.part.meta')), false);
  });

  test('a resumed installer that fails the signature check is downloaded once more from the start', async () => {
    const w = fakeWorld();
    let release;
    w.installerGate = new Promise((r) => { release = r; });
    w.holdInstallerFrom = 2;
    const sigs = [{ status: 'HashMismatch', subject: GOOD_SIG.subject }, GOOD_SIG];
    w.verify = async (file) => { w.verifies.push({ file, exists: existsSync(file) }); return sigs.shift(); };
    const { o } = setupFor(w);
    o.setup();
    await waitFor(() => o.setupState().completed >= 20_000);
    o.cancelSetup();
    await sleep(30);
    w.holdInstallerFrom = Infinity;
    release();
    o.setup();
    const { final, percents } = await follow(o);
    assert.equal(final.state, 'done', JSON.stringify(final));
    assert.deepEqual(w.installerRequests.map((q) => q.range), [null, 'bytes=20000-', null]);
    assert.equal(w.verifies.length, 2);
    assert.equal(w.installs.length, 1);
    for (let i = 1; i < percents.length; i++) assert.ok(percents[i] >= percents[i - 1]);
    // A second failure (on a download from the start) goes to the manual install as before.
    const w2 = fakeWorld({ sig: { status: 'HashMismatch', subject: GOOD_SIG.subject } });
    const s2 = setupFor(w2);
    s2.o.setup();
    const f2 = (await follow(s2.o)).final;
    assert.equal(f2.state, 'manual');
    assert.equal(w2.installerRequests.length, 1);
  });

  test('cancel during the model download cancels the Ollama pull; the install step cannot be cancelled', async () => {
    const w = fakeWorld({ installed: true, running: true });
    w.pullGate = new Promise(() => {});
    w.holdPullFrom = 2;
    const { o, calls } = setupFor(w);
    o.setup();
    await waitFor(() => o.pullState().percent === 40);
    assert.equal(o.setupState().cancellable, true);
    assert.equal(o.cancelSetup().setup.state, 'cancelled');
    await sleep(30);
    assert.equal(o.pullState().state, 'cancelled');
    assert.equal(o.setupState().state, 'cancelled');
    assert.equal(calls.activate.length, 0);
    assert.equal(o.cancelSetup().code, 'not-running');

    const w2 = fakeWorld();
    let finish;
    w2.runInstaller = async (file, opts) => { w2.installs.push({ file, env: opts.env }); await new Promise((r) => { finish = r; }); w2.installed = true; return { ok: true }; };
    const s2 = setupFor(w2);
    s2.o.setup();
    await waitFor(() => s2.o.setupState().stage === 'install');
    assert.equal(s2.o.setupState().cancellable, false);
    assert.equal(s2.o.cancelSetup().code, 'not-cancellable');
    finish();
    assert.equal((await follow(s2.o)).final.state, 'done');
  });

  test('macOS and Linux: never downloads or runs anything, shows the official instructions', async () => {
    for (const platform of ['darwin', 'linux']) {
      const w = fakeWorld();
      const { o } = setupFor(w, { platform });
      o.setup();
      const { final } = await follow(o);
      assert.equal(final.state, 'manual');
      assert.equal(final.manual.reason, 'not-installed');
      assert.equal(final.manual.platform, platform);
      assert.equal(final.manual.command, MANUAL_INSTALL[platform].command);
      assert.equal(w.installerRequests.length, 0);
      assert.equal(w.spawns.length, 0);
    }
    assert.match(MANUAL_INSTALL.linux.command, /^curl -fsSL https:\/\/ollama\.com\/install\.sh \| sh$/);
  });

  test('something else on the Ollama port, a failed test, a failed start: clear errors; pressing again retries', async () => {
    const busy = fakeWorld({ installed: true });
    busy.portBusy = true;
    const b = setupFor(busy);
    b.o.setup();
    const fb = (await follow(b.o)).final;
    assert.equal(fb.state, 'error');
    assert.equal(fb.error.code, 'port-busy');
    assert.equal(busy.spawns.length, 0);

    let ok = false;
    const w = fakeWorld({ installed: true, running: true, models: ['qwen2.5:3b'] });
    const t = setupFor(w, { testResult: () => (ok ? { ok: true, ms: 5, model: 'qwen2.5:3b', spec: { label: 'x' } } : { ok: false, ms: 5, error: 'Ollama answered HTTP 500' }) });
    t.o.setup();
    const ft = (await follow(t.o)).final;
    assert.equal(ft.state, 'error');
    assert.equal(ft.error.code, 'test');
    assert.match(ft.error.message, /HTTP 500/);
    ok = true;
    t.o.setup();
    assert.equal((await follow(t.o)).final.state, 'done');

    const dead = fakeWorld({ installed: true });
    const saveOrigins = dead.spawn;
    dead.spawn = (cmd, args, opts) => {
      if (cmd === 'powershell.exe') return saveOrigins(cmd, args, opts);
      dead.spawns.push({ cmd, args, opts }); const c = new EventEmitter(); c.unref = () => {}; return c;
    };
    const d = setupFor(dead, { startWaitMs: 60 });
    d.o.setup();
    const fd = (await follow(d.o)).final;
    assert.equal(fd.state, 'error');
    assert.equal(fd.error.code, 'timeout');
  });

  test('errors and logs never contain the installer or binary path', async () => {
    const lines = [];
    const w = fakeWorld();
    w.installResult = { ok: false, code: 'spawn', error: 'Could not start the Ollama installer (ENOENT)' };
    const { o, tmpDir } = setupFor(w, { log: (level, msg) => lines.push(msg) });
    o.setup();
    const { final } = await follow(o);
    const text = JSON.stringify(final) + lines.join('\n');
    assert.ok(!text.includes(tmpDir), text);
    assert.ok(!text.includes('C:\\Fake'), text);
  });
});

describe('Set up free AI: pieces', () => {
  test('serveOrigins keeps the user\'s origins and adds the extension ones once', () => {
    assert.equal(serveOrigins(undefined), 'chrome-extension://*,moz-extension://*');
    assert.equal(serveOrigins('https://example.test, chrome-extension://*'), 'https://example.test,chrome-extension://*,moz-extension://*');
  });

  test('signatureOk: Valid and signed by Ollama only', () => {
    assert.equal(signatureOk(GOOD_SIG), true);
    assert.equal(signatureOk({ status: 'Valid', subject: 'O="Ollama, Inc.", CN=Ollama' }), true);
    assert.equal(signatureOk({ status: 'NotSigned', subject: '' }), false);
    assert.equal(signatureOk({ status: 'Valid', subject: 'CN=Not Ollama Fan Club Lookalike' }), false);
    assert.equal(signatureOk({ status: 'Valid', subject: 'CN=Evil, OU=Ollama' }), false);
    assert.equal(signatureOk({ status: 'UnknownError', subject: GOOD_SIG.subject }), false);
  });

  test('verifyAuthenticode passes the path in an environment variable and parses PowerShell\'s JSON', async () => {
    const calls = [];
    const spawnImpl = (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      const c = new EventEmitter();
      c.stdout = new EventEmitter();
      setTimeout(() => { c.stdout.emit('data', JSON.stringify({ status: 'Valid', subject: GOOD_SIG.subject })); c.emit('close', 0); }, 2);
      return c;
    };
    const r = await verifyAuthenticode('C:\\tmp\\x\\OllamaSetup.exe', { spawnImpl, env: {} });
    assert.deepEqual(r, GOOD_SIG);
    assert.equal(calls[0].cmd, 'powershell.exe');
    assert.ok(!calls[0].args.join(' ').includes('OllamaSetup.exe'));
    assert.match(calls[0].args.at(-1), /Get-AuthenticodeSignature -LiteralPath \$env:SONARA_VERIFY_FILE/);
    assert.equal(calls[0].opts.env.SONARA_VERIFY_FILE, 'C:\\tmp\\x\\OllamaSetup.exe');
    const bad = (cmd, args, opts) => { const c = new EventEmitter(); c.stdout = new EventEmitter(); setTimeout(() => { c.stdout.emit('data', 'garbage'); c.emit('close', 1); }, 2); return c; };
    assert.equal((await verifyAuthenticode('f', { spawnImpl: bad })).status, 'Error');
  });

  test('runWindowsInstaller: Inno Setup silent flags, exit codes, timeout', async () => {
    const mk = (exitCode, err) => {
      const calls = [];
      const fn = (cmd, args, opts) => {
        calls.push({ cmd, args, opts });
        const c = new EventEmitter();
        c.kill = () => { c.killed = true; };
        if (err) setTimeout(() => c.emit('error', err), 2);
        else if (exitCode !== null) setTimeout(() => c.emit('exit', exitCode), 2);
        return c;
      };
      fn.calls = calls;
      return fn;
    };
    const ok = mk(0);
    assert.deepEqual(await runWindowsInstaller('C:\\t\\OllamaSetup.exe', { spawnImpl: ok, env: { A: '1' } }), { ok: true });
    assert.deepEqual(ok.calls[0].args, ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-']);
    assert.deepEqual([...INSTALLER_ARGS], ok.calls[0].args);
    assert.equal(ok.calls[0].opts.windowsHide, true);
    assert.equal(ok.calls[0].opts.env.A, '1');
    const r2 = await runWindowsInstaller('f', { spawnImpl: mk(2) });
    assert.equal(r2.ok, false);
    assert.match(r2.error, /cancelled before it began/);
    const r3 = await runWindowsInstaller('C:\\secret\\path\\f.exe', { spawnImpl: mk(null, Object.assign(new Error('spawn C:\\secret\\path\\f.exe EACCES'), { code: 'EACCES' })) });
    assert.equal(r3.code, 'admin');
    assert.ok(!r3.error.includes('secret'));
    const r4 = await runWindowsInstaller('f', { spawnImpl: mk(null), timeoutMs: 20 });
    assert.equal(r4.code, 'timeout');
  });

  test('downloadFile: HTTPS only, HTTP errors, an early end is not a finished file', async () => {
    const dest = path.join(freshTmp(), 'f.bin');
    await assert.rejects(downloadFile({ url: 'http://ollama.com/x', dest, fetchImpl: async () => { throw new Error('no'); } }), { code: 'insecure' });
    await assert.rejects(downloadFile({ url: 'https://ollama.com/x', dest, fetchImpl: async () => new Response('x', { status: 404 }) }), { code: 'http' });
    const redirected = async () => { const r = new Response('x', { status: 200 }); Object.defineProperty(r, 'url', { value: 'http://mirror.example/x' }); return r; };
    await assert.rejects(downloadFile({ url: 'https://ollama.com/x', dest, fetchImpl: redirected }), { code: 'insecure' });
    const short = async () => new Response(chunkStream([new Uint8Array(5)]), { status: 200, headers: { 'Content-Length': '10' } });
    await assert.rejects(downloadFile({ url: 'https://ollama.com/x', dest, fetchImpl: short }), { code: 'incomplete' });
    assert.equal(existsSync(dest), false);
    const full = async () => new Response(chunkStream([new Uint8Array(5).fill(1), new Uint8Array(5).fill(2)]), { status: 200, headers: { 'Content-Length': '10' } });
    // The 5-byte .part from the early end came without ETag / Last-Modified, so it is not resumed: all again (200).
    const r = await downloadFile({ url: 'https://ollama.com/x', dest, fetchImpl: full });
    assert.equal(r.bytes, 10);
    assert.deepEqual([...(await readFile(dest))], [1, 1, 1, 1, 1, 2, 2, 2, 2, 2]);
    const stall = async (u, init) => new Response(chunkStream([new Uint8Array(1), new Uint8Array(1)], { signal: init.signal, holdFrom: 1 }), { status: 200, headers: { 'Content-Length': '2' } });
    await assert.rejects(downloadFile({ url: 'https://ollama.com/y', dest: `${dest}2`, fetchImpl: stall, stallMs: 30 }), { code: 'stalled' });
  });

  test('downloadFile: resumes only with a validator (If-Range); a changed file restarts from the start', async () => {
    assert.equal(ifRangeValue({ etag: '"a"', lastModified: 'Mon' }), '"a"');
    assert.equal(ifRangeValue({ etag: 'W/"a"', lastModified: 'Mon, 01 Dec 2026 10:00:00 GMT' }), 'Mon, 01 Dec 2026 10:00:00 GMT');
    assert.equal(ifRangeValue({ etag: 'W/"a"' }), null);
    assert.equal(ifRangeValue(null), null);
    const dest = path.join(freshTmp(), 'f.bin');
    const url = 'https://ollama.com/x';
    // 1. An interrupted download with a weak ETag + Last-Modified: the retry sends Last-Modified as If-Range.
    const lm = 'Mon, 01 Dec 2026 10:00:00 GMT';
    const reqs = [];
    const short = async (u, init) => { reqs.push(init.headers); return new Response(chunkStream([new Uint8Array(4).fill(1)]), { status: 200, headers: { 'Content-Length': '8', ETag: 'W/"x"', 'Last-Modified': lm } }); };
    await assert.rejects(downloadFile({ url, dest, fetchImpl: short }), { code: 'incomplete' });
    // 2. A server that ignores If-Range and sends 206 with another ETag: the rest is not glued on; start over.
    await writeFile(`${dest}.part.meta`, JSON.stringify({ url, etag: '"old"', lastModified: null }));
    const lying = async (u, init) => {
      reqs.push(init.headers);
      if (init.headers.Range) return new Response(chunkStream([new Uint8Array(4).fill(2)]), { status: 206, headers: { 'Content-Range': 'bytes 4-7/8', ETag: '"new"' } });
      return new Response(chunkStream([new Uint8Array(8).fill(3)]), { status: 200, headers: { 'Content-Length': '8', ETag: '"new"' } });
    };
    const r = await downloadFile({ url, dest, fetchImpl: lying });
    assert.equal(r.resumed, false);
    assert.deepEqual([...(await readFile(dest))], [3, 3, 3, 3, 3, 3, 3, 3]);
    assert.deepEqual(reqs.map((h) => h['If-Range'] ?? null), [null, '"old"', null]);
    assert.equal(existsSync(`${dest}.part.meta`), false);
    // 3. Resuming with a matching validator appends and says so.
    const dest2 = path.join(freshTmp(), 'g.bin');
    await mkdir(path.dirname(dest2), { recursive: true });
    await writeFile(`${dest2}.part`, Buffer.alloc(4, 5));
    await writeFile(`${dest2}.part.meta`, JSON.stringify({ url, etag: null, lastModified: lm }));
    const seen = [];
    const good = async (u, init) => { seen.push(init.headers); return new Response(chunkStream([new Uint8Array(4).fill(6)]), { status: 206, headers: { 'Content-Range': 'bytes 4-7/8' } }); };
    const r2 = await downloadFile({ url, dest: dest2, fetchImpl: good });
    assert.equal(r2.resumed, true);
    assert.deepEqual(seen, [{ Range: 'bytes=4-', 'If-Range': lm }]);
    assert.deepEqual([...(await readFile(dest2))], [5, 5, 5, 5, 6, 6, 6, 6]);
    // 4. A partial file from another URL (or no record at all) is not resumed.
    await writeFile(`${dest2}.part`, Buffer.alloc(4, 5));
    await writeFile(`${dest2}.part.meta`, JSON.stringify({ url: 'https://ollama.com/other', etag: '"a"' }));
    const plain = [];
    const whole = async (u, init) => { plain.push(init.headers); return new Response(chunkStream([new Uint8Array(8).fill(7)]), { status: 200, headers: { 'Content-Length': '8' } }); };
    await downloadFile({ url, dest: dest2, fetchImpl: whole });
    assert.deepEqual(plain, [{}]);
  });

  test('persistUserOrigins: the user\'s OLLAMA_ORIGINS via PowerShell, origins in an environment variable', async () => {
    const calls = [];
    const mk = (out) => (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      const c = new EventEmitter();
      c.stdout = new EventEmitter();
      setTimeout(() => { if (out !== null) c.stdout.emit('data', out); c.emit('close', 0); }, 1);
      return c;
    };
    assert.deepEqual(await persistUserOrigins({ spawnImpl: mk('{"changed":true}'), env: { A: '1' } }), { ok: true, changed: true });
    assert.equal(calls[0].cmd, 'powershell.exe');
    assert.equal(calls[0].opts.env.SONARA_ADD_ORIGINS, EXTENSION_ORIGINS.join(','));
    assert.equal(calls[0].opts.env.A, '1');
    const script = calls[0].args.at(-1);
    assert.ok(!script.includes('chrome-extension'), 'origins never in the command text');
    assert.match(script, /SetEnvironmentVariable\('OLLAMA_ORIGINS', .*'User'\)/);
    assert.match(script, /GetEnvironmentVariable\('OLLAMA_ORIGINS','User'\)/); // merged with what the user has
    assert.deepEqual(await persistUserOrigins({ spawnImpl: mk('{"changed":false}') }), { ok: true, changed: false });
    assert.deepEqual(await persistUserOrigins({ spawnImpl: mk('oops') }), { ok: false });
    assert.deepEqual(await persistUserOrigins({ spawnImpl: () => { throw new Error('ENOENT'); } }), { ok: false });
    assert.deepEqual(await persistUserOrigins({ spawnImpl: mk(null), timeoutMs: 5 }), { ok: false });
  });

  test('stopWindowsOllama quits the tray app and the server by name, no shell', async () => {
    const calls = [];
    const spawnImpl = (cmd, args, opts) => { calls.push({ cmd, args, opts }); const c = new EventEmitter(); setTimeout(() => c.emit('exit', 128), 1); return c; };
    assert.deepEqual(await stopWindowsOllama({ spawnImpl }), { ok: true });
    assert.deepEqual(calls.map((c) => [c.cmd, ...c.args]), [['taskkill.exe', '/F', '/IM', 'ollama app.exe'], ['taskkill.exe', '/F', '/IM', 'ollama.exe']]);
    assert.ok(calls.every((c) => !c.opts.shell));
  });
});

describe('Set up free AI: routes (host only) and re-attaching after a reload', () => {
  let server;
  let port;
  let settings;
  const saved = [];
  let w;
  let tests = 0;
  const HOST = 'host-token';

  before(async () => {
    w = fakeWorld();
    let release;
    w.installerGate = new Promise((r) => { release = r; });
    w.holdInstallerFrom = 1;
    w.release = () => release();
    settings = { provider: 'auto', local: { backend: 'auto', model: null, ollamaUrl: OLLAMA, lmstudioUrl: 'http://127.0.0.1:1234' } };
    const planner = {
      getSettings: () => structuredClone(settings),
      setSettings: (next) => { settings = structuredClone(next); return structuredClone(settings); },
      async status() { return { provider: settings.provider, active: 'builtin', claude: false, local: { ollama: await w.status(), lmstudio: { running: false, models: [] }, selected: null } }; },
      async test() { tests++; return { ok: true, provider: 'local', backend: 'ollama', model: settings.local.model, ms: 900, spec: { label: 'Night drive' } }; },
      available: async () => false,
    };
    const auth = { isValidToken: (t) => t === HOST || t === 'phone', isHostToken: (t) => t === HOST };
    const handleApi = createApi({
      auth, hub: {}, library: {}, planner, youtube: {}, version: 'test', log: () => {},
      saveConfig: async (patch) => { saved.push(structuredClone(patch)); },
      ollamaOptions: {
        fetchImpl: w.fetch, spawnImpl: w.spawn, findBinary: w.findBinary, verifySignature: w.verify, runInstaller: w.runInstaller,
        platform: 'win32', tmpDir: freshTmp(), env: {}, pollMs: 5, binaryWaitMs: 200,
      },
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
  });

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

  test('no token → 401, a paired phone → 401, a LAN Host → 403; nothing starts', async () => {
    assert.equal((await request('POST', '/api/ai/setup', { token: null, body: {} })).status, 401);
    assert.equal((await request('POST', '/api/ai/setup', { token: 'phone', body: {} })).status, 401);
    assert.equal((await request('POST', '/api/ai/setup', { host: '192.168.1.20:4870', body: {} })).status, 403);
    assert.equal((await request('GET', '/api/ai/setup', { host: '192.168.1.20:4870' })).status, 403);
    assert.equal((await request('POST', '/api/ai/setup/cancel', { token: null, body: {} })).status, 401);
    const idle = await request('GET', '/api/ai/setup');
    assert.equal(idle.json.setup.state, 'idle');
    assert.equal(w.installerRequests.length, 0);
  });

  test('POST starts the job once; a reloaded page re-attaches with GET; the job finishes on the server', async () => {
    const a = await request('POST', '/api/ai/setup', { body: {} });
    assert.equal(a.status, 202);
    assert.equal(a.json.setup.state, 'running');
    await waitFor(async () => { const j = (await request('GET', '/api/ai/setup')).json.setup; return j.stage === 'download-ollama' && j.total > 0; });
    const again = await request('POST', '/api/ai/setup', { body: {} });
    assert.equal(again.json.setup.startedAt, a.json.setup.startedAt);
    // "Reload": a new page knows nothing and just asks.
    const mid = await request('GET', '/api/ai/setup');
    assert.equal(mid.json.setup.state, 'running');
    assert.equal(mid.json.setup.total, 40_000);
    assert.ok(mid.json.setup.percent > 0);
    // The Ollama info carries the job too (the Settings page reads one route on open).
    const info = await request('GET', '/api/ai/ollama');
    assert.equal(info.json.setup.state, 'running');
    assert.equal(info.json.canAutoInstall, true);
    w.release();
    const done = await waitFor(async () => {
      const s = (await request('GET', '/api/ai/setup')).json.setup;
      return s.state !== 'running' ? s : null;
    });
    assert.equal(done.state, 'done', JSON.stringify(done));
    assert.equal(settings.provider, 'local');
    assert.deepEqual(settings.local, { ...settings.local, backend: 'ollama', model: 'qwen2.5:3b' });
    assert.equal(saved.at(-1).ai.provider, 'local');
    assert.equal(tests, 1);
    assert.equal(done.test.label, 'Night drive');
  });

  test('cancel route: nothing running → not-running', async () => {
    const c = await request('POST', '/api/ai/setup/cancel', { body: {} });
    assert.equal(c.status, 200);
    assert.equal(c.json.ok, false);
    assert.equal(c.json.code, 'not-running');
  });
});

describe('autostart on server boot', () => {
  let dir;
  before(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'sonara-ai-autostart-')); });
  after(async () => { await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });

  async function boot(name, { ai, world, aiAutostart = true }) {
    const dataDir = path.join(dir, name);
    await mkdir(dataDir, { recursive: true });
    await writeFile(path.join(dataDir, 'config.json'), JSON.stringify({ musicDir: dir, ai }));
    const detect = async () => ({ ollama: await world.status(), lmstudio: { running: false, url: 'http://127.0.0.1:1234', models: [], error: 'not running' } });
    const app = await createServer({
      port: 0, host: '127.0.0.1', dataDir, musicDir: dir, fetchImpl: world.fetch, aiDetect: detect, log: () => {}, aiAutostart,
      ollamaOptions: {
        fetchImpl: world.fetch, spawnImpl: world.spawn, findBinary: world.findBinary, env: {}, pollMs: 5,
        verifySignature: async () => { throw new Error('must not verify'); },
        runInstaller: async () => { throw new Error('must not install'); },
      },
    });
    return app;
  }

  test('the saved setting uses Ollama and it is installed but stopped: started in the background, loopback only', async () => {
    const world = fakeWorld({ installed: true });
    const app = await boot('a', { ai: { provider: 'local', local: { backend: 'ollama', model: 'qwen2.5:3b' } }, world });
    try {
      const r = await app.aiAutostarted;
      assert.equal(r.ok, true);
      assert.equal(world.spawns.length, 1);
      assert.deepEqual(world.spawns[0].args, ['serve']);
      assert.equal(world.spawns[0].opts.env.OLLAMA_HOST, '127.0.0.1:11434');
      assert.match(world.spawns[0].opts.env.OLLAMA_ORIGINS, /chrome-extension:\/\/\*/);
      assert.equal(world.installerRequests.length, 0);
      assert.equal(world.pullBodies.length, 0);
    } finally { await app.close(); }
  });

  test('never downloads or installs, and leaves other settings alone', async () => {
    const cases = [
      ['b', { provider: 'auto', local: { backend: 'ollama' } }, fakeWorld({ installed: false }), 'not-installed'],
      ['c', { provider: 'auto', local: { backend: 'auto' } }, fakeWorld({ installed: true }), 'not-ollama'],
      ['d', { provider: 'claude', local: { backend: 'ollama' } }, fakeWorld({ installed: true }), 'not-ollama'],
      ['e', { provider: 'local', local: { backend: 'ollama' } }, fakeWorld({ installed: true, running: true }), 'running'],
    ];
    for (const [name, ai, world, why] of cases) {
      const app = await boot(name, { ai, world });
      try {
        const r = await app.aiAutostarted;
        assert.equal(r.skipped, why, name);
        assert.equal(world.spawns.length, 0, name);
        assert.equal(world.installerRequests.length, 0, name);
      } finally { await app.close(); }
    }
    // createServer() without aiAutostart (tests, embedding) never starts anything.
    const world = fakeWorld({ installed: true });
    const app = await boot('f', { ai: { provider: 'local', local: { backend: 'ollama' } }, world, aiAutostart: false });
    try {
      assert.equal((await app.aiAutostarted).skipped, 'off');
      assert.equal(world.spawns.length, 0);
    } finally { await app.close(); }
  });
});
