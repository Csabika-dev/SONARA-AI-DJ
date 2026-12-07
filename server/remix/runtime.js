// Remix Studio runtime (docs/REMIX.md, plan D1): a managed Python with PyTorch (CUDA on NVIDIA GPUs, CPU otherwise),
// Demucs and the DSP libraries, installed by ONE explicit "Set up remix engine" click, plus the long-lived sidecar
// worker (server/remix/worker.py) that the job queue talks to over stdin/stdout. Mirrors server/ollama-setup.js:
// one server-owned job with weighted stages, a stale-ctrl guard, cancel, and steps that are skipped when already done
// (pressing the button again continues). Nothing is downloaded or installed unless the host page asks for it.
//
// Where it lives: <LOCALAPPDATA>/Sonara/remix on Windows, <dataDir>/remix-runtime elsewhere (config.remix.runtimeDir
// overrides). Absolute paths never reach the page or the log: they usually contain the OS account name.

import { spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadFile, spawnErrorText } from '../ollama-setup.js';

export const UV_VERSION = '0.13.13';
/** uv release archives with their published SHA-256 (GitHub release asset digests for UV_VERSION). */
export const UV_ASSETS = Object.freeze({
  'win32-x64': Object.freeze({ file: 'uv-x86_64-pc-windows-msvc.zip', sha256: 'b656d0fee47bfac6d2656743c74131b248aaadcfa7359fa0b0c05b07d8ed576a' }),
  'win32-arm64': Object.freeze({ file: 'uv-aarch64-pc-windows-msvc.zip', sha256: 'c01879cbb34ff21add63abe9a3ff44ce164eebf630b559b9a0fc3776604a86b9' }),
  'win32-ia32': Object.freeze({ file: 'uv-i686-pc-windows-msvc.zip', sha256: 'f8be9a4d1ed5bd928eada85dbffe75a8b4acbc080716a8f0e1f492d9e0607c39' }),
  'linux-x64': Object.freeze({ file: 'uv-x86_64-unknown-linux-gnu.tar.gz', sha256: 'f5721ccf97321af0b405ca7d615a830a332848e3dfb293bcd93e95c829ab37a9' }),
  'darwin-x64': Object.freeze({ file: 'uv-x86_64-apple-darwin.tar.gz', sha256: '3d03adbdd9f943190a6cc21042396d084f5389a2f2fdeea947616ed8f39d90f5' }),
  'darwin-arm64': Object.freeze({ file: 'uv-aarch64-apple-darwin.tar.gz', sha256: '9e859ab62a9ad9a37ad8f33bb6982fd1529f1d6cd166355b77eb30fec703a5e5' }),
});
export const uvUrl = (file) => `https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${file}`;
export const UV_MANUAL_URL = 'https://docs.astral.sh/uv/getting-started/installation/';
export const PYTHON_VERSION = '3.12';
/** PyTorch wheel indexes. cu128 (torch 2.7+) is the first build with Blackwell (sm_120) kernels. */
export const TORCH_INDEX = Object.freeze({
  cu128: 'https://download.pytorch.org/whl/cu128',
  cu126: 'https://download.pytorch.org/whl/cu126',
  cpu: 'https://download.pytorch.org/whl/cpu',
});
export const PACKAGES = Object.freeze(['demucs>=4.1,<5', 'soundfile>=0.12', 'pedalboard>=0.9', 'numpy']);
/** Rough download sizes for the notice next to the button (torch CUDA wheels are big). */
export const DOWNLOAD_BYTES = Object.freeze({ cuda: 3_800_000_000, cpu: 900_000_000, model: 84_000_000 });
export const MODEL_NOTICE = Object.freeze({
  name: 'Demucs v4 (htdemucs)',
  url: 'https://github.com/adefossez/demucs',
  code: 'MIT',
  weights: 'unspecified by the author (trained partly on research-only data): personal use only, downloaded on first use, never bundled',
});
export const WORKER_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'worker.py');
export const WORKER_IDLE_MS = 60_000;
export const PROTOCOL = 1;

/** How much of the bar each stage fills (relative; only the stages this run needs count). */
export const STAGE_WEIGHTS = Object.freeze({
  check: 1, gpu: 1, 'download-uv': 3, python: 6, venv: 1, torch: 62, packages: 14, model: 6, selftest: 6,
});
/** Typical seconds per stage, for a bar that keeps moving while a step reports nothing. */
const EXPECTED_S = Object.freeze({ python: 40, venv: 5, torch: 420, packages: 90, model: 30, selftest: 30 });
const STEP_TIMEOUT_MS = Object.freeze({ python: 15 * 60_000, venv: 5 * 60_000, torch: 120 * 60_000, packages: 60 * 60_000, probe: 2 * 60_000 });
const UV_MAX_BYTES = 200 * 1024 * 1024;
const MAX_LINE = 1024 * 1024;

