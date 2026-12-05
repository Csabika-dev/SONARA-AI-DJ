// Remix Studio runtime (server/remix/runtime.js): GPU detection, the PyTorch build choice, the one-click setup job
// (uv download + checksum, Python, venv, torch, packages, model + self-test), cancel, resume, and the worker client's
// line protocol. Everything is fake: no download, no uv, no Python, no nvidia-smi.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import {
  DOWNLOAD_BYTES, TORCH_INDEX, UV_ASSETS, createRemixRuntime, createWorkerClient, defaultRuntimeDir, parseNvidiaSmi,
  runCommand, scrubPaths, torchVariant,
} from '../server/remix/runtime.js';
import { sleep, waitFor } from './remix-fakes.js';

const roots = [];
after(async () => { for (const r of roots) await rm(r, { recursive: true, force: true }); });
async function tmp() {
  const d = await mkdtemp(path.join(os.tmpdir(), 'sonara-rt-'));
  roots.push(d);
  return d;
}

const RTX = 'NVIDIA GeForce RTX 5070 Ti Laptop GPU, 12.0, 12227, 576.88';

describe('pure helpers', () => {
  test('parseNvidiaSmi', () => {
    assert.deepEqual(parseNvidiaSmi(`${RTX}\n`), { name: 'NVIDIA GeForce RTX 5070 Ti Laptop GPU', computeCap: 12, memoryMb: 12227, driver: '576.88' });
    assert.deepEqual(parseNvidiaSmi('Quadro, [N/A], 4096, 470.1'), { name: 'Quadro', computeCap: null, memoryMb: 4096, driver: '470.1' });
    assert.equal(parseNvidiaSmi(''), null);
    assert.equal(parseNvidiaSmi('garbage'), null);
  });

  test('torchVariant: Blackwell → cu128; old cards → cu126; no GPU → CPU; macOS → default wheels', () => {
    assert.equal(torchVariant(parseNvidiaSmi(RTX), 'win32').variant, 'cu128');
    assert.equal(torchVariant(parseNvidiaSmi(RTX), 'win32').index, TORCH_INDEX.cu128);
    assert.equal(torchVariant({ name: 'x', computeCap: null }, 'linux').variant, 'cu128');
    assert.equal(torchVariant({ name: 'GTX 1060', computeCap: 6.1 }, 'win32').variant, 'cu126');
    assert.equal(torchVariant({ name: 'ancient', computeCap: 3.5 }, 'win32').variant, 'cpu');
    assert.equal(torchVariant(null, 'win32').variant, 'cpu');
    assert.equal(torchVariant(parseNvidiaSmi(RTX), 'darwin').variant, 'default');
  });

  test('scrubPaths removes absolute paths (they hold the account name)', () => {
    const t = scrubPaths('File "C:\\Users\\someone\\x.py", line 3; /home/someone/a.py and \\\\server\\share\\f');
    assert.doesNotMatch(t, /someone|server/);
    assert.match(t, /<path>/);
    assert.equal(scrubPaths('CUDA out of memory'), 'CUDA out of memory');
  });

  test('defaultRuntimeDir: LOCALAPPDATA on Windows, the data folder elsewhere', () => {
    assert.equal(defaultRuntimeDir({ dataDir: '/d', platform: 'win32', env: { LOCALAPPDATA: 'C:\\L' } }), 'C:\\L\\Sonara\\remix');
    assert.equal(defaultRuntimeDir({ dataDir: '/d', platform: 'linux', env: {} }), path.join('/d', 'remix-runtime'));
  });

  test('pinned uv archives have SHA-256 digests', () => {
    for (const a of Object.values(UV_ASSETS)) assert.match(a.sha256, /^[0-9a-f]{64}$/);
    assert.ok(UV_ASSETS['win32-x64']);
  });
});

// ---------------------------------------------------------------------------------------------- fake processes

