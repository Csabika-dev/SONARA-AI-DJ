// Self-updater (BeamMP-server-manager style): check the latest GitHub release, download it, replace the files,
// restart. Two ways to install, picked from what the SONARA folder is:
//   git  a git checkout (rootDir/.git + git on PATH): `git fetch` the release tag, `git merge --ff-only` it. Refuses
//        when tracked files were edited ('local-changes') or the history went its own way ('diverged').
//   zip  a downloaded copy (package.json name 'sonara'): the release archive from codeload.github.com goes into
//        <data>/update/, is checked (one top folder, no absolute or '..' entries), unpacked with the system tar and
//        copied over the folder file by file (temp + rename), except data/, node_modules/, .git/ and the paths in
//        config.json `update.keep`. Every replaced file is backed up first, so a failed copy is rolled back.
// Both run `npm install` when package.json or package-lock.json changed (with --omit=dev in a Windows portable or
// installed copy, recognised by its PORTABLE_MARKER file: those ship production packages only and their own Node.js
// in node/, which no release archive contains, so an update never touches it). Nothing is installed while a set
// is playing. After an install under server/launcher.js (SONARA_LAUNCHER=1) the server exits with code 75 and the
// launcher starts the new version; without it the job ends 'done' with blocked 'no-launcher' ("restart SONARA").
// Settings live in data/config.json `update`: { auto: 'install' | 'notify' | 'off', keep?: [relative paths] }.
// Only plain x.y.z releases count; drafts, prereleases and anything not newer than this version are ignored, so a
// development checkout ahead of the last release never "updates" backwards. Errors are short and carry no paths.

import { spawn as nodeSpawn } from 'node:child_process';
import * as nodeFs from 'node:fs/promises';
import path from 'node:path';
import { runCommand, scrubPaths } from './remix/runtime.js';

export const REPO = 'Csabika-dev/SONARA-AI-DJ';
export const RELEASES_API = `https://api.github.com/repos/${REPO}/releases/latest`;
export const APK_URL = `https://github.com/${REPO}/releases/latest/download/sonara-remote.apk`;
export const USER_AGENT = 'SONARA-updater';
export const AUTO_LEVELS = Object.freeze(['install', 'notify', 'off']);
export const DEFAULT_AUTO = 'install';
export const RESTART_EXIT_CODE = 75;
export const RESTART_DELAY_MS = 1000;
export const FIRST_CHECK_MS = 30_000;
export const CHECK_INTERVAL_MS = 6 * 60 * 60_000;
export const SET_RETRY_MS = 5 * 60_000; // auto-install waits this long while a set is playing
export const MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024;
export const ALLOWED_DOWNLOAD_HOSTS = Object.freeze(['github.com', 'codeload.github.com', 'objects.githubusercontent.com']);
/** Top-level names never overwritten by a zip install (in addition to config `update.keep`). */
export const PRESERVED = Object.freeze(['data', 'node_modules', '.git']);
/** Written by scripts/build-windows.mjs at the top of the portable zip and the Setup.exe install. */
export const PORTABLE_MARKER = 'sonara-portable.json';
const DEP_FILES = ['package.json', 'package-lock.json'];
const MAX_REDIRECTS = 5;
const MAX_NOTES = 4000;
const CHECK_TIMEOUT_MS = 15_000;
const STALL_MS = 60_000;
const GIT_TIMEOUT_MS = 5 * 60_000;
const NPM_TIMEOUT_MS = 15 * 60_000;
const TAR_TIMEOUT_MS = 5 * 60_000;

const clip = (s, n = 200) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const shortError = (s) => clip(scrubPaths(s), 240);

