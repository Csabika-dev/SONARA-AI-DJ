// One-click free AI (docs/FREE-AI.md sections 2.6 and 2.7): find an installed Ollama, start it, download the
// recommended model with live progress, and the single "Set up free AI" job that does all of it (on Windows also
// downloading, signature-checking and silently installing Ollama itself). Nothing here downloads or installs by
// itself: the server only does that when the host's Settings page asks for it (a button click). The one automatic
// action is autostart(): when the saved AI setting uses Ollama, server start launches the already installed binary.
// Only loopback Ollama URLs are ever contacted, and `ollama serve` is told to listen on loopback only.

import { spawn as nodeSpawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_ENDPOINTS, chooseModel, isLoopbackUrl } from '../src/ai/localLlm.js';

export const OLLAMA_DOWNLOAD_URL = 'https://ollama.com/download';
/** The official Windows installer (Inno Setup, per-user, no admin rights; redirects to Ollama's GitHub release). */
export const OLLAMA_WINDOWS_INSTALLER_URL = 'https://ollama.com/download/OllamaSetup.exe';
/** Inno Setup's documented silent switches: no wizard, no message boxes, never reboot, no "This will install" prompt. */
export const INSTALLER_ARGS = Object.freeze(['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/SP-']);
/** The official one-line installs shown (never run) on macOS and Linux. */
export const MANUAL_INSTALL = Object.freeze({
  darwin: Object.freeze({ url: OLLAMA_DOWNLOAD_URL, command: null }),
  linux: Object.freeze({ url: OLLAMA_DOWNLOAD_URL, command: 'curl -fsSL https://ollama.com/install.sh | sh' }),
  win32: Object.freeze({ url: OLLAMA_DOWNLOAD_URL, command: null }),
});
/**
 * Origins added to Ollama's own defaults (OLLAMA_ORIGINS is appended to localhost/127.0.0.1/0.0.0.0, app://,
 * file://, tauri://, vscode-webview:// by Ollama itself, envconfig.AllowedOrigins), so the SONARA browser extension
 * can call the local model directly.
 */
export const EXTENSION_ORIGINS = Object.freeze(['chrome-extension://*', 'moz-extension://*']);
/** The Origin SONARA sends to ask Ollama "would you answer the browser extension?" (403 = no). */
export const EXTENSION_CHECK_ORIGIN = 'chrome-extension://sonara-check';
export const INSTALL_TIMEOUT_MS = 10 * 60_000;
export const INSTALLER_MAX_BYTES = 4 * 1024 ** 3;

/**
 * Small instruction models that follow a JSON schema well and run on an ordinary laptop (CPU is fine).
 * The first one is what the "Download recommended model" button fetches. Sizes as listed on ollama.com/library.
 */
export const RECOMMENDED_MODELS = Object.freeze([
  Object.freeze({ name: 'qwen2.5:3b', label: 'Qwen 2.5 3B', size: '1.9 GB', bytes: 1_900_000_000 }),
  Object.freeze({ name: 'llama3.2:3b', label: 'Llama 3.2 3B', size: '2.0 GB', bytes: 2_000_000_000 }),
]);
export const RECOMMENDED_MODEL = RECOMMENDED_MODELS[0];