function fakeChild() {
  const c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.pid = 4242;
  c.killed = false;
  c.stdin = { write: (t) => { c.emit('stdin', t); return true; }, end: () => {} };
  c.kill = () => { if (c.killed) return; c.killed = true; setTimeout(() => { c.emit('exit', null); c.emit('close', null); }, 1); };
  c.exit = (code, out = '', err = '') => setTimeout(() => {
    if (out) c.stdout.emit('data', Buffer.from(out));
    if (err) c.stderr.emit('data', Buffer.from(err));
    c.emit('exit', code);
    c.emit('close', code);
  }, 1);
  return c;
}

/** A fake worker process: answers ping/selftest/separate per `behaviour`. */
function workerProcess(world) {
  const c = fakeChild();
  world.workers.push(c);
  setTimeout(() => c.stdout.emit('data', Buffer.from('{"type":"ready","protocol":1}\n')), 1);
  c.on('stdin', (text) => {
    for (const line of String(text).split('\n').filter(Boolean)) {
      const req = JSON.parse(line);
      world.workerRequests.push(req.cmd);
      const send = (o) => c.stdout.emit('data', Buffer.from(`${JSON.stringify({ id: req.id, ...o })}\n`));
      if (req.cmd === 'ping') send({ type: 'result', result: { protocol: 1 } });
      else if (req.cmd === 'selftest') {
        if (world.holdSelftest) return; // never answers (cancel test)
        send({ type: 'progress', stage: 'model', frac: 1 });
        if (world.holdAfterModel) return; // the model is loaded, the self-test never ends
        send({ type: 'progress', stage: 'selftest', frac: 0.5 });
        if (world.selftestError) send({ type: 'error', code: 'model', message: 'Could not download the separation model: C:\\Users\\someone\\x' });
        else send({ type: 'result', result: { device: world.device, gpu: 'NVIDIA GeForce RTX 5070 Ti Laptop GPU', torch: '2.8.0+cu128', cuda: '12.8', speed: 31.5, modelSource: 'dl.fbaipublicfiles.com' } });
      } else send({ type: 'error', code: 'bad-request', message: 'Unknown command' });
    }
  });
  return c;
}

