// One-click free AI (docs/FREE-AI.md section 2.6): find an installed Ollama, start it on explicit request, and
// download the recommended model with live progress. Nothing here runs by itself: the server only spawns
// `ollama serve` or calls POST /api/pull when the host's Settings page asks for it (a button click).
// Only loopback Ollama URLs are ever contacted, and `ollama serve` is told to listen on loopback only.

import { spawn as nodeSpawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ENDPOINTS, chooseModel, isLoopbackUrl } from '../src/ai/localLlm.js';

export const OLLAMA_DOWNLOAD_URL = 'https://ollama.com/download';

/**
 * Small instruction models that follow a JSON schema well and run on an ordinary laptop (CPU is fine).
 * The first one is what the "Download recommended model" button fetches. Sizes as listed on ollama.com/library.
 */
export const RECOMMENDED_MODELS = Object.freeze([
  Object.freeze({ name: 'qwen2.5:3b', label: 'Qwen 2.5 3B', size: '1.9 GB', bytes: 1_900_000_000 }),
  Object.freeze({ name: 'llama3.2:3b', label: 'Llama 3.2 3B', size: '2.0 GB', bytes: 2_000_000_000 }),
]);
export const RECOMMENDED_MODEL = RECOMMENDED_MODELS[0];

export const START_WAIT_MS = 20_000;
export const START_POLL_MS = 500;
export const PULL_STALL_MS = 90_000; // no byte from Ollama for this long: the download is reported as stalled
const PROBE_TIMEOUT_MS = 1500;
const MAX_LINE_BYTES = 64 * 1024;

const clip = (s, n = 200) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** Pull status while the downloaded model is being selected and saved (state stays 'running' until that is done). */
export const SELECTING_STATUS = 'selecting model';

/**
 * Why `ollama serve` could not be started, without the binary path: Node's spawn error message contains the
 * absolute path (and so the OS account name), which must never reach the page or the log. → 'EACCES' | ...
 */
export function spawnErrorText(err) {
  const code = typeof err?.code === 'string' && /^[A-Z][A-Z0-9_]{1,30}$/.test(err.code) ? err.code : null;
  return code ? `Could not start Ollama (${code})` : 'Could not start Ollama';
}

/**
 * Where an installed Ollama binary may be, in lookup order: every PATH entry, then the installers' default
 * locations. → absolute paths (not checked).
 */