export const START_WAIT_MS = 90_000; // a cold first start (new install, antivirus scan, slow disk) can take over a minute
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
export function spawnErrorText(err, what = 'Ollama') {
  const code = typeof err?.code === 'string' && /^[A-Z][A-Z0-9_]{1,30}$/.test(err.code) ? err.code : null;
  return code ? `Could not start ${what} (${code})` : `Could not start ${what}`;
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

/** OLLAMA_ORIGINS for `ollama serve` / the installer: whatever the user set, plus the extension origins. */
export function serveOrigins(existing) {
  const list = String(existing ?? '').split(',').map((o) => o.trim()).filter(Boolean);
  for (const o of EXTENSION_ORIGINS) if (!list.includes(o)) list.push(o);
  return list.join(',');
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

// ---------------------------------------------------------------------------------------------------------
// Installing Ollama on Windows (only from the "Set up free AI" job, after the user's click)

/** The validator to send as If-Range: a strong ETag, else Last-Modified (weak ETags are not allowed there). */
export function ifRangeValue(meta) {
  if (typeof meta?.etag === 'string' && meta.etag && !/^W\//.test(meta.etag)) return meta.etag;
  if (typeof meta?.lastModified === 'string' && meta.lastModified) return meta.lastModified;
  return null;
}

async function readPartMeta(file) {
  try {
    const j = JSON.parse(await readFile(file, 'utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch {
    return null;
  }
}

/**
 * Downloads `url` to `dest` over HTTPS, resuming a `dest.part` left by an earlier, interrupted try. The validator of
 * the response the partial file came from (ETag / Last-Modified, kept in `dest.part.meta`) goes along as If-Range,
 * so when the file changed in between (a new Ollama release) the server sends the whole new file (200) instead of
 * the rest of a different one. A partial file without a validator is not resumed. Calls onProgress({ completed,
 * total }). → { bytes, resumed }. Throws Error with `code`: 'insecure' | 'http' | 'incomplete' | 'too-big' |
 * 'stalled' | 'aborted' | 'network'. `label` names the download in messages (also used by server/remix/runtime.js).
 */
export async function downloadFile({ url, dest, fetchImpl = globalThis.fetch, signal, onProgress = () => {}, stallMs = PULL_STALL_MS, maxBytes = INSTALLER_MAX_BYTES, label = 'Ollama' }) {
  const fail = (code, message) => Object.assign(new Error(message), { code });
  if (!/^https:\/\//i.test(url)) throw fail('insecure', 'The installer must be downloaded over HTTPS');
  const part = `${dest}.part`;
  const metaFile = `${part}.meta`;
  await mkdir(path.dirname(dest), { recursive: true });
  let have = 0;
  try { have = (await stat(part)).size; } catch { have = 0; }
  const meta = have > 0 ? await readPartMeta(metaFile) : null;
  const validator = meta?.url === url ? ifRangeValue(meta) : null;
  if (have > 0 && !validator) {
    // No way to tell whether the rest on the server still belongs to this partial file: start over.
    await rm(part, { force: true });
    have = 0;
  }
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (signal?.aborted) throw fail('aborted', 'Cancelled');
  signal?.addEventListener('abort', onAbort, { once: true });
  let stalled = false;
  let stallTimer = null;
  const arm = () => { clearTimeout(stallTimer); stallTimer = setTimeout(() => { stalled = true; ctrl.abort(); }, stallMs); };
  let out = null;
  try {
    arm();
    let res;
    try {
      res = await fetchImpl(url, { method: 'GET', redirect: 'follow', signal: ctrl.signal, headers: have > 0 ? { Range: `bytes=${have}-`, 'If-Range': validator } : {} });
    } catch (err) {
      throw ctrl.signal.aborted ? err : fail('network', `Could not download ${label}: ${clip(err?.message || err)}`);
    }
    if (typeof res.url === 'string' && res.url && !/^https:\/\//i.test(res.url)) throw fail('insecure', 'The installer download was redirected away from HTTPS');
    if (res.status === 416 && have > 0) {
      // The partial file is as long as (or longer than) the file: start over.
      await rm(part, { force: true });
      signal?.removeEventListener('abort', onAbort);
      clearTimeout(stallTimer);
      return downloadFile({ url, dest, fetchImpl, signal, onProgress, stallMs, maxBytes, label });
    }
    const header = (name) => {
      const v = res.headers?.get?.(name);
      return typeof v === 'string' && v.length <= 512 ? v : null;
    };
    let append = false;
    let total = 0;
    const len = Number(header('content-length')) || 0;
    if (res.status === 206 && have > 0) {
      // A server that ignored If-Range but says the file changed: the rest would not fit the start. Start over.
      const etag = header('etag');
      if (meta?.etag && etag && etag !== meta.etag) {
        try { await res.body?.cancel?.(); } catch { /* not read */ }
        await rm(part, { force: true });
        await rm(metaFile, { force: true });
        signal?.removeEventListener('abort', onAbort);
        clearTimeout(stallTimer);
        return downloadFile({ url, dest, fetchImpl, signal, onProgress, stallMs, maxBytes, label });
      }
      append = true;
      const m = /\/(\d+)\s*$/.exec(header('content-range') || '');
      total = m ? Number(m[1]) : have + len;
    } else if (res.status === 200) {
      have = 0;
      total = len;
      // Remember which file this is, so an interrupted download is only resumed while the server has the same one.
      await writeFile(metaFile, JSON.stringify({ url, etag: header('etag'), lastModified: header('last-modified') }));
    } else {
      throw fail('http', `The ${label} download answered HTTP ${res.status}`);
    }
    if (total > maxBytes) throw fail('too-big', 'The installer is unexpectedly large');
    const reader = res.body?.getReader?.();
    if (!reader) throw fail('network', `The ${label} download sent no data`);
    out = createWriteStream(part, { flags: append ? 'a' : 'w' });
    const outError = new Promise((_, reject) => out.once('error', reject));
    outError.catch(() => {});
    let completed = have;
    onProgress({ completed, total });
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), outError]);
      if (done) break;
      arm();
      completed += value.byteLength;
      if (completed > maxBytes) throw fail('too-big', 'The installer is unexpectedly large');
      if (!out.write(value)) await Promise.race([new Promise((r) => out.once('drain', r)), outError]);
      onProgress({ completed, total });
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    out = null;
    if (total && completed !== total) throw fail('incomplete', `The ${label} download stopped before it finished`);
    await rename(part, dest);
    await rm(metaFile, { force: true });
    return { bytes: completed, resumed: append };
  } catch (err) {
    if (stalled) throw fail('stalled', `The ${label} download sent nothing for ${Math.round(stallMs / 1000)} s. Check the internet connection and try again`);
    if (ctrl.signal.aborted || signal?.aborted) throw fail('aborted', 'Cancelled');
    if (err?.code && typeof err.code === 'string' && /^[a-z-]+$/.test(err.code)) throw err;
    throw fail('network', `Could not download ${label}: ${clip(err?.message || err)}`);
  } finally {
    clearTimeout(stallTimer);
    signal?.removeEventListener('abort', onAbort);
    if (out) await new Promise((r) => out.end(r)).catch(() => {});
  }
}

/** True for an Authenticode result SONARA accepts: a valid signature whose signer's CN or O starts with "Ollama". */
export function signatureOk(sig) {
  if (!sig || sig.status !== 'Valid' || typeof sig.subject !== 'string') return false;
  return /(?:^|,)\s*(?:CN|O)\s*=\s*"?Ollama\b/i.test(sig.subject);
}

const VERIFY_SCRIPT = "$ErrorActionPreference='Stop'; $s = Get-AuthenticodeSignature -LiteralPath $env:SONARA_VERIFY_FILE; "
  + '@{ status = [string]$s.Status; subject = [string]$s.SignerCertificate.Subject } | ConvertTo-Json -Compress';

/**
 * Windows: PowerShell Get-AuthenticodeSignature on `file` (the path goes in through an environment variable, never
 * into the command text). → Promise<{ status, subject }> ({ status: 'Error' } when PowerShell could not tell).
 */
export function verifyAuthenticode(file, { spawnImpl = nodeSpawn, env = process.env, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    let child;
    let outText = '';
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => { try { child?.kill?.(); } catch { /* gone */ } done({ status: 'Error', subject: '' }); }, timeoutMs);
    try {
      child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', VERIFY_SCRIPT], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...env, SONARA_VERIFY_FILE: file },
      });
    } catch {
      done({ status: 'Error', subject: '' });
      return;
    }
    child.stdout?.on?.('data', (d) => { if (outText.length < 16_384) outText += String(d); });
    child.on?.('error', () => done({ status: 'Error', subject: '' }));
    child.on?.('close', () => {
      try {
        const j = JSON.parse(outText.trim());
        done({ status: String(j?.status ?? 'Error'), subject: String(j?.subject ?? '') });
      } catch {
        done({ status: 'Error', subject: '' });
      }
    });
  });
}