/** A fake computer for the setup job. */
function fakeComputer(root, { gpu = RTX, uvOnPath = false } = {}) {
  const world = {
    calls: [], workers: [], workerRequests: [], device: 'cuda', torch: null, pkgs: false, holdStep: null, failStep: null,
    holdSelftest: false, holdAfterModel: false, selftestError: false, fetches: 0,
  };
  const archive = Buffer.from('pretend this is a uv zip');
  world.uvAssets = { 'win32-x64': { file: 'uv-test.zip', sha256: createHash('sha256').update(archive).digest('hex') } };
  world.fetch = async (url) => {
    world.fetches += 1;
    assert.match(url, /^https:\/\/github\.com\/astral-sh\/uv\/releases\/download\/.+\/uv-test\.zip$/);
    return new Response(world.badArchive ? Buffer.from('tampered') : archive, { status: 200, headers: { 'content-length': String(world.badArchive ? 8 : archive.length), etag: '"x"' } });
  };
  world.spawn = (bin, args = [], opts = {}) => {
    const name = path.basename(String(bin)).toLowerCase();
    const call = { name, args: [...args], env: opts.env };
    world.calls.push(call);
    if (name === 'nvidia-smi') {
      const c = fakeChild();
      if (gpu) c.exit(0, `${gpu}\n`); else setTimeout(() => c.emit('error', Object.assign(new Error('spawn nvidia-smi ENOENT'), { code: 'ENOENT' })), 1);
      return c;
    }
    if (name === 'tar') {
      const c = fakeChild();
      const out = args[args.indexOf('-C') + 1];
      writeFile(path.join(out, 'uv.exe'), 'uv').then(() => c.exit(0));
      return c;
    }
    if (name === 'uv.exe') {
      const c = fakeChild();
      const step = args[0] === 'python' ? 'python' : args[0] === 'venv' ? 'venv' : args.includes('demucs>=4.1,<5') ? 'packages' : 'torch';
      call.step = step;
      const pythonDir = path.join(root, 'rt', 'python', 'cpython-3.12.14-windows-x86_64-none');
      const putPython = () => mkdir(pythonDir, { recursive: true }).then(() => writeFile(path.join(pythonDir, 'python.exe'), 'py'));
      if (step === 'python' && world.pythonInstalledDespiteError) {
        // uv installs Python, then fails on the minor-version link (a junction Windows refuses to follow).
        putPython().then(() => c.exit(2, '', 'error: Missing expected target directory for Python minor version link at C:\\Users\\someone\\x'));
        return c;
      }
      if (step === 'python' && world.failStep !== 'python') {
        putPython().then(() => c.exit(0));
        return c;
      }
      if (world.failStep === step) { c.exit(1, '', `error: something failed in C:\\Users\\someone\\AppData\nerror: ${step} broke`); return c; }
      if (world.holdStep === step) return c; // runs until killed
      const finish = async () => {
        if (step === 'venv') {
          const venv = args[args.length - 1];
          await mkdir(path.join(venv, 'Scripts'), { recursive: true });
          await writeFile(path.join(venv, 'Scripts', 'python.exe'), 'py');
        }
        if (step === 'torch') world.torch = args.includes(TORCH_INDEX.cu128) ? '2.8.0+cu128 12.8' : '2.8.0+cpu None';
        if (step === 'packages') world.pkgs = true;
        c.exit(0);
      };
      finish();
      return c;
    }
    if (name === 'python.exe') {
      if (args[0] === '-I' && args[1] === '-c') {
        const c = fakeChild();
        if (args[2] === 'print("ok")') { if (world.brokenPython) c.exit(1, '', 'cannot start'); else c.exit(0, 'ok\n'); return c; }
        if (args[2].includes('import torch')) { if (world.torch) c.exit(0, world.torch); else c.exit(1, '', 'ModuleNotFoundError'); }
        else if (world.pkgs) c.exit(0, 'ok\n'); else c.exit(1, '', 'ModuleNotFoundError');
        return c;
      }
      return workerProcess(world);
    }
    throw Object.assign(new Error(`spawn ${bin} ENOENT`), { code: 'ENOENT' });
  };
  world.runtime = (extra = {}) => createRemixRuntime({
    dataDir: root, runtimeDir: path.join(root, 'rt'), spawnImpl: world.spawn, fetchImpl: world.fetch, platform: 'win32', arch: 'x64',
    env: { PATH: uvOnPath ? path.join(root, 'tools') : '' }, uvAssets: world.uvAssets, setPriorityImpl: () => {}, ...extra,
  });
  return world;
}

const finished = (rt) => waitFor(() => { const s = rt.setupState(); return s.state !== 'running' ? s : null; });