export function ollamaCandidates({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  const win = platform === 'win32';
  const p = win ? path.win32 : path.posix;
  const exe = win ? 'ollama.exe' : 'ollama';
  const pathVar = env.PATH ?? env.Path ?? env.path ?? '';
  const out = [];
  for (const dir of String(pathVar).split(win ? ';' : ':')) {
    const d = dir.trim().replace(/^"(.*)"$/, '$1');
    if (d && p.isAbsolute(d)) out.push(p.join(d, exe));
  }
  if (win) {
    const local = env.LOCALAPPDATA || (homedir ? p.join(homedir, 'AppData', 'Local') : '');
    if (local) out.push(p.join(local, 'Programs', 'Ollama', 'ollama.exe'));
    if (env.ProgramFiles) out.push(p.join(env.ProgramFiles, 'Ollama', 'ollama.exe'));
  } else if (platform === 'darwin') {
    out.push('/Applications/Ollama.app/Contents/Resources/ollama');
    if (homedir) out.push(p.join(homedir, 'Applications', 'Ollama.app', 'Contents', 'Resources', 'ollama'));
    out.push('/opt/homebrew/bin/ollama', '/usr/local/bin/ollama');
  } else {
    out.push('/usr/local/bin/ollama', '/usr/bin/ollama', '/bin/ollama');
    if (homedir) out.push(p.join(homedir, '.local', 'bin', 'ollama'));
  }
  return [...new Set(out)];
}

async function defaultIsFile(file) {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

/** → absolute path of the first existing candidate, or null. */
export async function findOllama({ platform, env, homedir, isFile = defaultIsFile } = {}) {
  for (const file of ollamaCandidates({ platform, env, homedir })) {
    if (await isFile(file)) return file;
  }
  return null;
}

/**
 * OLLAMA_HOST for `ollama serve`: the host:port of the configured (loopback) URL, so Ollama never listens on the
 * network. → '127.0.0.1:11434' | '[::1]:11434'
 */
export function serveHost(url) {
  const u = new URL(isLoopbackUrl(url) ? url : DEFAULT_ENDPOINTS.ollama);
  const host = u.hostname === '[::1]' ? '[::1]' : '127.0.0.1';
  return `${host}:${u.port || '11434'}`;
}

/** True when Ollama lists at least one local chat model SONARA would pick by itself. */
export function hasUsableModel(ollamaStatus) {
  return Boolean(ollamaStatus?.running && chooseModel(ollamaStatus.models || []));
}

/** A fresh, idle pull state. */
export function idlePull() {
  return { state: 'idle', model: null, status: '', completed: 0, total: 0, percent: null, error: null };
}

/**
 * Folds one line of Ollama's streamed /api/pull answer into the pull state (pure; `layers` is a Map digest →
 * { total, completed } kept by the caller). Lines look like { status }, { status, digest, total, completed },
 * { status: 'success' } or { error }.
 */
export function applyPullLine(state, layers, line) {
  if (!line || typeof line !== 'object') return state;
  if (typeof line.error === 'string' && line.error) {
    return { ...state, state: 'error', error: clip(line.error), status: 'failed' };
  }
  const next = { ...state };
  if (typeof line.status === 'string') next.status = clip(line.status, 80);
  if (typeof line.digest === 'string' && Number.isFinite(line.total) && line.total > 0) {
    const completed = Number.isFinite(line.completed) ? Math.min(line.completed, line.total) : 0;
    layers.set(line.digest, { total: line.total, completed });
    let total = 0;
    let done = 0;
    for (const l of layers.values()) { total += l.total; done += l.completed; }
    next.total = total;
    next.completed = done;
    next.percent = total ? Math.min(100, Math.floor((done / total) * 1000) / 10) : null;
  }
  if (line.status === 'success') {
    next.state = 'done';
    next.percent = 100;
    if (next.total) next.completed = next.total;
  }
  return next;
}

/**
 * createOllamaSetup({ getUrl, fetchImpl, spawnImpl, findBinary, onModelReady, log, now, ... }) → {
 *   info(ollamaStatus) → OllamaSetupInfo,        // what the Settings page shows
 *   start() → Promise<{ ok, already?, code?, error? }>,
 *   pull({ model }) → { ok, pull } | { ok: false, code, error },
 *   cancelPull() → pull, pullState() → pull, binary() → Promise<string|null>
 * }
 */
export function createOllamaSetup({
  getUrl = () => DEFAULT_ENDPOINTS.ollama,
  fetchImpl = globalThis.fetch,
  spawnImpl = nodeSpawn,
  findBinary = () => findOllama(),
  onModelReady = async () => {},
  log = () => {},
  env = process.env,
  startWaitMs = START_WAIT_MS,
  pollMs = START_POLL_MS,
  stallMs = PULL_STALL_MS,
} = {}) {
  let pull = idlePull();
  let pullCtrl = null;
  let starting = null; // Promise while a start is in progress
  let startError = null;

  const url = () => {
    const u = String(getUrl() || '').replace(/\/+$/, '');
    return isLoopbackUrl(u) ? u : null;
  };

  async function binary() {
    // Not cached: a few stat() calls, and the user may have just installed Ollama before pressing Refresh.
    try {
      return (await findBinary()) || null;
    } catch {
      return null;
    }
  }

  async function isRunning(base) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
    try {
      const res = await fetchImpl(`${base}/api/tags`, { method: 'GET', headers: { Accept: 'application/json' }, signal: ctrl.signal });
      try { await res.text(); } catch { /* body unread is fine */ }
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** What the page shows. `ollamaStatus` is the planner's BackendStatus for Ollama (running, models, error). */
  async function info(ollamaStatus) {
    const running = Boolean(ollamaStatus?.running);
    const installed = running || Boolean(await binary());
    return {
      installed,
      running,
      // 'forbidden (403)' / 'timed out' / 'unexpected reply': something answers on the port, so Start would not help.
      probeError: running ? null : (typeof ollamaStatus?.error === 'string' && ollamaStatus.error !== 'not running' ? ollamaStatus.error : null),
      starting: Boolean(starting),
      startError,
      hasModel: hasUsableModel(ollamaStatus),
      recommended: { ...RECOMMENDED_MODEL },
      alternatives: RECOMMENDED_MODELS.slice(1).map((m) => ({ ...m })),
      downloadUrl: OLLAMA_DOWNLOAD_URL,
      pull: { ...pull },
    };
  }

  /** Spawns `ollama serve` (detached, loopback only) and waits until it answers. Never throws. */
  function start() {
    if (starting) return starting;
    starting = (async () => {
      startError = null;
      const base = url();
      if (!base) return fail('bad-url', 'The Ollama address must be on this computer');
      if (await isRunning(base)) return { ok: true, already: true };
      const bin = await binary();
      if (!bin) return fail('not-installed', 'Ollama is not installed on this computer');
      let child;
      let spawnErr = null;
      try {
        child = spawnImpl(bin, ['serve'], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: { ...env, OLLAMA_HOST: serveHost(base) },
        });
        child?.on?.('error', (err) => { spawnErr = err; });
        child?.unref?.();
      } catch (err) {
        return fail('spawn', spawnErrorText(err));
      }
      log('info', 'Starting Ollama (ollama serve) on this computer');
      const deadline = Date.now() + startWaitMs;
      while (Date.now() < deadline) {
        if (spawnErr) return fail('spawn', spawnErrorText(spawnErr));
        if (await isRunning(base)) {
          log('info', 'Ollama is running');
          return { ok: true };
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
      return fail('timeout', `Ollama did not answer within ${Math.round(startWaitMs / 1000)} s. Try starting it from the Start menu or Applications`);
    })();
    const done = starting;
    done.finally(() => { if (starting === done) starting = null; });
    return done;

    function fail(code, error) {
      startError = error;
      log('warn', `Ollama start: ${error}`);
      return { ok: false, code, error };
    }
  }

  /** Starts a download (explicit request only). Returns at once; progress is read with pullState(). */
  function startPull({ model = RECOMMENDED_MODEL.name } = {}) {
    if (pull.state === 'running') return { ok: false, code: 'busy', error: 'A download is already running', pull: { ...pull } };
    if (!RECOMMENDED_MODELS.some((m) => m.name === model)) {
      return { ok: false, code: 'bad-model', error: `model must be one of ${RECOMMENDED_MODELS.map((m) => m.name).join(', ')}` };
    }
    const base = url();
    if (!base) return { ok: false, code: 'bad-url', error: 'The Ollama address must be on this computer' };
    const ctrl = new AbortController();
    pullCtrl = ctrl;
    pull = { ...idlePull(), state: 'running', model, status: 'starting' };
    log('info', `Downloading the AI model ${model} with Ollama`);
    runPull(base, model, ctrl).catch(() => {});
    return { ok: true, pull: { ...pull } };
  }

  async function runPull(base, model, ctrl) {
    const layers = new Map();
    let stalled = false;
    let stallTimer = null;
    const arm = () => {
      clearTimeout(stallTimer);
      stallTimer = setTimeout(() => { stalled = true; ctrl.abort(); }, stallMs);
    };
    const finish = (patch) => {
      if (pullCtrl !== ctrl) return;
      pull = { ...pull, ...patch };
      pullCtrl = null;
    };
    arm();
    try {
      const res = await fetchImpl(`${base}/api/pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
        body: JSON.stringify({ model, stream: true }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        let msg = '';
        try { const t = await res.text(); try { msg = JSON.parse(t)?.error ?? t; } catch { msg = t; } } catch { /* ignore */ }
        return finish({ state: 'error', status: 'failed', error: `Ollama answered HTTP ${res.status}${msg ? `: ${clip(msg)}` : ''}` });
      }
      const reader = res.body?.getReader?.();
      if (!reader) return finish({ state: 'error', status: 'failed', error: 'Ollama sent no progress' });
      const decoder = new TextDecoder();
      let buf = '';
      let succeeded = false;
      const take = (text) => {
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { return; }
        if (pullCtrl !== ctrl || succeeded) return;
        const next = applyPullLine(pull, layers, parsed);
        if (next.state === 'done') {
          // Not 'done' yet for the page: the model still has to be selected and saved (onModelReady). The page
          // refreshes the AI status as soon as it sees 'done', so 'done' is only reported once that has happened.
          succeeded = true;
          pull = { ...next, state: 'running', status: SELECTING_STATUS };
        } else {
          pull = next;
        }
      };
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        arm();
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) take(line);
        }
        if (buf.length > MAX_LINE_BYTES) buf = '';
        if (pull.state === 'error' || succeeded) break;
      }
      buf += decoder.decode();
      if (buf.trim() && pull.state === 'running') take(buf.trim());
      try { reader.cancel?.(); } catch { /* already closed */ }
      if (pullCtrl !== ctrl) return undefined;
      if (pull.state === 'error') {
        log('warn', `Model download failed: ${pull.error}`);
        return finish({});
      }
      if (!succeeded) return finish({ state: 'error', status: 'failed', error: 'The download stopped before it finished. Press Download again to resume' });
      clearTimeout(stallTimer); // the download is complete; selecting the model is not a stall
      log('info', `Model ${model} is ready`);
      try {
        await onModelReady(model);
      } catch (err) {
        log('warn', `Could not select ${model}: ${clip(err?.message || err)}`);
      }
      return finish({ state: 'done', status: 'success' });
    } catch (err) {
      if (pullCtrl !== ctrl) return undefined;
      if (stalled) return finish({ state: 'error', status: 'failed', error: `Ollama sent nothing for ${Math.round(stallMs / 1000)} s. Check the internet connection and press Download again to resume` });
      if (ctrl.signal.aborted) return finish({ state: 'cancelled', status: 'cancelled' });
      return finish({ state: 'error', status: 'failed', error: `Could not reach Ollama: ${clip(err?.message || err)}` });
    } finally {
      clearTimeout(stallTimer);
    }
  }

  function cancelPull() {
    // Once the download is complete and the model is being selected, there is nothing left to cancel.
    if (pull.state === 'running' && pullCtrl && pull.status !== SELECTING_STATUS) {
      const ctrl = pullCtrl;
      pullCtrl = null;
      pull = { ...pull, state: 'cancelled', status: 'cancelled' };
      ctrl.abort();
      log('info', 'Model download cancelled');
    }
    return { ...pull };
  }

  return {
    info,
    start,
    pull: startPull,
    cancelPull,
    pullState: () => ({ ...pull }),
    binary,
  };
}