const INNO_EXIT = {
  1: 'the installer could not start',
  2: 'the installation was cancelled before it began (Windows may have asked for permission)',
  3: 'the installer failed while preparing',
  4: 'the installer failed while installing',
  5: 'the installation was cancelled',
  6: 'the installer was stopped',
  7: 'the installer could not prepare the installation (is Ollama running?)',
  8: 'the installer needs a restart of Windows first',
};

/**
 * Runs the (verified) Ollama installer silently, per user. → Promise<{ ok, code?, error? }>; never throws.
 * `env` reaches the Ollama app the installer launches at the end (OLLAMA_HOST / OLLAMA_ORIGINS).
 */
export function runWindowsInstaller(file, { spawnImpl = nodeSpawn, env = process.env, timeoutMs = INSTALL_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let child;
    const done = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => {
      try { child?.kill?.(); } catch { /* gone */ }
      done({ ok: false, code: 'timeout', error: `The Ollama installer did not finish within ${Math.round(timeoutMs / 60_000)} minutes` });
    }, timeoutMs);
    try {
      child = spawnImpl(file, [...INSTALLER_ARGS], { windowsHide: true, stdio: 'ignore', env });
    } catch (err) {
      done({ ok: false, code: 'spawn', error: spawnErrorText(err).replace('Ollama', 'the Ollama installer') });
      return;
    }
    child.on?.('error', (err) => done({ ok: false, code: err?.code === 'EACCES' || err?.code === 'EPERM' ? 'admin' : 'spawn', error: spawnErrorText(err).replace('Ollama', 'the Ollama installer') }));
    child.on?.('exit', (code) => {
      if (code === 0) done({ ok: true });
      else done({ ok: false, code: 'exit', error: `The Ollama installer stopped: ${INNO_EXIT[code] || `exit code ${code}`}` });
    });
  });
}