describe('setup job', () => {
  test('a clean machine with an NVIDIA GPU: uv download + checksum, Python, venv, CUDA torch, Demucs, model, self-test', async () => {
    const root = await tmp();
    const world = fakeComputer(root);
    const rt = world.runtime();
    const before = await rt.state();
    assert.equal(before.installed, false);
    assert.equal(before.variant, 'cu128');
    assert.equal(before.download.gpu, true);
    assert.equal(before.download.bytes, DOWNLOAD_BYTES.cuda + DOWNLOAD_BYTES.model);
    assert.match(before.model.weights, /personal use/);
    const started = rt.setup();
    assert.equal(started.state, 'running');
    const done = await finished(rt);
    assert.equal(done.state, 'done', JSON.stringify(done.error));
    assert.equal(done.percent, 100);
    assert.deepEqual(done.plan, ['check', 'gpu', 'download-uv', 'python', 'venv', 'torch', 'packages', 'model', 'selftest']);
    assert.equal(done.variant, 'cu128');
    assert.equal(done.gpu.computeCap, 12);
    assert.equal(done.test.device, 'cuda');
    assert.equal(done.test.speed, 31.5);
    const torchCall = world.calls.find((c) => c.step === 'torch');
    assert.ok(torchCall.args.includes('--index-url') && torchCall.args.includes(TORCH_INDEX.cu128));
    assert.ok(torchCall.args.includes('torch>=2.7'), 'Blackwell needs torch 2.7+');
    const pyCall = world.calls.find((c) => c.step === 'python');
    assert.equal(pyCall.env.UV_PYTHON_PREFERENCE, 'only-managed');
    assert.ok(pyCall.env.UV_PYTHON_INSTALL_DIR.startsWith(path.join(root, 'rt')));
    const after = await rt.state();
    assert.equal(after.installed, true);
    assert.equal(after.device, 'cuda');
    assert.ok(!JSON.stringify(after).includes(root), 'no absolute paths for the page');
    const marker = JSON.parse(await readFile(path.join(root, 'rt', 'runtime.json'), 'utf8'));
    assert.equal(marker.ok, true);
    assert.equal(rt.ready, true);
    assert.equal(rt.device, 'cuda');
    rt.stop();
  });

  test('no NVIDIA GPU: CPU wheels; a second press with everything in place only re-runs the self-test', async () => {
    const root = await tmp();
    const world = fakeComputer(root, { gpu: null });
    world.device = 'cpu';
    const rt = world.runtime();
    rt.setup();
    const done = await finished(rt);
    assert.equal(done.state, 'done', JSON.stringify(done.error));
    const torchCall = world.calls.find((c) => c.step === 'torch');
    assert.ok(torchCall.args.includes(TORCH_INDEX.cpu));
    assert.ok(torchCall.args.includes('torch'));
    const uvCalls = world.calls.filter((c) => c.name === 'uv.exe').length;
    rt.setup();
    const again = await finished(rt);
    assert.equal(again.state, 'done');
    assert.deepEqual(again.plan, ['check', 'gpu', 'model', 'selftest']);
    assert.equal(world.calls.filter((c) => c.name === 'uv.exe').length, uvCalls, 'nothing reinstalled');
    assert.equal(world.fetches, 1);
    rt.stop();
  });

  test('a tampered uv archive is refused (checksum) and deleted', async () => {
    const root = await tmp();
    const world = fakeComputer(root);
    world.badArchive = true;
    const rt = world.runtime();
    rt.setup();
    const done = await finished(rt);
    assert.equal(done.state, 'error');
    assert.equal(done.error.code, 'checksum');
    assert.ok(!existsSync(path.join(root, 'rt', 'download', 'uv-test.zip')));
    assert.ok(!world.calls.some((c) => c.name === 'tar'), 'never unpacked');
  });

  test('a failing step stops with a message without paths; pressing again continues where it stopped', async () => {
    const root = await tmp();
    const world = fakeComputer(root);
    world.failStep = 'packages';
    const rt = world.runtime();
    rt.setup();
    const failed = await finished(rt);
    assert.equal(failed.state, 'error');
    assert.equal(failed.error.code, 'packages');
    assert.match(failed.error.message, /Could not install Demucs/);
    assert.doesNotMatch(failed.error.message, /someone/);
    world.failStep = null;
    rt.setup();
    const done = await finished(rt);
    assert.equal(done.state, 'done');
    assert.deepEqual(done.plan, ['check', 'gpu', 'packages', 'model', 'selftest'], 'uv found in the runtime folder, torch kept');
    rt.stop();
  });

  test('uv fails on the Python version link but Python works: the venv is made from the interpreter path', async () => {
    const root = await tmp();
    const world = fakeComputer(root);
    world.pythonInstalledDespiteError = true;
    const rt = world.runtime();
    rt.setup();
    const done = await finished(rt);
    assert.equal(done.state, 'done');
    const venv = world.calls.find((c) => c.step === 'venv');
    assert.match(venv.args[2], /cpython-3\.12\.14-windows-x86_64-none[\\/]python\.exe$/, 'venv uses the full interpreter path');
    rt.stop();
  });

  test('uv fails and the installed Python does not start: a clear error, no venv attempt', async () => {
    const root = await tmp();
    const world = fakeComputer(root);
    world.pythonInstalledDespiteError = true;
    world.brokenPython = true;
    const rt = world.runtime();
    rt.setup();
    const failed = await finished(rt);
    assert.equal(failed.state, 'error');
    assert.equal(failed.error.code, 'python');
    assert.match(failed.error.message, /Could not install Python/);
    assert.doesNotMatch(failed.error.message, /someone/);
    assert.equal(world.calls.filter((c) => c.step === 'venv').length, 0);
    rt.stop();
  });

  test('cancel during the torch install kills it; cancel during the self-test stops the worker', async () => {
    const root = await tmp();
    const world = fakeComputer(root);
    world.holdStep = 'torch';
    const rt = world.runtime();
    rt.setup();
    await waitFor(() => rt.setupState().stage === 'torch');
    assert.equal(rt.cancelSetup().ok, true);
    assert.equal(rt.setupState().state, 'cancelled');
    assert.equal(rt.cancelSetup().ok, false);
    await sleep(10);
    world.holdStep = null;
    world.holdSelftest = true;
    rt.setup();
    await waitFor(() => world.workerRequests.includes('selftest'));
    assert.equal(rt.cancelSetup().ok, true);
    await waitFor(() => world.workers.at(-1).killed);
    assert.equal(rt.ready, false);
    assert.equal(rt.setupState().state, 'cancelled');
  });

  test('a self-test failure is reported without paths; jobs refuse before the setup finished', async () => {
    const root = await tmp();
    const world = fakeComputer(root);
    world.selftestError = true;
    const rt = world.runtime();
    await assert.rejects(rt.ensureWorker(), { code: 'not-installed' });
    rt.setup();
    const done = await finished(rt);
    assert.equal(done.state, 'error');
    assert.equal(done.error.code, 'model');
    assert.doesNotMatch(done.error.message, /someone/);
    rt.stop();
  });
});