const clip = (s, n = 200) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** Replaces absolute paths in text from a child process (they contain the OS account name). */
export function scrubPaths(text) {
  return String(text ?? '')
    .replace(/[A-Za-z]:[\\/][^\s'",;)]*/g, '<path>')
    .replace(/\\\\[^\s'",;)]+/g, '<path>')
    .replace(/(?:^|(?<=[\s'"(=]))\/(?:home|Users|tmp|var|mnt|opt|root|private)\/[^\s'",;)]*/g, '<path>');
}

/** Default runtime folder (see the header). */
export function defaultRuntimeDir({ dataDir, platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || (homedir ? path.win32.join(homedir, 'AppData', 'Local') : null);
    if (local) return path.win32.join(local, 'Sonara', 'remix');
  }
  return path.join(dataDir, 'remix-runtime');
}

/**
 * Parses `nvidia-smi --query-gpu=name,compute_cap,memory.total,driver_version --format=csv,noheader,nounits`.
 * → { name, computeCap: number|null, memoryMb: number|null, driver } | null (first GPU)
 */
export function parseNvidiaSmi(text) {
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const parts = line.split(',').map((p) => p.trim());
    if (parts.length < 2 || !parts[0] || /^name$/i.test(parts[0])) continue;
    const cap = Number(parts[1]);
    const mem = Number(parts[2]);
    return {
      name: clip(parts[0], 80),
      computeCap: Number.isFinite(cap) && cap > 0 ? cap : null,
      memoryMb: Number.isFinite(mem) && mem > 0 ? mem : null,
      driver: clip(parts[3] || '', 20) || null,
    };
  }
  return null;
}

/**
 * Which PyTorch build to install. NVIDIA GPU: cu128 (Blackwell sm_120 and everything from Volta on; also when the
 * compute capability is unknown), cu126 for older Maxwell/Pascal cards the cu128 builds dropped. Otherwise CPU
 * (macOS: the default PyPI wheels, which include Apple's GPU backend).
 * → { variant: 'cu128'|'cu126'|'cpu'|'default', index: url|null, gpu }
 */
export function torchVariant(gpu, platform = process.platform) {
  if (platform === 'darwin') return { variant: 'default', index: null, gpu: null };
  if (gpu) {
    if (gpu.computeCap !== null && gpu.computeCap < 5) return { variant: 'cpu', index: TORCH_INDEX.cpu, gpu };
    if (gpu.computeCap !== null && gpu.computeCap < 7) return { variant: 'cu126', index: TORCH_INDEX.cu126, gpu };
    return { variant: 'cu128', index: TORCH_INDEX.cu128, gpu };
  }
  return { variant: 'cpu', index: TORCH_INDEX.cpu, gpu: null };
}

export const torchPackages = (variant) => (variant === 'cu128' || variant === 'cu126' ? ['torch>=2.7'] : ['torch']);

/** SHA-256 of a file (hex). */
export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(file).on('error', reject).on('data', (d) => hash.update(d)).on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Runs a program (no shell; arguments as a list) and collects the end of its output.
 * → Promise<{ code, stdout, stderr, error? }>; never throws. Aborting `signal` kills it ({ code: null, aborted }).
 */
export function runCommand(spawnImpl, bin, args, { env, signal, timeoutMs = STEP_TIMEOUT_MS.probe, cwd } = {}) {
  return new Promise((resolve) => {
    let child;
    let out = '';
    let err = '';
    let settled = false;
    const keep = (buf, d) => (buf + String(d)).slice(-16_384);
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve({ stdout: out, stderr: err, ...v });
    };
    const kill = () => { try { child?.kill?.(); } catch { /* gone */ } };
    const onAbort = () => { kill(); done({ code: null, aborted: true }); };
    const timer = setTimeout(() => { kill(); done({ code: null, timedOut: true }); }, timeoutMs);
    if (signal?.aborted) { done({ code: null, aborted: true }); return; }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      child = spawnImpl(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env, cwd });
    } catch (e) {
      done({ code: null, error: e });
      return;
    }
    child.stdout?.on?.('data', (d) => { out = keep(out, d); });
    child.stderr?.on?.('data', (d) => { err = keep(err, d); });
    child.on?.('error', (e) => done({ code: null, error: e }));
    child.on?.('close', (code) => done({ code }));
  });
}

/** A fresh, idle setup job. */
export function idleRuntimeSetup() {
  return {
    state: 'idle', stage: null, plan: [], percent: 0, completed: 0, total: 0, cancellable: false,
    variant: null, gpu: null, error: null, manual: null, test: null, startedAt: null, finishedAt: null,
  };
}

/**
 * The sidecar process: one request at a time, JSON lines both ways, killed on cancel, gone after `idleMs` without
 * work (frees the graphics memory). → { request(cmd, args, { onProgress, signal }), stop(), setPriority(level),
 * get running, get busy }
 */
export function createWorkerClient({ spawnImpl, python, script = WORKER_SCRIPT, env, idleMs = WORKER_IDLE_MS, log = () => {}, setPriorityImpl = os.setPriority }) {
  let child = null;
  let ready = null;
  let buf = '';
  let pending = null; // { id, resolve, reject, onProgress }
  let starting = false;
  let idleTimer = null;
  let seq = 0;
  let stderrTail = '';
  let priority = 'normal';

  const fail = (code, message) => Object.assign(new Error(message), { code });

  function applyPriority() {
    if (!child?.pid) return;
    const p = os.constants?.priority || {};
    const value = priority === 'below-normal' ? (p.PRIORITY_BELOW_NORMAL ?? 10) : (p.PRIORITY_NORMAL ?? 0);
    try { setPriorityImpl(child.pid, value); } catch { /* not allowed: keep the current priority */ }
  }

  function onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') { ready?.resolve?.(msg); return; }
    if (!pending || msg.id !== pending.id) return;
    if (msg.type === 'progress') {
      try { pending.onProgress?.({ stage: String(msg.stage || ''), frac: Number(msg.frac) || 0 }); } catch { /* the job decides */ }
      return;
    }
    const p = pending;
    pending = null;
    armIdle();
    if (msg.type === 'result') p.resolve(msg.result ?? {});
    else p.reject(fail(typeof msg.code === 'string' ? msg.code.slice(0, 30) : 'internal', clip(scrubPaths(msg.message || 'The remix engine failed'), 300)));
  }

  function start() {
    if (child) return ready.promise;
    let resolveReady;
    let rejectReady;
    const promise = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });
    promise.catch(() => {});
    ready = { promise, resolve: resolveReady, reject: rejectReady };
    buf = '';
    stderrTail = '';
    try {
      child = spawnImpl(python, ['-u', '-X', 'utf8', script], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env });
    } catch (err) {
      child = null;
      rejectReady(fail('spawn', spawnErrorText(err, 'the remix engine')));
      return promise;
    }
    const me = child;
    me.stdout?.on?.('data', (d) => {
      buf += String(d);
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) onLine(line);
      }
      if (buf.length > MAX_LINE) buf = '';
    });
    me.stderr?.on?.('data', (d) => { stderrTail = (stderrTail + String(d)).slice(-4096); });
    me.on?.('error', (err) => gone(me, fail('spawn', spawnErrorText(err, 'the remix engine'))));
    me.on?.('exit', (code) => gone(me, fail('worker-crashed', `The remix engine stopped unexpectedly (exit code ${code})`)));
    applyPriority();
    return promise;
  }

  function gone(me, err) {
    if (child !== me) return;
    child = null;
    clearTimeout(idleTimer);
    ready?.reject?.(err);
    const tail = scrubPaths(stderrTail).split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
    if (tail && err.code !== 'stopped') log('warn', `Remix engine: ${clip(tail, 400)}`);
    if (pending) {
      const p = pending;
      pending = null;
      p.reject(err);
    }
  }

  function armIdle() {
    clearTimeout(idleTimer);
    if (!child) return;
    idleTimer = setTimeout(() => { if (!pending) stop(); }, idleMs);
    idleTimer.unref?.();
  }

  async function request(cmd, args = {}, { onProgress, signal } = {}) {
    if (pending || starting) throw fail('busy', 'The remix engine is busy');
    if (signal?.aborted) throw fail('aborted', 'Cancelled');
    clearTimeout(idleTimer);
    starting = true; // set synchronously: a second request while the process starts is refused too
    try {
      await start();
    } finally {
      starting = false;
    }
    if (signal?.aborted) throw fail('aborted', 'Cancelled');
    const me = child;
    if (!me) throw fail('worker-crashed', 'The remix engine stopped unexpectedly');
    const id = `r${++seq}`;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (pending?.id !== id) return;
        pending = null;
        reject(fail('aborted', 'Cancelled'));
        stop(); // the only way to interrupt a separation; the next request starts a new worker
      };
      pending = {
        id, onProgress,
        resolve: (v) => { signal?.removeEventListener?.('abort', onAbort); resolve(v); },
        reject: (e) => { signal?.removeEventListener?.('abort', onAbort); reject(e); },
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      try {
        me.stdin.write(`${JSON.stringify({ id, cmd, args })}\n`);
      } catch {
        pending = null;
        reject(fail('worker-crashed', 'The remix engine stopped unexpectedly'));
      }
    });
  }

  function stop() {
    clearTimeout(idleTimer);
    const me = child;
    if (!me) return;
    gone(me, fail('stopped', 'The remix engine was stopped'));
    try { me.stdin?.end?.(); } catch { /* closed */ }
    try { me.kill?.(); } catch { /* gone */ }
  }

  return {
    request,
    stop,
    setPriority(level) {
      priority = level === 'below-normal' ? 'below-normal' : 'normal';
      applyPriority();
    },
    get running() { return Boolean(child); },
    get busy() { return Boolean(pending || starting); },
    get priority() { return priority; },
  };
}