const PERSIST_ORIGINS_SCRIPT = "$ErrorActionPreference='Stop'; "
  + "$cur = [Environment]::GetEnvironmentVariable('OLLAMA_ORIGINS','User'); $list = @(); "
  + "if ($cur) { $list = @($cur -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ }) }; $changed = $false; "
  + "foreach ($o in ($env:SONARA_ADD_ORIGINS -split ',')) { if ($o -and ($list -notcontains $o)) { $list += $o; $changed = $true } }; "
  + "if ($changed) { [Environment]::SetEnvironmentVariable('OLLAMA_ORIGINS', ($list -join ','), 'User') }; "
  + '@{ changed = $changed } | ConvertTo-Json -Compress';

/**
 * Windows: adds the extension origins to the user's own OLLAMA_ORIGINS environment variable (HKCU\Environment),
 * keeping whatever is there. Then the Ollama app that starts at every login lets the extension in too, not only the
 * `ollama serve` SONARA starts. The origins go in through an environment variable, never into the command text.
 * → Promise<{ ok, changed? }>; never throws.
 */
export function persistUserOrigins({ spawnImpl = nodeSpawn, env = process.env, timeoutMs = 30_000 } = {}) {
  return new Promise((resolve) => {
    let child;
    let outText = '';
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => { try { child?.kill?.(); } catch { /* gone */ } done({ ok: false }); }, timeoutMs);
    try {
      child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PERSIST_ORIGINS_SCRIPT], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...env, SONARA_ADD_ORIGINS: EXTENSION_ORIGINS.join(',') },
      });
    } catch {
      done({ ok: false });
      return;
    }
    child.stdout?.on?.('data', (d) => { if (outText.length < 4096) outText += String(d); });
    child.on?.('error', () => done({ ok: false }));
    child.on?.('close', () => {
      try {
        const j = JSON.parse(outText.trim());
        done({ ok: true, changed: Boolean(j?.changed) });
      } catch {
        done({ ok: false });
      }
    });
  });
}

/** Process names of Ollama on Windows: the tray app (it starts the server) and the server itself. */
export const WINDOWS_OLLAMA_PROCESSES = Object.freeze(['ollama app.exe', 'ollama.exe']);

/**
 * Windows: quits the Ollama tray app and server (taskkill /F /IM, the names as separate arguments, no shell), so
 * Ollama can be started again with the extension origins. Only from the "Set up free AI" job (a click).
 * → Promise<{ ok }>; never throws ("not running" is fine).
 */
export async function stopWindowsOllama({ spawnImpl = nodeSpawn, timeoutMs = 15_000 } = {}) {
  for (const name of WINDOWS_OLLAMA_PROCESSES) {
    await new Promise((resolve) => {
      let child;
      const timer = setTimeout(() => { try { child?.kill?.(); } catch { /* gone */ } resolve(); }, timeoutMs);
      const done = () => { clearTimeout(timer); resolve(); };
      try {
        child = spawnImpl('taskkill.exe', ['/F', '/IM', name], { windowsHide: true, stdio: 'ignore' });
      } catch {
        done();
        return;
      }
      child.on?.('error', done);
      child.on?.('exit', done);
    });
  }
  return { ok: true };
}

/** A fresh, idle setup job. */
export function idleSetup() {
  return {
    state: 'idle', stage: null, plan: [], percent: 0, completed: 0, total: 0, cancellable: false,
    model: null, error: null, manual: null, test: null, extension: null, startedAt: null, finishedAt: null,
  };
}

/** How much of the bar each stage fills (relative weights; only the stages this run needs count). */
export const STAGE_WEIGHTS = Object.freeze({
  check: 2, 'download-ollama': 30, verify: 2, install: 8, start: 5, restart: 5, 'download-model': 45, select: 1, test: 7,
});