describe('worker client', () => {
  function scripted(handler) {
    const children = [];
    const spawnImpl = () => {
      const c = fakeChild();
      children.push(c);
      setTimeout(() => c.stdout.emit('data', Buffer.from('noise from a library\n{"type":"ready","protocol":1}\n')), 1);
      c.on('stdin', (text) => {
        const req = JSON.parse(String(text).trim());
        handler(req, (o) => c.stdout.emit('data', Buffer.from(`${JSON.stringify({ id: req.id, ...o })}\n`)), c);
      });
      return c;
    };
    return { children, spawnImpl };
  }

  test('request/response with progress lines split across chunks; one request at a time', async () => {
    const { children, spawnImpl } = scripted((req, send, c) => {
      const line = `${JSON.stringify({ id: req.id, type: 'progress', stage: 'separate', frac: 0.5 })}\n`;
      c.stdout.emit('data', Buffer.from(line.slice(0, 10)));
      c.stdout.emit('data', Buffer.from(line.slice(10)));
      setTimeout(() => send({ type: 'result', result: { ok: 1, cmd: req.cmd } }), 5);
    });
    const prios = [];
    const w = createWorkerClient({ spawnImpl, python: 'py', env: {}, setPriorityImpl: (pid, v) => prios.push(v) });
    w.setPriority('below-normal');
    const seen = [];
    const p = w.request('separate', { a: 1 }, { onProgress: (x) => seen.push(x) });
    await assert.rejects(w.request('render'), { code: 'busy' });
    assert.deepEqual(await p, { ok: 1, cmd: 'separate' });
    assert.deepEqual(seen, [{ stage: 'separate', frac: 0.5 }]);
    assert.equal(children.length, 1);
    assert.equal(prios.length, 1, 'priority applied to the running process');
    assert.equal(w.priority, 'below-normal');
    w.stop();
  });

  test('errors carry a code and no paths; cancel kills the process; a crash rejects; the next request restarts', async () => {
    let mode = 'error';
    const { children, spawnImpl } = scripted((req, send, c) => {
      if (mode === 'error') send({ type: 'error', code: 'decode', message: 'cannot read C:\\Users\\someone\\Music\\a.mp3' });
      else if (mode === 'crash') c.exit(3, '', 'Traceback in /home/someone/x.py');
      // 'hang': never answers
    });
    const logs = [];
    const w = createWorkerClient({ spawnImpl, python: 'py', env: {}, setPriorityImpl: () => {}, log: (l, m) => logs.push(m) });
    const err = await w.request('separate').catch((e) => e);
    assert.equal(err.code, 'decode');
    assert.doesNotMatch(err.message, /someone/);
    mode = 'hang';
    const ctrl = new AbortController();
    const hung = w.request('separate', {}, { signal: ctrl.signal });
    await sleep(10);
    ctrl.abort();
    await assert.rejects(hung, { code: 'aborted' });
    assert.equal(children[0].killed, true);
    assert.equal(w.running, false);
    mode = 'crash';
    await assert.rejects(w.request('separate'), { code: 'worker-crashed' });
    assert.equal(children.length, 2, 'the cancelled process is gone; the crash happened in a new one');
    assert.ok(logs.every((m) => !m.includes('someone')));
  });

  test('stops itself after the idle time (frees graphics memory)', async () => {
    const { children, spawnImpl } = scripted((req, send) => send({ type: 'result', result: {} }));
    const w = createWorkerClient({ spawnImpl, python: 'py', env: {}, idleMs: 20, setPriorityImpl: () => {} });
    await w.request('ping');
    assert.equal(w.running, true);
    await waitFor(() => !w.running);
    assert.equal(children[0].killed, true);
  });

  test('runCommand: exit codes, spawn errors, abort', async () => {
    const ok = await runCommand(() => { const c = fakeChild(); c.exit(0, 'hi'); return c; }, 'x', []);
    assert.deepEqual([ok.code, ok.stdout], [0, 'hi']);
    const bad = await runCommand(() => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }); }, 'x', []);
    assert.equal(bad.error.code, 'ENOENT');
    const ctrl = new AbortController();
    const p = runCommand(() => fakeChild(), 'x', [], { signal: ctrl.signal });
    ctrl.abort();
    assert.equal((await p).aborted, true);
  });
});