/**
 * createRemixRuntime({ dataDir, runtimeDir, spawnImpl, fetchImpl, platform, arch, env, log, ... }) → {
 *   state() → RemixRuntimeState (for the page; no paths),
 *   setup() → job snapshot, cancelSetup() → { ok, setup }, setupState() → job,
 *   ensureWorker() → worker client (throws { code: 'not-installed' } before setup),
 *   detectGpu({ refresh }) → gpu | null, stop(), get ready, get device
 * }
 */
export function createRemixRuntime({
  dataDir,
  runtimeDir = null,
  spawnImpl = nodeSpawn,
  fetchImpl = globalThis.fetch,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  log = () => {},
  workerScript = WORKER_SCRIPT,
  workerIdleMs = WORKER_IDLE_MS,
  setPriorityImpl = os.setPriority,
  findUv = null, // async () => absolute uv path | null (default: the runtime's own bin/, then PATH)
  uvAssets = UV_ASSETS, // tests use their own archive + checksum
  stallMs,
  cpuThreads = () => null, // () => processor threads the worker may use (server/hardware.js), or null: PyTorch's default
} = {}) {
  const root = runtimeDir || defaultRuntimeDir({ dataDir, platform, env });
  const p = platform === 'win32' ? path.win32 : path;
  const dirs = {
    root,
    bin: p.join(root, 'bin'),
    python: p.join(root, 'python'),
    venv: p.join(root, 'venv'),
    cache: p.join(root, 'cache'),
    models: p.join(root, 'models'),
    download: p.join(root, 'download'),
  };
  const markerFile = p.join(root, 'runtime.json');
  const venvPython = platform === 'win32' ? p.join(dirs.venv, 'Scripts', 'python.exe') : p.join(dirs.venv, 'bin', 'python');
  const uvExe = platform === 'win32' ? 'uv.exe' : 'uv';

  let marker = null; // runtime.json: { ok, variant, device, gpu, torch, cuda, speed, model, installedAt }
  let markerLoaded = false;
  let gpuCache; // undefined = not probed
  let worker = null;

  const uvEnv = () => ({
    ...env,
    UV_PYTHON_INSTALL_DIR: dirs.python,
    UV_CACHE_DIR: dirs.cache,
    UV_PYTHON_PREFERENCE: 'only-managed',
    UV_NO_CONFIG: '1',
    UV_LINK_MODE: 'copy',
    UV_NO_PROGRESS: '1',
  });
  const threadEnv = () => {
    let n = null;
    try { n = cpuThreads(); } catch { /* no profile yet */ }
    if (!Number.isInteger(n) || n < 1) return {};
    // Read by PyTorch at import: on the processor the separation leaves a core or two for the decks.
    return { OMP_NUM_THREADS: String(n), MKL_NUM_THREADS: String(n) };
  };
  const workerEnv = () => ({
    ...env,
    ...threadEnv(),
    TORCH_HOME: dirs.models,
    HF_HOME: p.join(dirs.models, 'hf'),
    HF_HUB_DISABLE_TELEMETRY: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  });

  async function isFile(file) {
    try { return (await stat(file)).isFile(); } catch { return false; }
  }

  async function loadMarker() {
    if (markerLoaded) return marker;
    markerLoaded = true;
    try {
      const j = JSON.parse(await readFile(markerFile, 'utf8'));
      marker = j && typeof j === 'object' && j.ok === true ? j : null;
    } catch {
      marker = null;
    }
    return marker;
  }

  async function saveMarker(m) {
    await mkdir(root, { recursive: true });
    const tmp = `${markerFile}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(m, null, 2));
    await rename(tmp, markerFile);
    marker = m;
    markerLoaded = true;
  }

  /** Forgets the "installed" marker (before a reinstall step changes the environment). */
  async function clearMarker() {
    marker = null;
    markerLoaded = true;
    await rm(markerFile, { force: true }).catch((err) => log('warn', `Could not reset the remix engine marker: ${err.message}`));
  }

  async function detectGpu({ refresh = false } = {}) {
    if (gpuCache !== undefined && !refresh) return gpuCache;
    if (platform === 'darwin') { gpuCache = null; return null; }
    const r = await runCommand(spawnImpl, 'nvidia-smi', ['--query-gpu=name,compute_cap,memory.total,driver_version', '--format=csv,noheader,nounits'], { env, timeoutMs: 8000 });
    gpuCache = r.code === 0 ? parseNvidiaSmi(r.stdout) : null;
    return gpuCache;
  }

  async function uvPath() {
    if (findUv) {
      try { return (await findUv()) || null; } catch { return null; }
    }
    const own = p.join(dirs.bin, uvExe);
    if (await isFile(own)) return own;
    const pathVar = env.PATH ?? env.Path ?? env.path ?? '';
    for (const dir of String(pathVar).split(platform === 'win32' ? ';' : ':')) {
      const d = dir.trim().replace(/^"(.*)"$/, '$1');
      if (d && p.isAbsolute(d) && (await isFile(p.join(d, uvExe)))) return p.join(d, uvExe);
    }
    return null;
  }

  // ---- the setup job ----
  let job = idleRuntimeSetup();
  let jobCtrl = null;
  let plan = [];
  let ticker = null;

  const snapshot = () => ({
    ...job, plan: [...job.plan], error: job.error ? { ...job.error } : null, manual: job.manual ? { ...job.manual } : null,
    test: job.test ? { ...job.test } : null, gpu: job.gpu ? { ...job.gpu } : null,
  });

  function progressOf(stage, frac) {
    const total = plan.reduce((a, st) => a + (STAGE_WEIGHTS[st] || 0), 0) || 1;
    let done = 0;
    for (const st of plan) {
      if (st === stage) break;
      done += STAGE_WEIGHTS[st] || 0;
    }
    const f = Number.isFinite(frac) ? Math.max(0, Math.min(1, frac)) : 0;
    return Math.min(100, Math.floor(((done + (STAGE_WEIGHTS[stage] || 0) * f) / total) * 1000) / 10);
  }

  function update(ctrl, patch) {
    if (jobCtrl !== ctrl) return false;
    job = { ...job, ...patch, plan: [...plan] };
    return true;
  }

  function enter(ctrl, stage, { cancellable = true } = {}) {
    clearInterval(ticker);
    ticker = null;
    if (!plan.includes(stage)) plan.push(stage);
    const ok = update(ctrl, { stage, cancellable, completed: 0, total: 0, percent: Math.max(job.percent, progressOf(stage, 0)) });
    // Steps that report nothing (uv, pip) still move the bar, slowing down towards the end of the stage.
    if (ok && EXPECTED_S[stage]) {
      const started = Date.now();
      ticker = setInterval(() => {
        if (jobCtrl !== ctrl || job.stage !== stage) { clearInterval(ticker); return; }
        const frac = 0.9 * (1 - Math.exp(-(Date.now() - started) / 1000 / EXPECTED_S[stage]));
        update(ctrl, { percent: Math.max(job.percent, progressOf(stage, frac)) });
      }, 1000);
      ticker.unref?.();
    }
    return ok;
  }

  function finishJob(ctrl, patch) {
    if (jobCtrl !== ctrl) return;
    clearInterval(ticker);
    ticker = null;
    job = { ...job, cancellable: false, finishedAt: Date.now(), plan: [...plan], ...patch };
    jobCtrl = null;
    if (job.state === 'done') log('info', `Remix engine is ready (${job.test?.device || 'cpu'})`);
    else if (job.state === 'error') log('warn', `Remix engine setup stopped: ${job.error?.message}`);
    else if (job.state === 'manual') log('warn', `Remix engine setup needs one manual step: ${job.manual?.reason}`);
  }

  const stepError = (ctrl, code, message) => finishJob(ctrl, { state: 'error', error: { code, message: clip(message, 300) } });

  /** A uv / python step; false when it failed or the job was cancelled (the job is already finished then). */
  let lastStepFailure = null;
  // quiet: report the failure through lastStepFailure instead of ending the setup (the caller decides).
  async function step(ctrl, stage, bin, args, { timeoutMs, failMessage, envOverride, quiet = false } = {}) {
    enter(ctrl, stage);
    lastStepFailure = null;
    const r = await runCommand(spawnImpl, bin, args, { env: envOverride || uvEnv(), signal: ctrl.signal, timeoutMs });
    if (ctrl.signal.aborted || jobCtrl !== ctrl) return false;
    if (r.code === 0) return true;
    const detail = r.error ? spawnErrorText(r.error, stage === 'python' || stage === 'venv' ? 'uv' : 'the installer')
      : r.timedOut ? `it did not finish within ${Math.round(timeoutMs / 60_000)} minutes`
        : clip(scrubPaths(r.stderr.split(/\r?\n/).filter(Boolean).slice(-2).join(' ')), 240) || `exit code ${r.code}`;
    log('warn', `Remix engine setup (${stage}): ${clip(scrubPaths(r.stderr), 600)}`);
    lastStepFailure = `${failMessage}: ${detail}`;
    if (!quiet) stepError(ctrl, stage, lastStepFailure);
    return false;
  }

  /** Full path of a working managed interpreter in an exact-version folder (cpython-3.12.N-…), newest first. */
  async function findManagedPython() {
    let names;
    try { names = await readdir(dirs.python); } catch { return null; }
    const minor = String(PYTHON_VERSION).replace(/\./g, '\\.');
    const re = new RegExp(`^cpython-${minor}\\.(\\d+)-`);
    const found = names.map((n) => ({ n, m: re.exec(n) })).filter((x) => x.m)
      .sort((a, b) => Number(b.m[1]) - Number(a.m[1]));
    for (const { n } of found) {
      const exe = platform === 'win32' ? p.join(dirs.python, n, 'python.exe') : p.join(dirs.python, n, 'bin', 'python3');
      if (!(await isFile(exe))) continue;
      const r = await runCommand(spawnImpl, exe, ['-I', '-c', 'print("ok")'], { env: uvEnv(), timeoutMs: STEP_TIMEOUT_MS.probe });
      if (r.code === 0 && /ok/.test(r.stdout)) return exe;
    }
    return null;
  }

  async function probePython(code) {
    if (!(await isFile(venvPython))) return null;
    const r = await runCommand(spawnImpl, venvPython, ['-I', '-c', code], { env: workerEnv(), timeoutMs: STEP_TIMEOUT_MS.probe });
    return r.code === 0 ? r.stdout.trim() : null;
  }

  async function installUv(ctrl) {
    const asset = uvAssets[`${platform}-${arch}`];
    if (!asset) {
      finishJob(ctrl, { state: 'manual', manual: { reason: 'uv', url: UV_MANUAL_URL } });
      return null;
    }
    enter(ctrl, 'download-uv');
    const archive = p.join(dirs.download, asset.file);
    try {
      await downloadFile({
        url: uvUrl(asset.file), dest: archive, fetchImpl, signal: ctrl.signal, maxBytes: UV_MAX_BYTES, label: 'uv',
        ...(stallMs ? { stallMs } : {}),
        onProgress: ({ completed, total }) => update(ctrl, { completed, total, percent: Math.max(job.percent, progressOf('download-uv', total ? completed / total : 0)) }),
      });
    } catch (err) {
      if (err?.code === 'aborted' || ctrl.signal.aborted) return null;
      stepError(ctrl, 'download', clip(err?.message || err));
      return null;
    }
    if (ctrl.signal.aborted) return null;
    const digest = await sha256File(archive).catch(() => null);
    if (digest !== asset.sha256) {
      await rm(archive, { force: true }).catch(() => {});
      log('warn', 'The downloaded uv archive did not match its published SHA-256');
      stepError(ctrl, 'checksum', 'The downloaded uv archive did not match its published checksum. Press the button again to download it once more');
      return null;
    }
    const out = p.join(dirs.download, 'uv-extract');
    await rm(out, { recursive: true, force: true }).catch(() => {});
    await mkdir(out, { recursive: true });
    // tar ships with Windows 10+ (bsdtar, reads zip too), macOS and Linux.
    // On Windows by full path: a bare 'tar' could resolve to a tar.exe in the working folder.
    const tarBin = platform === 'win32' && env.SystemRoot ? p.join(env.SystemRoot, 'System32', 'tar.exe') : 'tar';
    const r = await runCommand(spawnImpl, tarBin, ['-xf', archive, '-C', out], { env, signal: ctrl.signal, timeoutMs: STEP_TIMEOUT_MS.probe });
    if (ctrl.signal.aborted || jobCtrl !== ctrl) return null;
    if (r.code !== 0) {
      stepError(ctrl, 'extract', 'Could not unpack uv');
      return null;
    }
    const found = await findFile(out, uvExe, 2);
    if (!found) {
      stepError(ctrl, 'extract', 'The uv archive did not contain uv');
      return null;
    }
    await mkdir(dirs.bin, { recursive: true });
    const dest = p.join(dirs.bin, uvExe);
    await rm(dest, { force: true }).catch(() => {});
    await rename(found, dest);
    await rm(out, { recursive: true, force: true }).catch(() => {});
    await rm(archive, { force: true }).catch(() => {});
    return dest;
  }

  async function findFile(dir, name, depth) {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return null; }
    for (const e of entries) if (e.isFile() && e.name === name) return p.join(dir, e.name);
    if (depth <= 0) return null;
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const f = await findFile(p.join(dir, e.name), name, depth - 1);
      if (f) return f;
    }
    return null;
  }

  async function runSetup(ctrl) {
    // 0. Where are we? Every step below is skipped when already done, so pressing the button again continues.
    plan = ['check', 'gpu'];
    enter(ctrl, 'check');
    await mkdir(root, { recursive: true });
    if (ctrl.signal.aborted) return;
    enter(ctrl, 'gpu');
    const gpu = await detectGpu({ refresh: true });
    const tv = torchVariant(gpu, platform);
    update(ctrl, { variant: tv.variant, gpu: gpu ? { name: gpu.name, computeCap: gpu.computeCap, memoryMb: gpu.memoryMb } : null });
    if (ctrl.signal.aborted) return;
    const haveVenv = await isFile(venvPython);
    const torchLine = haveVenv ? await probePython('import torch,sys; sys.stdout.write(torch.__version__ + " " + str(torch.version.cuda))') : null;
    // A CPU torch on a machine that now has a usable NVIDIA GPU (or the other way round) is replaced.
    const torchOk = torchLine && (tv.variant.startsWith('cu') ? !/ None$/.test(torchLine) : true);
    const pkgsOk = torchOk ? Boolean(await probePython('import demucs, soundfile, pedalboard, numpy; print("ok")')) : false;
    if (ctrl.signal.aborted) return;
    let uv = haveVenv && torchOk && pkgsOk ? null : await uvPath();
    plan = ['check', 'gpu'];
    if (!(haveVenv && torchOk && pkgsOk) && !uv) plan.push('download-uv');
    if (!haveVenv) plan.push('python', 'venv');
    if (!torchOk) plan.push('torch');
    if (!pkgsOk) plan.push('packages');
    plan.push('model', 'selftest');
    update(ctrl, {});
    if (!(haveVenv && torchOk && pkgsOk) && !uv) {
      uv = await installUv(ctrl);
      if (!uv) return;
    }
    // The steps below change the environment: until the self-test passes again it is not usable, so a failed or
    // cancelled reinstall leaves the engine "not installed" (the page offers Continue setup) instead of half-working.
    if (!(haveVenv && torchOk && pkgsOk)) await clearMarker();
    if (!haveVenv) {
      // uv links "cpython-3.12-…" to the exact version's folder. On some Windows machines that link (a junction)
      // cannot be followed (security software, policies), and uv then fails although Python is installed. So when
      // the install step fails, a working interpreter in the exact-version folder is used directly, and the venv is
      // always created from the interpreter's full path instead of the version name.
      const installed = await step(ctrl, 'python', uv, ['python', 'install', PYTHON_VERSION], {
        timeoutMs: STEP_TIMEOUT_MS.python, failMessage: 'Could not install Python', quiet: true,
      });
      if (ctrl.signal.aborted || jobCtrl !== ctrl) return;
      const interpreter = await findManagedPython();
      if (!interpreter) {
        if (!installed) stepError(ctrl, 'python', lastStepFailure || 'Could not install Python');
        else stepError(ctrl, 'python', 'Could not install Python: the installed interpreter does not start');
        return;
      }
      if (!installed) log('info', 'Remix engine: uv reported an error, but the installed Python works; continuing');
      if (!(await step(ctrl, 'venv', uv, ['venv', '--python', interpreter, '--allow-existing', dirs.venv], { timeoutMs: STEP_TIMEOUT_MS.venv, failMessage: 'Could not create the Python environment' }))) return;
    }
    if (!torchOk) {
      const args = ['pip', 'install', '--python', venvPython, ...(tv.index ? ['--index-url', tv.index] : []), '--reinstall-package', 'torch', ...torchPackages(tv.variant)];
      log('info', `Remix engine: installing PyTorch (${tv.variant})`);
      if (!(await step(ctrl, 'torch', uv, args, { timeoutMs: STEP_TIMEOUT_MS.torch, failMessage: 'Could not install PyTorch' }))) return;
    }
    if (!pkgsOk) {
      if (!(await step(ctrl, 'packages', uv, ['pip', 'install', '--python', venvPython, ...PACKAGES], { timeoutMs: STEP_TIMEOUT_MS.packages, failMessage: 'Could not install Demucs' }))) return;
    }
    // Model download (first use) and the self-test both run in the worker; the self-test measures the speed.
    enter(ctrl, 'model');
    stopWorker();
    const client = makeWorker();
    let result;
    try {
      await client.request('ping', {}, { signal: ctrl.signal });
      result = await client.request('selftest', { model: 'htdemucs', seconds: 5 }, {
        signal: ctrl.signal,
        onProgress: ({ stage, frac }) => {
          // The percent comes from the stage that sent the message, before moving on: "model 1.0" fills the model
          // stage only, not the self-test that has yet to run.
          const st = stage === 'selftest' ? 'selftest' : 'model';
          if (st === 'selftest' && job.stage !== 'selftest') enter(ctrl, 'selftest');
          update(ctrl, { percent: Math.max(job.percent, progressOf(st, frac)) });
          if (st === 'model' && frac >= 1 && job.stage !== 'selftest') enter(ctrl, 'selftest');
        },
      });
    } catch (err) {
      if (ctrl.signal.aborted || jobCtrl !== ctrl) return;
      return stepError(ctrl, err?.code === 'model' ? 'model' : 'selftest', err?.message || 'The self-test failed');
    }
    if (jobCtrl !== ctrl) return;
    const test = {
      ok: true, device: ['cuda', 'mps'].includes(result?.device) ? result.device : 'cpu', gpu: clip(result?.gpu || '', 80) || null,
      torch: clip(result?.torch || '', 30), cuda: result?.cuda ? clip(result.cuda, 10) : null,
      speed: Number.isFinite(result?.speed) ? result.speed : null, model: 'htdemucs', modelSource: clip(result?.modelSource || '', 60),
      cudaError: result?.cudaError ? clip(scrubPaths(result.cudaError), 160) : null,
    };
    await saveMarker({ ok: true, variant: tv.variant, ...test, installedAt: new Date().toISOString(), uv: UV_VERSION });
    finishJob(ctrl, { state: 'done', stage: 'ready', percent: 100, test });
  }

  function setup() {
    if (job.state === 'running') return snapshot();
    if (worker?.busy) {
      return { ...snapshot(), state: 'error', error: { code: 'busy', message: 'The remix engine is working on a job: wait for it to finish' } };
    }
    const ctrl = new AbortController();
    jobCtrl = ctrl;
    plan = ['check'];
    job = { ...idleRuntimeSetup(), state: 'running', stage: 'check', cancellable: true, startedAt: Date.now() };
    log('info', 'Setting up the remix engine');
    runSetup(ctrl).catch((err) => {
      if (jobCtrl !== ctrl) return;
      finishJob(ctrl, { state: 'error', error: { code: 'internal', message: clip(scrubPaths(err?.message || err)) } });
    });
    return snapshot();
  }

  function cancelSetup() {
    if (job.state !== 'running' || !jobCtrl) return { ok: false, code: 'not-running', setup: snapshot() };
    if (!job.cancellable) return { ok: false, code: 'not-cancellable', setup: snapshot() };
    const ctrl = jobCtrl;
    jobCtrl = null;
    clearInterval(ticker);
    ticker = null;
    job = { ...job, state: 'cancelled', cancellable: false, finishedAt: Date.now() };
    ctrl.abort();
    stopWorker();
    log('info', 'Remix engine setup cancelled');
    return { ok: true, setup: snapshot() };
  }

  function makeWorker() {
    worker = createWorkerClient({ spawnImpl, python: venvPython, script: workerScript, env: workerEnv(), idleMs: workerIdleMs, log, setPriorityImpl });
    return worker;
  }

  function stopWorker() {
    worker?.stop();
  }

  /** The worker client for jobs (a new process starts on the first request). Throws before the setup finished. */
  async function ensureWorker() {
    await loadMarker();
    if (!marker) throw Object.assign(new Error('Set up the remix engine first'), { code: 'not-installed' });
    if (job.state === 'running') throw Object.assign(new Error('The remix engine is being set up'), { code: 'setting-up' });
    return worker || makeWorker();
  }

  /** What the Remix Studio page shows. `probe`: look for an NVIDIA GPU (one nvidia-smi call, cached). */
  async function state({ probe = true } = {}) {
    await loadMarker();
    const gpu = probe ? await detectGpu() : (gpuCache ?? null);
    const tv = torchVariant(gpu, platform);
    const cuda = tv.variant.startsWith('cu');
    return {
      installed: Boolean(marker),
      device: marker?.device || null,
      gpu: marker?.gpu || gpu?.name || null,
      variant: marker?.variant || tv.variant,
      speed: Number.isFinite(marker?.speed) ? marker.speed : null,
      torch: marker?.torch || null,
      installedAt: marker?.installedAt || null,
      download: { bytes: (cuda ? DOWNLOAD_BYTES.cuda : DOWNLOAD_BYTES.cpu) + DOWNLOAD_BYTES.model, gpu: cuda },
      model: { ...MODEL_NOTICE },
      worker: { running: Boolean(worker?.running), busy: Boolean(worker?.busy) },
      platform,
      setup: snapshot(),
    };
  }

  return {
    state,
    setup,
    setupState: snapshot,
    cancelSetup,
    ensureWorker,
    detectGpu,
    stop() {
      if (job.state === 'running') cancelSetup();
      stopWorker();
    },
    /** 'cuda' | 'mps' | 'cpu' | null (not installed). */
    get device() { return marker?.device || null; },
    get ready() { return Boolean(marker); },
    get speed() { return Number.isFinite(marker?.speed) ? marker.speed : null; },
    load: loadMarker,
    setPriority(level) { worker?.setPriority(level); },
  };
}