/**
 * createOllamaSetup({ getUrl, fetchImpl, spawnImpl, findBinary, onModelReady, log, now, ... }) → {
 *   info(ollamaStatus) → OllamaSetupInfo,        // what the Settings page shows
 *   start() → Promise<{ ok, already?, code?, error? }>,
 *   pull({ model }) → { ok, pull } | { ok: false, code, error },
 *   cancelPull() → pull, pullState() → pull, binary() → Promise<string|null>,
 *   autostart() → Promise<{ ok, skipped?, ... }>,   // server boot: start an installed Ollama, never download
 *   setup() → SetupJob, setupState() → SetupJob, cancelSetup() → { ok, setup }   // "Set up free AI"
 * }
 * The setup job needs the planner hooks: getStatus(refresh) → Ollama BackendStatus, activate(model) (select
 * provider local + Ollama + model, saved), runTest({ signal }) → the Settings Test result.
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
  platform = process.platform,
  tmpDir = path.join(os.tmpdir(), 'sonara-ollama-setup'),
  installerUrl = OLLAMA_WINDOWS_INSTALLER_URL,
  installerFetch = fetchImpl,
  verifySignature = (file) => verifyAuthenticode(file, { spawnImpl, env }),
  runInstaller = (file, opts) => runWindowsInstaller(file, { spawnImpl, ...opts }),
  installTimeoutMs = INSTALL_TIMEOUT_MS,
  binaryWaitMs = 15_000,
  getStatus = async () => null,
  activate = async () => {},
  runTest = async () => ({ ok: false, error: 'No test available' }),
  persistOrigins = () => (platform === 'win32' ? persistUserOrigins({ spawnImpl, env }) : Promise.resolve({ ok: false, skipped: true })),
  stopOllama = () => stopWindowsOllama({ spawnImpl }),
} = {}) {
  let pull = idlePull();
  let pullCtrl = null;
  let pullPromise = null; // settles with the final pull state of the latest download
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

  /**
   * Would the running Ollama answer the browser extension? Asks /api/tags with an extension Origin.
   * → 'ok' | 'blocked' (403: OLLAMA_ORIGINS lacks the extension origins) | 'unknown'
   */
  async function extensionAccess(base) {
    if (!base) return 'unknown';
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), PROBE_TIMEOUT_MS);
    try {
      const res = await fetchImpl(`${base}/api/tags`, { method: 'GET', headers: { Accept: 'application/json', Origin: EXTENSION_CHECK_ORIGIN }, signal: ctrl.signal });
      try { await res.text(); } catch { /* body unread is fine */ }
      if (res.status === 403) return 'blocked';
      return res.ok ? 'ok' : 'unknown';
    } catch {
      return 'unknown';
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
      // 'blocked': the browser extension gets 403 from this Ollama; "Set up free AI" repairs that.
      extensionAccess: running ? await extensionAccess(url()) : null,
      // 'forbidden (403)' / 'timed out' / 'unexpected reply': something answers on the port, so Start would not help.
      probeError: running ? null : (typeof ollamaStatus?.error === 'string' && ollamaStatus.error !== 'not running' ? ollamaStatus.error : null),
      starting: Boolean(starting),
      startError,
      hasModel: hasUsableModel(ollamaStatus),
      recommended: { ...RECOMMENDED_MODEL },
      alternatives: RECOMMENDED_MODELS.slice(1).map((m) => ({ ...m })),
      downloadUrl: OLLAMA_DOWNLOAD_URL,
      platform,
      canAutoInstall: platform === 'win32',
      manualInstall: { ...(MANUAL_INSTALL[platform] || MANUAL_INSTALL.linux) },
      pull: { ...pull },
      setup: snapshot(),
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
          env: { ...env, OLLAMA_HOST: serveHost(base), OLLAMA_ORIGINS: serveOrigins(env.OLLAMA_ORIGINS) },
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
    pullPromise = runPull(base, model, ctrl).catch(() => {}).then(() => ({ ...pull }));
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

  // ---- server boot: start an installed Ollama when the saved setting uses it (never downloads anything) ----
  async function autostart() {
    const base = url();
    if (!base) return { ok: false, skipped: 'bad-url' };
    if (await isRunning(base)) return { ok: true, skipped: 'running' };
    if (!(await binary())) return { ok: false, skipped: 'not-installed' };
    log('info', 'The AI setting uses Ollama: starting it in the background');
    return start();
  }

  // ---- "Set up free AI": one job, owned by the server, that the page starts, follows and cancels ----
  let job = idleSetup();
  let jobCtrl = null;
  let plan = [];

  const snapshot = () => ({ ...job, plan: [...job.plan], error: job.error ? { ...job.error } : null, manual: job.manual ? { ...job.manual } : null, test: job.test ? { ...job.test } : null });

  function setupState() {
    return snapshot();
  }

  function setup() {
    if (job.state === 'running') return snapshot();
    const ctrl = new AbortController();
    jobCtrl = ctrl;
    plan = ['check'];
    job = { ...idleSetup(), state: 'running', stage: 'check', cancellable: true, startedAt: Date.now() };
    log('info', 'Setting up free AI');
    runSetup(ctrl).catch((err) => {
      if (jobCtrl !== ctrl) return;
      finishJob(ctrl, { state: 'error', error: { code: 'internal', message: clip(err?.message || err) } });
    });
    return snapshot();
  }

  function cancelSetup() {
    if (job.state !== 'running' || !jobCtrl) return { ok: false, code: 'not-running', setup: snapshot() };
    if (!job.cancellable) return { ok: false, code: 'not-cancellable', setup: snapshot() };
    const ctrl = jobCtrl;
    jobCtrl = null;
    if (job.stage === 'download-model') cancelPull();
    job = { ...job, state: 'cancelled', cancellable: false, finishedAt: Date.now() };
    ctrl.abort();
    log('info', 'Free AI setup cancelled');
    return { ok: true, setup: snapshot() };
  }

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
    if (!plan.includes(stage)) plan.push(stage);
    return update(ctrl, { stage, cancellable, completed: 0, total: 0, percent: Math.max(job.percent, progressOf(stage, 0)) });
  }

  function finishJob(ctrl, patch) {
    if (jobCtrl !== ctrl) return;
    job = { ...job, cancellable: false, finishedAt: Date.now(), plan: [...plan], ...patch };
    jobCtrl = null;
    if (job.state === 'done') log('info', `Free AI is ready (${job.model})`);
    else if (job.state === 'manual') log('warn', `Free AI setup needs one manual step: ${job.manual?.reason}`);
    else if (job.state === 'error') log('warn', `Free AI setup stopped: ${job.error?.message}`);
  }

  const manualFor = (reason, extra = {}) => ({ reason, platform, ...(MANUAL_INSTALL[platform] || MANUAL_INSTALL.linux), ...extra });

  async function waitForBinary(ctrl) {
    const deadline = Date.now() + binaryWaitMs;
    for (;;) {
      const bin = await binary();
      if (bin || ctrl.signal.aborted || Date.now() >= deadline) return bin;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  async function installOllama(ctrl) {
    // 1. Download the official installer (resumes a partial file from an earlier try).
    plan = ['check', 'download-ollama', 'verify', 'install', 'start', 'download-model', 'select', 'test'];
    const dest = path.join(tmpDir, 'OllamaSetup.exe');
    // A file from an earlier try (left complete, or resumed) whose signature fails is downloaded once more from
    // the start before the page is sent to the manual install: a partial file from an older release, joined to the
    // rest of a newer one, fails the check through no fault of the download.
    for (let attempt = 0; ; attempt++) {
      let have = false;
      try { have = (await stat(dest)).isFile(); } catch { have = false; }
      let fresh = false;
      if (!have) {
        enter(ctrl, 'download-ollama');
        log('info', attempt ? 'Downloading the Ollama installer again from the start' : 'Downloading the Ollama installer from ollama.com');
        try {
          const got = await downloadFile({
            url: installerUrl, dest, fetchImpl: installerFetch, signal: ctrl.signal, stallMs,
            onProgress: ({ completed, total }) => update(ctrl, {
              completed, total, percent: Math.max(job.percent, progressOf('download-ollama', total ? completed / total : 0)),
            }),
          });
          fresh = !got?.resumed;
        } catch (err) {
          if (err?.code === 'aborted' || ctrl.signal.aborted) return false;
          finishJob(ctrl, { state: 'error', error: { code: 'download', message: clip(err?.message || err) } });
          return false;
        }
      }
      if (ctrl.signal.aborted) return false;
      // 2. Check it is really Ollama's signed installer.
      enter(ctrl, 'verify');
      let sig;
      try { sig = await verifySignature(dest); } catch { sig = null; }
      if (ctrl.signal.aborted) return false;
      if (signatureOk(sig)) break;
      await rm(dest, { force: true }).catch(() => {});
      await rm(`${dest}.part`, { force: true }).catch(() => {});
      await rm(`${dest}.part.meta`, { force: true }).catch(() => {});
      log('warn', `The Ollama installer's signature was not accepted (${clip(sig?.status || 'unknown', 40)})`);
      if (fresh || attempt > 0) {
        finishJob(ctrl, { state: 'manual', manual: manualFor('signature') });
        return false;
      }
    }
    // 3. Install it silently for this user (no admin rights). Not cancellable: stopping an installer half-way
    //    could leave a broken install.
    enter(ctrl, 'install', { cancellable: false });
    log('info', 'Installing Ollama for this Windows user');
    const base = url();
    const installEnv = { ...env, OLLAMA_HOST: serveHost(base), OLLAMA_ORIGINS: serveOrigins(env.OLLAMA_ORIGINS) };
    let r;
    try { r = await runInstaller(dest, { env: installEnv, timeoutMs: installTimeoutMs }); } catch (err) { r = { ok: false, code: 'spawn', error: clip(err?.message || err) }; }
    if (jobCtrl !== ctrl) return false;
    if (!r?.ok) {
      finishJob(ctrl, { state: 'manual', manual: manualFor(r?.code === 'admin' ? 'admin' : 'install', { detail: clip(r?.error || '', 160) }) });
      return false;
    }
    await rm(dest, { force: true }).catch(() => {});
    if (!(await waitForBinary(ctrl))) {
      if (jobCtrl === ctrl) finishJob(ctrl, { state: 'manual', manual: manualFor('install') });
      return false;
    }
    return true;
  }

  async function runSetup(ctrl) {
    // 0. Where are we? (Every step below is skipped when already done, so pressing the button again continues.)
    let status = await getStatus(true).catch(() => null);
    if (ctrl.signal.aborted) return;
    const running = Boolean(status?.running);
    const probeError = !running && typeof status?.error === 'string' && /forbidden|unexpected/.test(status.error) ? status.error : null;
    if (probeError) {
      return finishJob(ctrl, { state: 'error', error: { code: 'port-busy', message: `Something else answers on Ollama's address (${clip(probeError, 40)})` } });
    }
    if (!url()) return finishJob(ctrl, { state: 'error', error: { code: 'bad-url', message: 'The Ollama address must be on this computer' } });
    // Windows: let the browser extension in for good (the user's OLLAMA_ORIGINS), so it still works after the next
    // login, when Ollama's own app starts the server. Harmless to repeat; a failure only means a later restart may
    // need the button again.
    if (platform === 'win32') {
      const p = await Promise.resolve().then(persistOrigins).catch(() => ({ ok: false }));
      if (!p?.ok && !p?.skipped) log('warn', 'Could not save OLLAMA_ORIGINS for this Windows user');
      else if (p?.changed) log('info', 'Saved OLLAMA_ORIGINS for this Windows user (lets the browser extension use Ollama)');
      if (ctrl.signal.aborted) return;
    }
    if (!running) {
      // 1. Install Ollama if it is not there (Windows only; elsewhere the page shows the official one-liner).
      if (!(await binary())) {
        if (platform !== 'win32') return finishJob(ctrl, { state: 'manual', manual: manualFor('not-installed') });
        if (!(await installOllama(ctrl))) return;
      } else {
        plan = ['check', 'start', 'download-model', 'select', 'test'];
      }
      // 2. Start it (loopback only; the browser extension's origins allowed).
      enter(ctrl, 'start');
      const r = await start();
      if (ctrl.signal.aborted) return;
      if (!r.ok) return finishJob(ctrl, { state: 'error', error: { code: r.code || 'start', message: r.error || 'Could not start Ollama' } });
      status = await getStatus(true).catch(() => null);
      if (ctrl.signal.aborted) return;
    } else {
      plan = ['check', 'download-model', 'select', 'test'];
    }
    // 2b. An Ollama started without the extension origins (its own app, a terminal, before this setup) answers the
    //     browser extension with 403. On Windows, restart it with them (the clicked job; the setting above makes
    //     it last). Not while a model download runs: that would break it.
    const base = url();
    let access = await extensionAccess(base);
    if (ctrl.signal.aborted) return;
    if (access === 'blocked' && platform === 'win32' && pull.state !== 'running') {
      const at = plan.indexOf('start');
      if (!plan.includes('restart')) plan.splice(at >= 0 ? at + 1 : 1, 0, 'restart');
      enter(ctrl, 'restart', { cancellable: false });
      log('info', 'Ollama blocks the browser extension: restarting it with the extension allowed');
      try { await stopOllama(); } catch { /* checked below */ }
      const deadline = Date.now() + startWaitMs;
      while (Date.now() < deadline && (await isRunning(base))) await new Promise((r) => setTimeout(r, pollMs));
      if (jobCtrl !== ctrl) return;
      if (await isRunning(base)) {
        return finishJob(ctrl, { state: 'error', error: { code: 'restart', message: 'Ollama could not be restarted. Quit Ollama from the tray (right-click the icon, Quit), then press Set up free AI again' } });
      }
      const r = await start();
      if (jobCtrl !== ctrl) return;
      if (!r.ok) return finishJob(ctrl, { state: 'error', error: { code: r.code || 'start', message: r.error || 'Could not start Ollama' } });
      status = await getStatus(true).catch(() => null);
      access = await extensionAccess(base);
      if (jobCtrl !== ctrl) return;
    }
    update(ctrl, { extension: access });
    if (access === 'blocked') log('warn', 'Ollama still blocks the browser extension (OLLAMA_ORIGINS)');
    // 3. The model: the recommended one, another chat model already downloaded, or download the recommended one.
    const models = Array.isArray(status?.models) ? status.models : [];
    const ids = models.map((m) => (typeof m === 'string' ? m : m?.id)).filter(Boolean);
    let model = ids.includes(RECOMMENDED_MODEL.name) ? RECOMMENDED_MODEL.name : chooseModel(models);
    if (model && pull.state !== 'running') plan = plan.filter((st) => st !== 'download-model');
    if (!model || pull.state === 'running') {
      enter(ctrl, 'download-model');
      let wait;
      if (pull.state === 'running') {
        wait = pullPromise; // a download started from the Advanced buttons: follow it
      } else {
        const p = startPull({ model: RECOMMENDED_MODEL.name });
        if (!p.ok) return finishJob(ctrl, { state: 'error', error: { code: 'pull', message: p.error } });
        wait = pullPromise;
      }
      update(ctrl, { model: pull.model });
      const ticker = setInterval(() => {
        if (jobCtrl !== ctrl || pull.state !== 'running') return;
        const frac = Number.isFinite(pull.percent) ? pull.percent / 100 : 0;
        update(ctrl, { completed: pull.completed, total: pull.total, percent: Math.max(job.percent, progressOf('download-model', frac)), cancellable: pull.status !== SELECTING_STATUS });
      }, 250);
      let final;
      try { final = await wait; } finally { clearInterval(ticker); }
      if (ctrl.signal.aborted || jobCtrl !== ctrl) return;
      if (final?.state !== 'done') {
        if (final?.state === 'cancelled') return finishJob(ctrl, { state: 'cancelled' });
        return finishJob(ctrl, { state: 'error', error: { code: 'pull', message: final?.error || 'The model download stopped' } });
      }
      model = final.model;
    }
    // 4. Select it (provider Local, backend Ollama, this model; saved), then the normal Test.
    enter(ctrl, 'select', { cancellable: false });
    update(ctrl, { model });
    try {
      await activate(model);
    } catch (err) {
      return finishJob(ctrl, { state: 'error', error: { code: 'select', message: clip(err?.message || err) } });
    }
    if (ctrl.signal.aborted) return;
    enter(ctrl, 'test');
    let result;
    try { result = await runTest({ signal: ctrl.signal }); } catch (err) { result = { ok: false, error: clip(err?.message || err) }; }
    if (ctrl.signal.aborted || jobCtrl !== ctrl) return;
    const test = { ok: Boolean(result?.ok), ms: Number(result?.ms) || 0, model: result?.model || model, label: result?.spec?.label || null };
    if (!result?.ok) {
      return finishJob(ctrl, { state: 'error', test, error: { code: 'test', message: clip(result?.error || 'The test did not return a plan') } });
    }
    finishJob(ctrl, { state: 'done', stage: 'ready', percent: 100, test });
  }

  /**
   * Quit Ollama and start it again, so it looks for the graphics card again (it only does that when it starts: an
   * NVIDIA card that was off on battery stays unused until a restart). Windows only; refused during a download.
   */
  async function restart() {
    if (platform !== 'win32') return { ok: false, code: 'platform', error: 'Restarting Ollama from SONARA works on Windows only: quit and open Ollama yourself' };
    if (pull.state === 'running') return { ok: false, code: 'busy', error: 'A model is downloading: restart Ollama after it finishes' };
    const base = url();
    if (!base) return { ok: false, code: 'url', error: 'Ollama is not on this computer' };
    try { await stopOllama(); } catch { /* checked below */ }
    const deadline = Date.now() + startWaitMs;
    while (Date.now() < deadline && (await isRunning(base))) await new Promise((r) => setTimeout(r, pollMs));
    if (await isRunning(base)) return { ok: false, code: 'restart', error: 'Ollama did not quit. Quit it from the tray (right-click the icon, Quit) and open it again' };
    log('info', 'Restarting Ollama so it looks for the graphics card again');
    return start();
  }

  return {
    info,
    start,
    restart,
    autostart,
    setup,
    setupState,
    cancelSetup,
    pull: startPull,
    cancelPull,
    pullState: () => ({ ...pull }),
    binary,
  };
}