describe('setup job: progress and reinstalls', () => {
  test('"model loaded" does not fill the bar: the self-test still has its share', async () => {
    const root = await tmp();
    const world = fakeComputer(root);
    world.holdAfterModel = true;
    const rt = world.runtime();
    rt.setup();
    await waitFor(() => rt.setupState().stage === 'selftest');
    await sleep(10);
    const s = rt.setupState();
    assert.equal(s.state, 'running');
    assert.ok(s.percent < 100, `percent ${s.percent} before the self-test ran`);
    rt.cancelSetup();
    rt.stop();
  });

  test('a reinstall that fails leaves the engine "not installed" (no half-installed environment in use)', async () => {
    const root = await tmp();
    const world = fakeComputer(root);
    const rt = world.runtime();
    rt.setup();
    assert.equal((await finished(rt)).state, 'done');
    assert.equal(rt.ready, true);
    // The PyTorch build must be replaced (e.g. another GPU variant) and that install fails.
    world.torch = '2.8.0+cpu None';
    world.failStep = 'torch';
    rt.setup();
    const failed = await finished(rt);
    assert.equal(failed.state, 'error');
    assert.equal(rt.ready, false);
    assert.equal(rt.device, null);
    assert.ok(!existsSync(path.join(root, 'rt', 'runtime.json')));
    assert.equal((await rt.state()).installed, false);
    await assert.rejects(rt.ensureWorker(), { code: 'not-installed' });
    world.failStep = null;
    rt.setup();
    assert.equal((await finished(rt)).state, 'done');
    assert.equal(rt.ready, true);
    rt.stop();
  });
});