/** 'v1.2.3' / '1.2.3' → [1, 2, 3]; anything else (prereleases, build tags, 4 parts) → null. */
export function parseSemver(text) {
  const m = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(String(text ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** -1 | 0 | 1, or null when either side is not a plain x.y.z version. */
export function compareSemver(a, b) {
  const x = parseSemver(a);
  const y = parseSemver(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

/** True only when `latest` is a plain x.y.z strictly newer than `current`. */
export const isNewer = (latest, current) => compareSemver(latest, current) === 1;

/** The release archive for a version: zip where the system tar reads zip (Windows, macOS), tar.gz for GNU tar. */
export function archiveUrl(version, platform = process.platform) {
  const kind = platform === 'linux' ? 'tar.gz' : 'zip';
  return `https://codeload.github.com/${REPO}/${kind}/refs/tags/v${version}`;
}

/** HTTPS on one of the GitHub download hosts. */
export function isAllowedDownloadUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password && ALLOWED_DOWNLOAD_HOSTS.includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** { auto } from config.json `update` (lenient). */
export function cleanUpdateSettings(raw) {
  const auto = AUTO_LEVELS.includes(raw?.auto) ? raw.auto : DEFAULT_AUTO;
  return { auto };
}

/** config.json `update.keep`: relative paths (forward slashes, no '..') a zip install leaves alone. */
export function keepList(raw) {
  const list = Array.isArray(raw?.keep) ? raw.keep : [];
  return list
    .filter((s) => typeof s === 'string' && s.length <= 300)
    .map((s) => s.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, ''))
    .filter((s) => s && !s.startsWith('/') && !/^[A-Za-z]:/.test(s) && !s.split('/').includes('..'));
}

/** Is `rel` (forward slashes, relative to the SONARA folder) left alone by a zip install? */
export function isPreserved(rel, keep = []) {
  const first = rel.split('/')[0];
  if (PRESERVED.includes(first)) return true;
  return keep.some((k) => rel === k || rel.startsWith(`${k}/`));
}

/** An archive entry name that may be unpacked: relative, no '..', no drive letter, no NUL. */
export function isSafeEntry(name) {
  if (typeof name !== 'string' || !name || name.includes('\0')) return false;
  if (/^[\\/]/.test(name) || /^[A-Za-z]:/.test(name)) return false;
  return !name.split(/[\\/]/).includes('..');
}

/**
 * Checks a `tar -tf` listing. → { ok: true, top } (the single top folder) | { ok: false, error }.
 */
export function checkArchiveListing(text) {
  const names = String(text ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!names.length) return { ok: false, error: 'The update archive is empty' };
  let top = null;
  for (const name of names) {
    if (!isSafeEntry(name)) return { ok: false, error: 'The update archive contains an unsafe file name' };
    const first = name.replace(/^\.\//, '').split(/[\\/]/)[0];
    if (top === null) top = first;
    else if (first !== top) return { ok: false, error: 'The update archive does not have one top folder' };
  }
  if (!top || top === '.') return { ok: false, error: 'The update archive does not have one top folder' };
  return { ok: true, top };
}

/** Finds a program on PATH (absolute entries only, never the working folder). → absolute path | null */
export async function findOnPath(name, { platform = process.platform, env = process.env, fs = nodeFs } = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const exe = platform === 'win32' && !/\.exe$/i.test(name) ? `${name}.exe` : name;
  const pathVar = env.PATH ?? env.Path ?? env.path ?? '';
  for (const dir of String(pathVar).split(platform === 'win32' ? ';' : ':')) {
    const d = dir.trim().replace(/^"(.*)"$/, '$1');
    if (!d || !p.isAbsolute(d)) continue;
    const file = p.join(d, exe);
    try {
      if ((await fs.stat(file)).isFile()) return file;
    } catch { /* not here */ }
  }
  return null;
}

/**
 * How to run npm without a shell: node's bundled npm-cli.js with this node (Windows refuses to spawn npm.cmd
 * without a shell). → { bin, args } | null
 */
export async function npmCommand({ execPath = process.execPath, platform = process.platform, env = process.env, fs = nodeFs } = {}) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const dir = p.dirname(execPath);
  const candidates = [p.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), p.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')];
  for (const cli of candidates) {
    try {
      if ((await fs.stat(cli)).isFile()) return { bin: execPath, args: [cli] };
    } catch { /* not here */ }
  }
  if (platform !== 'win32') {
    const npm = await findOnPath('npm', { platform, env, fs });
    if (npm) return { bin: npm, args: [] };
  }
  return null;
}

/**
 * Downloads `url` to `dest`: HTTPS only, redirects followed by hand and only to the GitHub download hosts, at most
 * `maxBytes`. → { bytes }. Throws Error with `code`: 'insecure' | 'http' | 'too-big' | 'network' | 'stalled'.
 */
export async function downloadArchive({ url, dest, fetchImpl, fs = nodeFs, maxBytes = MAX_DOWNLOAD_BYTES, onProgress = () => {}, timers = globalThis, stallMs = STALL_MS }) {
  const fail = (code, message) => Object.assign(new Error(message), { code });
  let current = url;
  let res = null;
  const ctrl = new AbortController();
  let stalled = false;
  let stallTimer = null;
  const arm = () => {
    timers.clearTimeout(stallTimer);
    stallTimer = timers.setTimeout(() => { stalled = true; ctrl.abort(); }, stallMs);
    stallTimer?.unref?.();
  };
  let fh = null;
  try {
    for (let hop = 0; ; hop++) {
      if (!isAllowedDownloadUrl(current)) throw fail('insecure', 'The update download went to an unexpected address');
      arm();
      try {
        res = await fetchImpl(current, { method: 'GET', redirect: 'manual', signal: ctrl.signal, headers: { 'User-Agent': USER_AGENT } });
      } catch (err) {
        throw stalled ? fail('stalled', 'The update download stalled') : fail('network', `Could not download the update: ${clip(err?.message || err, 120)}`);
      }
      if (typeof res.url === 'string' && res.url && !isAllowedDownloadUrl(res.url)) throw fail('insecure', 'The update download went to an unexpected address');
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers?.get?.('location');
        try { await res.body?.cancel?.(); } catch { /* not read */ }
        if (!loc || hop >= MAX_REDIRECTS) throw fail('http', 'The update download redirected too often');
        try { current = new URL(loc, current).href; } catch { throw fail('insecure', 'The update download went to an unexpected address'); }
        continue;
      }
      break;
    }
    if (res.status !== 200) throw fail('http', `The update download answered HTTP ${res.status}`);
    const total = Number(res.headers?.get?.('content-length')) || 0;
    if (total > maxBytes) throw fail('too-big', 'The update is unexpectedly large');
    const reader = res.body?.getReader?.();
    if (!reader) throw fail('network', 'The update download sent no data');
    await fs.mkdir(path.dirname(dest), { recursive: true });
    fh = await fs.open(dest, 'w');
    let bytes = 0;
    for (;;) {
      arm();
      let chunk;
      try {
        chunk = await reader.read();
      } catch (err) {
        throw stalled ? fail('stalled', 'The update download stalled') : fail('network', `The update download broke off: ${clip(err?.message || err, 120)}`);
      }
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) {
        try { await reader.cancel(); } catch { /* gone */ }
        throw fail('too-big', 'The update is unexpectedly large');
      }
      await fh.write(chunk.value);
      onProgress({ completed: bytes, total });
    }
    return { bytes };
  } finally {
    timers.clearTimeout(stallTimer);
    await fh?.close().catch(() => {});
  }
}

/** Every regular file under `dir` as forward-slash relative paths (symlinks and other specials are skipped). */
async function listFiles(fs, dir, prefix = '') {
  const out = [];
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await listFiles(fs, path.join(dir, entry.name), rel)));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

async function exists(fs, file) {
  try {
    await fs.stat(file);
    return true;
  } catch {
    return false;
  }
}

async function readOrNull(fs, file) {
  try {
    return await fs.readFile(file);
  } catch {
    return null;
  }
}

/** Mode of a SONARA folder: 'git' | 'zip' | 'unsupported'. */
/**
 * Release notes as plain text for the page: GitHub's markdown without hidden <!-- --> blocks, heading marks,
 * bold/italic/code marks; [text](url) becomes "text (url)". The page shows it with textContent only.
 */
export function plainNotes(body) {
  return String(body ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?(-->|$)/g, '')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)')
    .replace(/\*\*|__|`/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const IN_PROGRESS_FILE = 'in-progress.json';

/**
 * A zip install that was cut off (console closed, crash, power loss) leaves a marker in <dataDir>/update: put every
 * file back from the backup and remove the files the update added, so SONARA starts on the version that worked.
 * Run by the launcher before it starts the server (and by start() when there is no launcher). → { recovered }
 */
export async function recoverInterruptedUpdate({ rootDir, dataDir, fs = nodeFs, log = () => {} }) {
  const updateDir = path.join(dataDir, 'update');
  const marker = path.join(updateDir, IN_PROGRESS_FILE);
  let info;
  try { info = JSON.parse(await fs.readFile(marker, 'utf8')); } catch { return { recovered: false }; }
  const root = path.resolve(rootDir);
  const target = typeof info?.target === 'string' && parseSemver(`v${info.target}`) ? info.target : null;
  const backupDir = target ? path.join(updateDir, `backup-${target}`) : null;
  for (const entry of Array.isArray(info?.files) ? info.files : []) {
    const rel = typeof entry?.rel === 'string' ? entry.rel : '';
    if (!rel || !isSafeEntry(rel)) continue;
    const dest = path.resolve(root, ...rel.split('/'));
    if (!dest.startsWith(root + path.sep)) continue;
    try {
      await fs.rm(`${dest}.sonara-update`, { force: true });
      if (entry.existed) {
        if (!backupDir) continue;
        const backup = path.join(backupDir, ...rel.split('/'));
        if (await exists(fs, backup)) {
          await fs.writeFile(`${dest}.sonara-update`, await fs.readFile(backup));
          await fs.rename(`${dest}.sonara-update`, dest);
        }
      } else {
        await fs.rm(dest, { force: true });
      }
    } catch (err) {
      log('warn', `Could not restore a file after an interrupted update: ${scrubPaths(String(err?.message || err)).slice(0, 160)}`);
    }
  }
  if (backupDir) await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
  await fs.rm(marker, { force: true }).catch(() => {});
  log('warn', 'An update was interrupted: the previous version was put back');
  return { recovered: true };
}

export async function detectMode({ rootDir, fs = nodeFs, gitRunnable = async () => false }) {
  if (await exists(fs, path.join(rootDir, '.git'))) {
    // A git checkout is only ever updated through git: copying a release over it could overwrite the user's own
    // edits. Without a working git it can't update automatically.
    return (await gitRunnable()) ? 'git' : 'unsupported';
  }
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(rootDir, 'package.json'), 'utf8'));
    if (pkg?.name === 'sonara') return 'zip';
  } catch { /* not a SONARA folder */ }
  return 'unsupported';
}

const idleJob = () => ({ state: 'idle', progress: null, error: null });

/**
 * createUpdater({ rootDir, dataDir, version, fetchImpl, spawnImpl, fsImpl?, isSetRunning, log, platform, env, timers,
 *   underLauncher, exit?, config?, saveConfig?, execPath?, findGit? })
 * → { check({ manual }), install({ auto }), state(), setSettings({ auto }), start(), stop() }
 */
export function createUpdater({
  rootDir,
  dataDir,
  version,
  fetchImpl = globalThis.fetch,
  spawnImpl = nodeSpawn,
  fsImpl = nodeFs,
  isSetRunning = () => false,
  log = () => {},
  platform = process.platform,
  env = process.env,
  timers = globalThis,
  underLauncher = env.SONARA_LAUNCHER === '1',
  exit = (code) => process.exit(code),
  config = undefined, // config.json `update` as loaded by the server (default: read it from dataDir)
  saveConfig = null, // async (patch) => void (default: merge into dataDir/config.json)
  execPath = process.execPath,
  findGit = null, // async () => absolute git path | null (default: PATH lookup)
  now = () => new Date(),
} = {}) {
  const fs = fsImpl;
  const configFile = path.join(dataDir, 'config.json');
  let settings = cleanUpdateSettings(config);
  let keep = keepList(config);
  let settingsLoaded = config !== undefined;
  let status = { current: version, latest: null, available: false, notes: '', url: null, publishedAt: null, checkedAt: null };
  let job = idleJob();
  let stickyBlock = null; // { reason: 'local-changes' | 'diverged', version }
  let installed = false; // files replaced, waiting for a restart
  let autoFailedVersion = null;
  let modePromise = null;
  let gitBin;
  let checking = null;
  let firstTimer = null;
  let intervalTimer = null;
  let retryTimer = null;
  let restartTimer = null;
  let stopped = false;

  const busy = () => ['downloading', 'installing', 'restarting'].includes(job.state);
  const setJob = (patch) => { job = { ...job, ...patch }; };
  const unref = (t) => { t?.unref?.(); return t; };

  async function loadSettings() {
    if (settingsLoaded) return;
    settingsLoaded = true;
    try {
      const c = JSON.parse(await fs.readFile(configFile, 'utf8'));
      settings = cleanUpdateSettings(c?.update);
      keep = keepList(c?.update);
    } catch { /* defaults */ }
  }

  async function persist(patch) {
    if (saveConfig) return saveConfig(patch);
    let c = {};
    try { c = JSON.parse(await fs.readFile(configFile, 'utf8')) || {}; } catch { c = {}; }
    await fs.mkdir(dataDir, { recursive: true });
    await fs.writeFile(`${configFile}.tmp`, JSON.stringify({ ...c, ...patch }, null, 2));
    await fs.rename(`${configFile}.tmp`, configFile);
    return undefined;
  }

  async function git() {
    if (gitBin === undefined) {
      try {
        gitBin = findGit ? (await findGit()) || null : await findOnPath('git', { platform, env, fs });
      } catch {
        gitBin = null;
      }
    }
    return gitBin;
  }

  const gitEnv = () => ({ ...env, GIT_TERMINAL_PROMPT: '0' });
  async function runGit(args, timeoutMs = GIT_TIMEOUT_MS) {
    const bin = await git();
    if (!bin) return { code: null, stdout: '', stderr: 'git not found' };
    return runCommand(spawnImpl, bin, args, { cwd: rootDir, env: gitEnv(), timeoutMs });
  }

  function mode() {
    modePromise ??= detectMode({
      rootDir, fs,
      gitRunnable: async () => (await git()) !== null && (await runGit(['--version'], 15_000)).code === 0,
    });
    return modePromise;
  }

  function blockedNow(m) {
    if (m === 'unsupported') return 'unsupported';
    if (installed && !underLauncher) return 'no-launcher';
    if (stickyBlock && stickyBlock.version === status.latest) return stickyBlock.reason;
    if (status.available && isSetRunning()) return 'set-playing';
    return null;
  }

  async function state() {
    await loadSettings();
    const m = await mode();
    return {
      ...status,
      mode: m,
      blocked: blockedNow(m),
      settings: { ...settings },
      job: { ...job },
    };
  }

  // ---- checking ----

  async function fetchLatest() {
    const ctrl = new AbortController();
    const timer = unref(timers.setTimeout(() => ctrl.abort(), CHECK_TIMEOUT_MS));
    try {
      const res = await fetchImpl(RELEASES_API, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/vnd.github+json' }, signal: ctrl.signal });
      if (res.status === 404) return null; // no release yet
      if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}`);
      return await res.json();
    } finally {
      timers.clearTimeout(timer);
    }
  }

  async function doCheck({ manual = false } = {}) {
    await loadSettings();
    if (busy()) return state();
    const before = job;
    setJob({ state: 'checking', progress: null, error: null });
    try {
      const rel = await fetchLatest();
      const tag = typeof rel?.tag_name === 'string' ? rel.tag_name : '';
      const usable = rel && rel.draft !== true && rel.prerelease !== true && parseSemver(tag);
      const latest = usable ? parseSemver(tag).join('.') : null;
      const url = typeof rel?.html_url === 'string' && /^https:\/\/github\.com\//.test(rel.html_url) ? rel.html_url.slice(0, 300) : null;
      status = {
        current: version,
        latest,
        available: latest !== null && isNewer(latest, version),
        notes: usable && typeof rel.body === 'string' ? plainNotes(rel.body).slice(0, MAX_NOTES) : '',
        url: usable ? url : null,
        publishedAt: usable && typeof rel.published_at === 'string' ? rel.published_at.slice(0, 40) : null,
        checkedAt: now().toISOString(),
      };
      // An install's result stays visible; a failed earlier check does not outlive a check that worked.
      job = before.state === 'done' || (before.state === 'error' && !checkFailed) ? before : idleJob();
      checkFailed = false;
      if (status.available) {
        log('info', `SONARA ${latest} is available (this is ${version})`);
        if ((await mode()) === 'git' && !installed) {
          const s = await runGit(['status', '--porcelain', '--untracked-files=no'], 30_000);
          if (s.code === 0 && s.stdout.trim()) stickyBlock = { reason: 'local-changes', version: latest };
          else if (s.code === 0 && stickyBlock?.reason === 'local-changes') stickyBlock = null;
        }
      }
    } catch (err) {
      log('warn', `Update check failed: ${shortError(err?.message || err)}`);
      if (manual) checkFailed = true;
      job = manual ? { state: 'error', progress: null, error: 'Could not reach GitHub to check for updates' } : before;
    }
    maybeAutoInstall();
    return state();
  }

  function check(opts) {
    checking ??= doCheck(opts).finally(() => { checking = null; });
    return checking;
  }

  function maybeAutoInstall() {
    if (stopped || settings.auto !== 'install' || !status.available || installed || busy()) return;
    if (autoFailedVersion === status.latest) return;
    if (stickyBlock && stickyBlock.version === status.latest) return;
    if (isSetRunning()) {
      if (!retryTimer) {
        retryTimer = unref(timers.setTimeout(() => { retryTimer = null; maybeAutoInstall(); }, SET_RETRY_MS));
      }
      return;
    }
    install({ auto: true }).catch(() => {});
  }

  // ---- installing ----

  async function install({ auto = false } = {}) {
    await loadSettings();
    const m = await mode();
    const refuse = (reason, error) => ({ ok: false, status: 409, blocked: reason, error });
    if (busy() || job.state === 'checking') return refuse(null, 'An update is already running');
    if (m === 'unsupported') return refuse('unsupported', 'This SONARA folder cannot be updated automatically');
    if (installed) return refuse(underLauncher ? null : 'no-launcher', 'The update is installed: restart SONARA to finish');
    if (!status.available || !status.latest) return refuse(null, 'No update available');
    if (isSetRunning()) return refuse('set-playing', 'Stop the set first: SONARA updates between sets');
    const target = status.latest;
    stickyBlock = null;
    setJob({ state: m === 'zip' ? 'downloading' : 'installing', progress: m === 'zip' ? 0 : null, error: null });
    log('info', `Installing SONARA ${target} (${m}${auto ? ', automatic' : ''})`);
    const done = (m === 'git' ? installGit(target) : installZip(target))
      .then((r) => finish(r, target, auto))
      .catch((err) => finish({ ok: false, error: shortError(err?.message || err) || 'The update failed' }, target, auto));
    return { ok: true, done };
  }

  function finish(r, target, auto) {
    if (!r.ok) {
      if (r.block) stickyBlock = { reason: r.block, version: target };
      if (auto) autoFailedVersion = target;
      setJob({ state: 'error', progress: null, error: r.error });
      log('warn', `Update to ${target} failed: ${r.error}`);
      return;
    }
    installed = true;
    log('info', `SONARA ${target} is installed`);
    if (!underLauncher) {
      setJob({ state: 'done', progress: 1, error: null });
      log('info', 'Restart SONARA to finish the update (start it with "npm start" to restart by itself next time)');
      return;
    }
    setJob({ state: 'restarting', progress: 1, error: null });
    scheduleRestart();
  }

  function scheduleRestart() {
    restartTimer = timers.setTimeout(() => {
      restartTimer = null;
      // Never cut a playing set: the new version starts when the music stops.
      if (isSetRunning()) return scheduleRestart();
      log('info', 'Restarting SONARA for the update');
      exit(RESTART_EXIT_CODE);
      return undefined;
    }, isSetRunning() ? 15_000 : RESTART_DELAY_MS);
  }

  const needsNpm = (changed) => changed.some((f) => DEP_FILES.includes(f));

  let checkFailed = false; // the job's 'error' came from a check, not an install

  async function runNpm() {
    const cmd = await npmCommand({ execPath, platform, env, fs });
    if (!cmd) return { ok: false, error: 'Could not find npm: run "npm install" in the SONARA folder' };
    setJob({ state: 'installing' });
    log('info', 'Installing updated packages (npm install)');
    // Plain install (no --omit=dev): it must not prune a developer's tools (esbuild, web-ext) from node_modules. A
    // Windows portable / Setup.exe copy has no developer tools and should not download them.
    const portable = await exists(fs, path.join(rootDir, PORTABLE_MARKER));
    const args = [...cmd.args, 'install', '--no-audit', '--no-fund', ...(portable ? ['--omit=dev'] : [])];
    const r = await runCommand(spawnImpl, cmd.bin, args, { cwd: rootDir, env, timeoutMs: NPM_TIMEOUT_MS });
    if (r.code !== 0) {
      log('warn', `npm install failed: ${shortError(r.stderr.split(/\r?\n/).filter(Boolean).slice(-3).join(' | '))}`);
      return { ok: false, error: 'npm install failed: run "npm install" in the SONARA folder' };
    }
    return { ok: true };
  }

  /** After a rollback: bring node_modules back in line with the restored lockfile (a failed install may have changed it). */
  async function repairDeps() {
    const again = await runNpm();
    if (!again.ok) log('warn', 'node_modules may not match the previous version: run "npm install" in the SONARA folder');
  }

  async function installGit(target) {
    const tag = `v${target}`;
    const st = await runGit(['status', '--porcelain', '--untracked-files=no'], 30_000);
    if (st.code !== 0) return { ok: false, error: 'git status failed' };
    if (st.stdout.trim()) return { ok: false, block: 'local-changes', error: 'SONARA has local changes: commit or undo them, then update' };
    const head = await runGit(['rev-parse', 'HEAD'], 30_000);
    const before = head.code === 0 ? head.stdout.trim() : null;
    if (!before || !/^[0-9a-f]{40,64}$/.test(before)) return { ok: false, error: 'Could not read the current git version' };
    setJob({ state: 'downloading', progress: null });
    const f = await runGit(['fetch', '--quiet', 'origin', `refs/tags/${tag}:refs/tags/${tag}`]);
    if (f.code !== 0) return { ok: false, error: 'Could not download the update (git fetch failed)' };
    setJob({ state: 'installing', progress: null });
    const diff = await runGit(['diff', '--name-only', before, tag, '--', ...DEP_FILES], 30_000);
    const changed = diff.code === 0 ? diff.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [...DEP_FILES];
    const merge = await runGit(['merge', '--ff-only', '--quiet', tag]);
    if (merge.code !== 0) return { ok: false, block: 'diverged', error: 'This git checkout has its own commits: update it by hand (git pull)' };
    if (needsNpm(changed)) {
      const n = await runNpm();
      if (!n.ok) {
        // Back to the version that worked; --keep refuses to touch anything edited since.
        const back = await runGit(['reset', '--keep', before]);
        if (back.code !== 0) log('warn', 'Could not return to the previous version after npm install failed');
        else await repairDeps();
        return n;
      }
    }
    return { ok: true };
  }

  async function installZip(target) {
    const updateDir = path.join(dataDir, 'update');
    const ext = platform === 'linux' ? 'tar.gz' : 'zip';
    const archive = path.join(updateDir, `sonara-${target}.${ext}`);
    const extractDir = path.join(updateDir, `extract-${target}`);
    const backupDir = path.join(updateDir, `backup-${target}`);
    // Never a bare 'tar' on Windows: process lookup there checks the working folder before PATH.
    const tarBin = platform === 'win32' ? path.win32.join(env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    const cleanup = async () => {
      await fs.rm(extractDir, { recursive: true, force: true }).catch(() => {});
      await fs.rm(archive, { force: true }).catch(() => {});
    };
    try {
      await fs.rm(extractDir, { recursive: true, force: true }).catch(() => {});
      await downloadArchive({
        url: archiveUrl(target, platform), dest: archive, fetchImpl, fs, timers,
        onProgress: ({ completed, total }) => setJob({ progress: total ? Math.min(1, completed / total) : null }),
      });
      setJob({ state: 'installing', progress: 0 });
      const list = await runCommand(spawnImpl, tarBin, ['-tf', archive], { env, timeoutMs: TAR_TIMEOUT_MS });
      if (list.code !== 0) return { ok: false, error: 'Could not read the update archive' };
      const checked = checkArchiveListing(list.stdout);
      if (!checked.ok) return { ok: false, error: checked.error };
      await fs.mkdir(extractDir, { recursive: true });
      const x = await runCommand(spawnImpl, tarBin, ['-xf', archive, '-C', extractDir], { env, timeoutMs: TAR_TIMEOUT_MS });
      if (x.code !== 0) return { ok: false, error: 'Could not unpack the update archive' };
      const src = path.join(extractDir, checked.top);
      try {
        const pkg = JSON.parse(await fs.readFile(path.join(src, 'package.json'), 'utf8'));
        if (pkg?.name !== 'sonara') throw new Error('not sonara');
      } catch {
        return { ok: false, error: 'The update archive is not a SONARA release' };
      }
      const files = (await listFiles(fs, src)).filter((rel) => !isPreserved(rel, keep));
      const root = path.resolve(rootDir);
      const changed = [];
      for (const f of DEP_FILES) {
        const a = await readOrNull(fs, path.join(root, f));
        const b = await readOrNull(fs, path.join(src, f));
        if (a === null && b === null) continue;
        if (!a || !b || !a.equals(b)) changed.push(f);
      }
      // Marker first: if the copy is cut off, recoverInterruptedUpdate() restores the old files on the next start.
      const marker = path.join(updateDir, IN_PROGRESS_FILE);
      const planned = [];
      for (const rel of files) planned.push({ rel, existed: await exists(fs, path.join(root, ...rel.split('/'))) });
      await fs.writeFile(marker, JSON.stringify({ target, files: planned }));
      const r = await copyOver({ src, root, files, backupDir });
      if (!r.ok) { await fs.rm(marker, { force: true }).catch(() => {}); return r; }
      if (needsNpm(changed)) {
        const n = await runNpm();
        if (!n.ok) {
          await rollback(r.applied);
          await fs.rm(marker, { force: true }).catch(() => {});
          await repairDeps();
          return n;
        }
      }
      await fs.rm(marker, { force: true }).catch(() => {});
      await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
      return { ok: true };
    } finally {
      await cleanup();
    }
  }

  /** Copies every file over the folder (temp + rename), backing each replaced one up first. */
  async function copyOver({ src, root, files, backupDir }) {
    await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    const applied = []; // { dest, backup: path | null }
    try {
      let i = 0;
      for (const rel of files) {
        const dest = path.resolve(root, ...rel.split('/'));
        if (!dest.startsWith(root + path.sep)) throw new Error('unsafe path in the update');
        const from = path.join(src, ...rel.split('/'));
        const data = await fs.readFile(from);
        const old = await readOrNull(fs, dest);
        if (old && old.equals(data)) { i++; continue; }
        let backup = null;
        if (old) {
          backup = path.join(backupDir, ...rel.split('/'));
          await fs.mkdir(path.dirname(backup), { recursive: true });
          await fs.writeFile(backup, old);
        }
        await fs.mkdir(path.dirname(dest), { recursive: true });
        const tmp = `${dest}.sonara-update`;
        await fs.writeFile(tmp, data);
        await fs.rename(tmp, dest);
        applied.push({ dest, backup });
        setJob({ progress: Math.min(1, ++i / files.length) });
      }
      return { ok: true, applied };
    } catch (err) {
      log('warn', `Update copy failed, rolling back: ${shortError(err?.message || err)}`);
      await rollback(applied);
      return { ok: false, error: 'Could not replace the SONARA files; the previous version was kept' };
    }
  }

  async function rollback(applied) {
    for (const { dest, backup } of [...applied].reverse()) {
      try {
        if (backup) {
          const tmp = `${dest}.sonara-update`;
          await fs.writeFile(tmp, await fs.readFile(backup));
          await fs.rename(tmp, dest);
        } else {
          await fs.rm(dest, { force: true });
        }
      } catch (err) {
        log('warn', `Could not restore a file during rollback: ${shortError(err?.message || err)}`);
      }
    }
  }

  // ---- settings and timers ----

  async function setSettings({ auto } = {}) {
    await loadSettings();
    if (!AUTO_LEVELS.includes(auto)) throw Object.assign(new Error(`auto must be one of ${AUTO_LEVELS.join(', ')}`), { code: 'invalid' });
    settings = { auto };
    let saved = {};
    try { saved = JSON.parse(await fs.readFile(configFile, 'utf8'))?.update || {}; } catch { saved = {}; }
    await persist({ update: { ...(saved && typeof saved === 'object' ? saved : {}), auto } });
    if (auto === 'install') {
      autoFailedVersion = null;
      maybeAutoInstall();
    }
    return state();
  }

  function start() {
    stopped = false;
    if (!underLauncher) recoverInterruptedUpdate({ rootDir, dataDir, fs, log }).catch(() => {});
    // Scheduled even when auto is 'off' (the setting may change); the checks are skipped while it is off.
    const tick = async () => {
      await loadSettings();
      if (stopped || settings.auto === 'off') return;
      await check().catch(() => {});
    };
    firstTimer = unref(timers.setTimeout(() => { firstTimer = null; tick(); }, FIRST_CHECK_MS));
    intervalTimer = unref(timers.setInterval(tick, CHECK_INTERVAL_MS));
  }

  function stop() {
    stopped = true;
    timers.clearTimeout(firstTimer);
    timers.clearInterval(intervalTimer);
    timers.clearTimeout(retryTimer);
    timers.clearTimeout(restartTimer);
    firstTimer = intervalTimer = retryTimer = restartTimer = null;
  }

  return { check, install, state, setSettings, start, stop };
}
