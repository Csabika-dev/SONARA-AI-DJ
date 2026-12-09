// Self-updater (server/updater.js), the launcher's restart budget (server/launcher.js) and the /api/update routes,
// all with fakes: GitHub answers come from a fake fetch, git / tar / npm from a fake spawn, timers are recorded and
// fired by hand, and every install runs against a temporary folder. Nothing touches the network or this repo.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as realFs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { MAX_RESTARTS, RESTART_CODE, RESTART_WINDOW_MS, exitCodeFor, restartDecision } from '../server/launcher.js';
import {
  RELEASES_API, RESTART_DELAY_MS, SET_RETRY_MS, archiveUrl, checkArchiveListing, compareSemver, createUpdater,
  IN_PROGRESS_FILE, PORTABLE_MARKER, detectMode, plainNotes, downloadArchive, recoverInterruptedUpdate, isAllowedDownloadUrl, isNewer, isPreserved, isSafeEntry, keepList, parseSemver,
} from '../server/updater.js';

const temps = [];
after(async () => {
  for (const d of temps) await realFs.rm(d, { recursive: true, force: true });
});

async function tempDir() {
  const d = await realFs.mkdtemp(path.join(os.tmpdir(), 'sonara-upd-'));
  temps.push(d);
  return d;
}

/** A SONARA folder: package.json (+ .git when git) and a data dir. */
async function fakeRoot({ git = false, version = '0.6.0', files = {} } = {}) {
  const root = await tempDir();
  await realFs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'sonara', version }));
  if (git) await realFs.mkdir(path.join(root, '.git'));
  for (const [rel, text] of Object.entries(files)) {
    await realFs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await realFs.writeFile(path.join(root, rel), text);
  }
  const dataDir = path.join(root, 'data');
  await realFs.mkdir(dataDir, { recursive: true });
  return { root, dataDir };
}

/** spawn(bin, args, opts) whose result comes from handler({ bin, args, opts }) → { code, stdout, stderr } (may be async). */
function fakeSpawn(handler) {
  const calls = [];
  const spawnImpl = (bin, args, opts) => {
    calls.push({ bin, args, opts });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    Promise.resolve()
      .then(() => handler({ bin, args, opts }))
      .then((r = {}) => {
        if (r.stdout) child.stdout.emit('data', r.stdout);
        if (r.stderr) child.stderr.emit('data', r.stderr);
        child.emit('close', r.code ?? 0);
      });
    return child;
  };
  return { spawnImpl, calls };
}

function fakeTimers() {
  const list = [];
  const add = (fn, ms) => {
    const t = { fn, ms, cleared: false, unref() {} };
    list.push(t);
    return t;
  };
  const clear = (t) => { if (t) t.cleared = true; };
  return {
    list,
    setTimeout: add,
    setInterval: add,
    clearTimeout: clear,
    clearInterval: clear,
    pending: (ms) => list.filter((t) => !t.cleared && t.ms === ms),
    fire: (t) => { t.cleared = true; t.fn(); },
  };
}

const release = (tag, extra = {}) => ({ tag_name: tag, draft: false, prerelease: false, body: 'Notes', html_url: `https://github.com/Csabika-dev/SONARA-AI-DJ/releases/tag/${tag}`, published_at: '2026-12-01T10:00:00Z', ...extra });

/** fetch: the releases API answers `rel`; other URLs go to `routes[url]` (a Response or a function). */
function fakeFetch(rel, routes = {}) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (url === RELEASES_API) return rel === null ? new Response('{}', { status: 404 }) : Response.json(rel);
    const r = routes[url];
    if (typeof r === 'function') return r(url, opts);
    if (r) return r;
    return new Response('nope', { status: 404 });
  };
  return { fetchImpl, calls };
}

function makeUpdater(over = {}) {
  const timers = over.timers ?? fakeTimers();
  const exits = [];
  const logs = [];
  const u = createUpdater({
    version: '0.6.0',
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows', PATH: '' },
    timers,
    underLauncher: false,
    exit: (code) => exits.push(code),
    log: (level, msg) => logs.push([level, msg]),
    findGit: async () => '/fake/bin/git',
    config: {},
    saveConfig: async () => {},
    execPath: '/no/such/node',
    ...over,
  });
  return { u, timers, exits, logs };
}

describe('versions', () => {
  test('only plain x.y.z versions parse', () => {
    assert.deepEqual(parseSemver('v0.7.0'), [0, 7, 0]);
    assert.deepEqual(parseSemver('1.10.2'), [1, 10, 2]);
    for (const bad of ['v0.7.0-beta.1', '0.7', '0.7.0.1', 'latest', '', null, 'v1.2.3+build']) assert.equal(parseSemver(bad), null, String(bad));
  });

  test('compare is numeric and never offers an older or equal version', () => {
    assert.equal(compareSemver('0.10.0', '0.9.9'), 1);
    assert.equal(compareSemver('v1.0.0', '1.0.0'), 0);
    assert.equal(compareSemver('0.6.0', '0.7.0'), -1);
    assert.equal(compareSemver('0.7.0-rc.1', '0.6.0'), null);
    assert.equal(isNewer('0.7.0', '0.6.0'), true);
    assert.equal(isNewer('0.6.0', '0.6.0'), false);
    assert.equal(isNewer('0.5.9', '0.6.0'), false); // a dev checkout ahead of the release
    assert.equal(isNewer('0.7.0-beta', '0.6.0'), false);
  });
});

describe('archive checks', () => {
  test('unsafe entry names are refused', () => {
    assert.equal(isSafeEntry('SONARA-0.7.0/server/index.js'), true);
    for (const bad of ['/etc/passwd', '\\evil', 'C:/Windows/x', 'c:evil', 'top/../../evil', '..', 'top\\..\\x', 'a\0b', '']) {
      assert.equal(isSafeEntry(bad), false, bad);
    }
  });

  test('a listing needs one top folder and only safe names', () => {
    assert.deepEqual(checkArchiveListing('SONARA-AI-DJ-0.7.0/\nSONARA-AI-DJ-0.7.0/package.json\r\nSONARA-AI-DJ-0.7.0/server/a.js\n'), { ok: true, top: 'SONARA-AI-DJ-0.7.0' });
    assert.equal(checkArchiveListing('top/a\ntop/../../evil\n').ok, false);
    assert.equal(checkArchiveListing('top/a\n/abs\n').ok, false);
    assert.equal(checkArchiveListing('top/a\nother/b\n').ok, false);
    assert.equal(checkArchiveListing('').ok, false);
  });

  test('preserved paths: data, node_modules, .git and config keep entries', () => {
    const keep = keepList({ keep: ['music', 'web/custom.css', '../evil', '/abs', 'C:/x', 7] });
    assert.deepEqual(keep, ['music', 'web/custom.css']);
    for (const rel of ['data/config.json', 'node_modules/x/index.js', '.git/HEAD', 'music/a.mp3', 'web/custom.css']) assert.equal(isPreserved(rel, keep), true, rel);
    for (const rel of ['server/index.js', 'web/app.js', 'database.js', 'musical.js']) assert.equal(isPreserved(rel, keep), false, rel);
  });

  test('archive url: zip for Windows/macOS tar, tar.gz for GNU tar', () => {
    assert.equal(archiveUrl('0.7.0', 'win32'), 'https://codeload.github.com/Csabika-dev/SONARA-AI-DJ/zip/refs/tags/v0.7.0');
    assert.equal(archiveUrl('0.7.0', 'linux'), 'https://codeload.github.com/Csabika-dev/SONARA-AI-DJ/tar.gz/refs/tags/v0.7.0');
  });
});

describe('download', () => {
  test('redirect allowlist: only HTTPS GitHub download hosts', () => {
    assert.equal(isAllowedDownloadUrl('https://codeload.github.com/x'), true);
    assert.equal(isAllowedDownloadUrl('https://objects.githubusercontent.com/x'), true);
    assert.equal(isAllowedDownloadUrl('https://github.com/x'), true);
    assert.equal(isAllowedDownloadUrl('http://codeload.github.com/x'), false);
    assert.equal(isAllowedDownloadUrl('https://evil.example/x'), false);
    assert.equal(isAllowedDownloadUrl('https://github.com.evil.example/x'), false);
    assert.equal(isAllowedDownloadUrl('https://user:pw@github.com/x'), false);
  });

  test('follows allowed redirects and refuses one to another host', async () => {
    const dir = await tempDir();
    const start = 'https://github.com/a';
    const ok = fakeFetch(null, {
      [start]: new Response(null, { status: 302, headers: { location: 'https://codeload.github.com/b' } }),
      'https://codeload.github.com/b': new Response('ARCHIVE', { status: 200, headers: { 'content-length': '7' } }),
    });
    const r = await downloadArchive({ url: start, dest: path.join(dir, 'a.zip'), fetchImpl: ok.fetchImpl, timers: fakeTimers() });
    assert.equal(r.bytes, 7);
    assert.equal(await realFs.readFile(path.join(dir, 'a.zip'), 'utf8'), 'ARCHIVE');
    assert.ok(ok.calls.every((c) => c.opts.redirect === 'manual'));

    const evil = fakeFetch(null, { [start]: new Response(null, { status: 302, headers: { location: 'https://evil.example/b' } }) });
    await assert.rejects(downloadArchive({ url: start, dest: path.join(dir, 'b.zip'), fetchImpl: evil.fetchImpl, timers: fakeTimers() }), { code: 'insecure' });
    assert.equal(evil.calls.length, 1, 'the foreign host is never contacted');
    await assert.rejects(downloadArchive({ url: 'http://github.com/a', dest: path.join(dir, 'c.zip'), fetchImpl: evil.fetchImpl, timers: fakeTimers() }), { code: 'insecure' });
  });

  test('size cap', async () => {
    const dir = await tempDir();
    const url = 'https://codeload.github.com/big';
    const declared = fakeFetch(null, { [url]: new Response('x', { status: 200, headers: { 'content-length': String(500) } }) });
    await assert.rejects(downloadArchive({ url, dest: path.join(dir, 'a'), fetchImpl: declared.fetchImpl, maxBytes: 100, timers: fakeTimers() }), { code: 'too-big' });
    const streamed = fakeFetch(null, { [url]: new Response('y'.repeat(300), { status: 200 }) });
    await assert.rejects(downloadArchive({ url, dest: path.join(dir, 'b'), fetchImpl: streamed.fetchImpl, maxBytes: 100, timers: fakeTimers() }), { code: 'too-big' });
  });
});

describe('mode detection', () => {
  test('git checkout, downloaded copy, anything else', async () => {
    const g = await fakeRoot({ git: true });
    assert.equal(await detectMode({ rootDir: g.root, gitRunnable: async () => true }), 'git');
    // A git checkout without a working git is never treated as a downloaded copy (that could overwrite edits).
    assert.equal(await detectMode({ rootDir: g.root, gitRunnable: async () => false }), 'unsupported');
    const z = await fakeRoot();
    assert.equal(await detectMode({ rootDir: z.root, gitRunnable: async () => true }), 'zip');
    const other = await tempDir();
    await realFs.writeFile(path.join(other, 'package.json'), JSON.stringify({ name: 'something-else' }));
    assert.equal(await detectMode({ rootDir: other }), 'unsupported');
  });

  test('git is looked up through PATH, never the working folder', async () => {
    const { root, dataDir } = await fakeRoot({ git: true });
    const bin = await tempDir();
    await realFs.writeFile(path.join(bin, 'git.exe'), '');
    const sp = fakeSpawn(() => ({ code: 0, stdout: 'git version 2.50' }));
    const { u } = makeUpdater({ rootDir: root, dataDir, spawnImpl: sp.spawnImpl, findGit: null, env: { PATH: `.;relative;${bin}` } });
    assert.equal((await u.state()).mode, 'git');
    assert.equal(sp.calls[0].bin, path.join(bin, 'git.exe'));
    assert.deepEqual(sp.calls[0].args, ['--version']);
  });
});

describe('check', () => {
  test('a newer release is offered; equal, older, prerelease and draft are not', async () => {
    const { root, dataDir } = await fakeRoot();
    const cases = [
      [release('v0.7.0'), true, '0.7.0'],
      [release('v0.6.0'), false, '0.6.0'],
      [release('v0.5.0'), false, '0.5.0'],
      [release('v0.8.0', { prerelease: true }), false, null],
      [release('v0.8.0', { draft: true }), false, null],
      [release('v0.8.0-beta.1'), false, null],
      [null, false, null],
    ];
    for (const [rel, available, latest] of cases) {
      const f = fakeFetch(rel);
      const { u } = makeUpdater({ rootDir: root, dataDir, fetchImpl: f.fetchImpl, config: { auto: 'notify' } });
      const s = await u.check();
      assert.equal(s.available, available, JSON.stringify(rel));
      assert.equal(s.latest, latest);
      assert.equal(s.current, '0.6.0');
      assert.equal(typeof s.checkedAt, 'string');
      assert.equal(f.calls[0].opts.headers['User-Agent'], 'SONARA-updater');
      assert.equal(f.calls[0].opts.headers.Accept, 'application/vnd.github+json');
    }
  });

  test('state has the contract shape', async () => {
    const { root, dataDir } = await fakeRoot();
    const { u } = makeUpdater({ rootDir: root, dataDir, fetchImpl: fakeFetch(release('v0.7.0')).fetchImpl, config: { auto: 'notify' } });
    const s = await u.check();
    assert.deepEqual(Object.keys(s).sort(), ['available', 'blocked', 'checkedAt', 'current', 'job', 'latest', 'mode', 'notes', 'publishedAt', 'settings', 'url'].sort());
    assert.deepEqual(s.job, { state: 'idle', progress: null, error: null });
    assert.deepEqual(s.settings, { auto: 'notify' });
    assert.equal(s.mode, 'zip');
    assert.equal(s.blocked, null);
    assert.equal(s.notes, 'Notes');
  });

  test('a failed manual check is a short error; a background one is only logged', async () => {
    const { root, dataDir } = await fakeRoot();
    const fetchImpl = async () => { throw new Error('getaddrinfo failed for C:\\Users\\someone\\x'); };
    const { u, logs } = makeUpdater({ rootDir: root, dataDir, fetchImpl });
    assert.equal((await u.check()).job.state, 'idle');
    const s = await u.check({ manual: true });
    assert.equal(s.job.state, 'error');
    assert.doesNotMatch(s.job.error, /Users/);
    assert.ok(logs.every(([, m]) => !/someone/.test(m)), 'paths are scrubbed from logs');
  });
});

/** git answers for a clean checkout that fast-forwards to v0.7.0; override per command. */
function gitWorld(over = {}) {
  return fakeSpawn(({ args }) => {
    const key = args[0];
    if (over[key]) return over[key](args);
    if (key === '--version') return { code: 0, stdout: 'git version 2.50' };
    if (key === 'status') return { code: 0, stdout: '' };
    if (key === 'rev-parse') return { code: 0, stdout: `${'a'.repeat(40)}\n` };
    if (key === 'diff') return { code: 0, stdout: '' };
    return { code: 0 };
  });
}

describe('git install', () => {
  test('happy path: fetch the tag, fast-forward, restart under the launcher', async () => {
    const { root, dataDir } = await fakeRoot({ git: true });
    const sp = gitWorld();
    const { u, timers, exits } = makeUpdater({ rootDir: root, dataDir, spawnImpl: sp.spawnImpl, fetchImpl: fakeFetch(release('v0.7.0')).fetchImpl, underLauncher: true, config: { auto: 'notify' } });
    assert.equal((await u.check()).available, true);
    const r = await u.install();
    assert.equal(r.ok, true);
    await r.done;
    const cmds = sp.calls.map((c) => c.args.join(' '));
    assert.ok(cmds.includes('fetch --quiet origin refs/tags/v0.7.0:refs/tags/v0.7.0'), cmds.join('\n'));
    assert.ok(cmds.includes('merge --ff-only --quiet v0.7.0'));
    assert.ok(cmds.indexOf('status --porcelain --untracked-files=no') < cmds.indexOf('merge --ff-only --quiet v0.7.0'));
    assert.ok(!cmds.some((c) => c.startsWith('install')), 'no npm install when the packages did not change');
    for (const c of sp.calls) {
      assert.equal(c.bin, '/fake/bin/git');
      assert.equal(c.opts.shell, undefined);
      assert.equal(c.opts.cwd, root);
    }
    const s = await u.state();
    assert.equal(s.job.state, 'restarting');
    assert.equal(s.blocked, null);
    const [restart] = timers.pending(RESTART_DELAY_MS);
    assert.ok(restart);
    assert.deepEqual(exits, []);
    restart.fn();
    assert.deepEqual(exits, [75]);
  });

  test('without the launcher: done + no-launcher, and a second install is refused', async () => {
    const { root, dataDir } = await fakeRoot({ git: true });
    const { u, exits } = makeUpdater({ rootDir: root, dataDir, spawnImpl: gitWorld().spawnImpl, fetchImpl: fakeFetch(release('v0.7.0')).fetchImpl, config: { auto: 'notify' } });
    await u.check();
    await (await u.install()).done;
    const s = await u.state();
    assert.equal(s.job.state, 'done');
    assert.equal(s.blocked, 'no-launcher');
    assert.deepEqual(exits, []);
    const again = await u.install();
    assert.equal(again.ok, false);
    assert.equal(again.status, 409);
  });

  test('local changes: refused before anything is fetched', async () => {
    const { root, dataDir } = await fakeRoot({ git: true });
    let dirty = false;
    const sp = gitWorld({ status: () => ({ code: 0, stdout: dirty ? ' M server/index.js\n' : '' }) });
    const { u } = makeUpdater({ rootDir: root, dataDir, spawnImpl: sp.spawnImpl, fetchImpl: fakeFetch(release('v0.7.0')).fetchImpl, config: { auto: 'notify' } });
    await u.check();
    dirty = true;
    await (await u.install()).done;
    const s = await u.state();
    assert.equal(s.job.state, 'error');
    assert.equal(s.blocked, 'local-changes');
    assert.ok(!sp.calls.some((c) => c.args[0] === 'fetch' || c.args[0] === 'merge'));
    // A check also notices it.
    const { u: u2 } = makeUpdater({ rootDir: root, dataDir, spawnImpl: sp.spawnImpl, fetchImpl: fakeFetch(release('v0.7.0')).fetchImpl });
    const s2 = await u2.check();
    assert.equal(s2.blocked, 'local-changes');
    assert.equal(s2.job.state, 'idle', 'auto-install does not start with local changes');
  });

  test('diverged history: the fast-forward fails and nothing changes', async () => {
    const { root, dataDir } = await fakeRoot({ git: true });
    const sp = gitWorld({ merge: () => ({ code: 128, stderr: 'fatal: Not possible to fast-forward, aborting.' }) });
    const { u } = makeUpdater({ rootDir: root, dataDir, spawnImpl: sp.spawnImpl, fetchImpl: fakeFetch(release('v0.7.0')).fetchImpl, config: { auto: 'notify' } });
    await u.check();
    await (await u.install()).done;
    const s = await u.state();
    assert.equal(s.job.state, 'error');
    assert.equal(s.blocked, 'diverged');
    assert.ok(!sp.calls.some((c) => c.args[0] === 'reset'));
  });

  test('changed package.json runs npm through node + npm-cli.js; a failure goes back to the old version', async () => {
    const { root, dataDir } = await fakeRoot({ git: true });
    const nodeDir = await tempDir();
    const cli = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    await realFs.mkdir(path.dirname(cli), { recursive: true });
    await realFs.writeFile(cli, '');
    const execPath = path.join(nodeDir, 'node.exe');
    let npmCode = 0;
    const sp = gitWorld({ diff: () => ({ code: 0, stdout: 'package-lock.json\n' }) });
    const spawnImpl = (bin, args, opts) => (bin === execPath ? fakeSpawn(() => ({ code: npmCode, stderr: 'ERR in C:\\Users\\x' })).spawnImpl(bin, args, opts) : sp.spawnImpl(bin, args, opts));
    const calls = [];
    const wrapped = (bin, args, opts) => { calls.push({ bin, args, opts }); return spawnImpl(bin, args, opts); };
    const { u } = makeUpdater({ rootDir: root, dataDir, spawnImpl: wrapped, execPath, fetchImpl: fakeFetch(release('v0.7.0')).fetchImpl, config: { auto: 'notify' } });
    await u.check();
    await (await u.install()).done;
    const npm = calls.find((c) => c.bin === execPath);
    assert.deepEqual(npm.args, [cli, 'install', '--no-audit', '--no-fund']);
    assert.equal(npm.opts.cwd, root);
    assert.equal((await u.state()).job.state, 'done');

    npmCode = 1;
    const { u: u2 } = makeUpdater({ rootDir: root, dataDir, spawnImpl: wrapped, execPath, fetchImpl: fakeFetch(release('v0.7.0')).fetchImpl, config: { auto: 'notify' } });
    await u2.check();
    await (await u2.install()).done;
    const s = await u2.state();
    assert.equal(s.job.state, 'error');
    assert.match(s.job.error, /npm install/);
    assert.doesNotMatch(s.job.error, /Users/);
    assert.ok(sp.calls.some((c) => c.args.join(' ') === `reset --keep ${'a'.repeat(40)}`));
  });

  test('a Windows portable / Setup.exe copy (PORTABLE_MARKER) installs production packages only', async () => {
    const { root, dataDir } = await fakeRoot({ git: true, files: { [PORTABLE_MARKER]: '{"layout":"windows"}' } });
    const nodeDir = await tempDir();
    const cli = path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    await realFs.mkdir(path.dirname(cli), { recursive: true });
    await realFs.writeFile(cli, '');
    const execPath = path.join(nodeDir, 'node.exe');
    const sp = gitWorld({ diff: () => ({ code: 0, stdout: 'package.json\n' }) });
    const calls = [];
    const wrapped = (bin, args, opts) => {
      calls.push({ bin, args, opts });
      return bin === execPath ? fakeSpawn(() => ({ code: 0 })).spawnImpl(bin, args, opts) : sp.spawnImpl(bin, args, opts);
    };
    const { u } = makeUpdater({ rootDir: root, dataDir, spawnImpl: wrapped, execPath, fetchImpl: fakeFetch(release('v0.7.0')).fetchImpl, config: { auto: 'notify' } });
    await u.check();
    await (await u.install()).done;
    const npm = calls.find((c) => c.bin === execPath);
    assert.deepEqual(npm.args, [cli, 'install', '--no-audit', '--no-fund', '--omit=dev']);
    assert.equal(PORTABLE_MARKER, 'sonara-portable.json', 'scripts/build-windows.mjs writes this name');
  });

  test('without npm-cli.js on Windows the user is asked to run npm install', async () => {
    const { root, dataDir } = await fakeRoot({ git: true });
    const sp = gitWorld({ diff: () => ({ code: 0, stdout: 'package.json\n' }) });
    const { u } = makeUpdater({ rootDir: root, dataDir, spawnImpl: sp.spawnImpl, fetchImpl: fakeFetch(release('v0.7.0')).fetchImpl, config: { auto: 'notify' } });
    await u.check();
    await (await u.install()).done;
    assert.match((await u.state()).job.error, /npm install/);
  });
});

/** A zip world: the archive download, `tar -tf` listing and `tar -xf` that writes `files` under the -C folder. */
function zipWorld({ listing, files, top = 'SONARA-AI-DJ-0.7.0' }) {
  const url = archiveUrl('0.7.0', 'win32');
  const f = fakeFetch(release('v0.7.0'), {
    [url]: () => new Response(null, { status: 302, headers: { location: 'https://codeload.github.com/real.zip' } }),
    'https://codeload.github.com/real.zip': () => new Response('PK-ARCHIVE', { status: 200 }),
  });
  const sp = fakeSpawn(async ({ args }) => {
    if (args[0] === '-tf') return { code: 0, stdout: listing ?? Object.keys(files).map((k) => `${top}/${k}`).join('\n') };
    if (args[0] === '-xf') {
      const out = args[args.indexOf('-C') + 1];
      for (const [rel, text] of Object.entries(files)) {
        const p = path.join(out, top, rel);
        await realFs.mkdir(path.dirname(p), { recursive: true });
        await realFs.writeFile(p, text);
      }
      return { code: 0 };
    }
    return { code: 1 };
  });
  return { fetchImpl: f.fetchImpl, fetchCalls: f.calls, ...sp };
}

describe('zip install', () => {
  const PKG = JSON.stringify({ name: 'sonara', version: '0.6.0' });

  test('copies the release over the folder except data, node_modules, .git and kept paths', async () => {
    const { root, dataDir } = await fakeRoot({ files: { 'server/a.js': 'old a', 'web/custom.css': 'mine', 'data/config.json': '{}' } });
    await realFs.writeFile(path.join(root, 'package.json'), PKG);
    const w = zipWorld({
      files: {
        'package.json': PKG, 'server/a.js': 'new a', 'server/b.js': 'new b', 'web/custom.css': 'theirs',
        'data/config.json': '{"evil":1}', 'node_modules/x/i.js': 'x', '.git/HEAD': 'x',
      },
    });
    const { u } = makeUpdater({ rootDir: root, dataDir, fetchImpl: w.fetchImpl, spawnImpl: w.spawnImpl, config: { auto: 'notify', keep: ['web/custom.css'] } });
    await u.check();
    const r = await u.install();
    assert.equal(r.ok, true);
    await r.done;
    const s = await u.state();
    assert.equal(s.job.state, 'done', s.job.error);
    assert.equal(s.blocked, 'no-launcher');
    const read = (rel) => realFs.readFile(path.join(root, rel), 'utf8');
    assert.equal(await read('server/a.js'), 'new a');
    assert.equal(await read('server/b.js'), 'new b');
    assert.equal(await read('web/custom.css'), 'mine');
    assert.equal(await read('data/config.json'), '{}');
    await assert.rejects(realFs.stat(path.join(root, 'node_modules')));
    await assert.rejects(realFs.stat(path.join(root, '.git')));
    // tar by absolute path on Windows; temporary files cleaned up.
    assert.ok(w.calls.every((c) => c.bin === path.win32.join('C:\\Windows', 'System32', 'tar.exe')));
    assert.deepEqual(await realFs.readdir(path.join(dataDir, 'update')), []);
    assert.ok(w.fetchCalls.some((c) => c.url === 'https://codeload.github.com/real.zip'));
  });

  test('an archive with a .. entry is refused before anything is unpacked', async () => {
    const { root, dataDir } = await fakeRoot({ files: { 'server/a.js': 'old a' } });
    const w = zipWorld({ files: { 'server/a.js': 'new' }, listing: 'SONARA-AI-DJ-0.7.0/server/a.js\nSONARA-AI-DJ-0.7.0/../../evil.js\n' });
    const { u } = makeUpdater({ rootDir: root, dataDir, fetchImpl: w.fetchImpl, spawnImpl: w.spawnImpl, config: { auto: 'notify' } });
    await u.check();
    await (await u.install()).done;
    const s = await u.state();
    assert.equal(s.job.state, 'error');
    assert.match(s.job.error, /unsafe/);
    assert.ok(!w.calls.some((c) => c.args[0] === '-xf'));
    assert.equal(await realFs.readFile(path.join(root, 'server/a.js'), 'utf8'), 'old a');
  });

  test('a redirect to a foreign host fails the download', async () => {
    const { root, dataDir } = await fakeRoot();
    const url = archiveUrl('0.7.0', 'win32');
    const f = fakeFetch(release('v0.7.0'), { [url]: () => new Response(null, { status: 302, headers: { location: 'https://evil.example/x.zip' } }) });
    const { u } = makeUpdater({ rootDir: root, dataDir, fetchImpl: f.fetchImpl, spawnImpl: fakeSpawn(() => ({ code: 0 })).spawnImpl, config: { auto: 'notify' } });
    await u.check();
    await (await u.install()).done;
    assert.equal((await u.state()).job.state, 'error');
    assert.ok(!f.calls.some((c) => c.url.includes('evil')));
  });

  test('a failed copy rolls every replaced file back', async () => {
    const { root, dataDir } = await fakeRoot({ files: { 'server/a.js': 'old a', 'server/b.js': 'old b' } });
    await realFs.writeFile(path.join(root, 'package.json'), PKG);
    const w = zipWorld({ files: { 'package.json': PKG, 'server/a.js': 'new a', 'server/b.js': 'new b', 'server/c.js': 'new c' } });
    let renames = 0;
    const fsImpl = {
      ...realFs,
      rename: async (from, to) => {
        if (to.startsWith(path.join(root, 'server')) && from.endsWith('.sonara-update') && ++renames === 3) throw new Error('EBUSY');
        return realFs.rename(from, to);
      },
    };
    const { u } = makeUpdater({ rootDir: root, dataDir, fsImpl, fetchImpl: w.fetchImpl, spawnImpl: w.spawnImpl, config: { auto: 'notify' } });
    await u.check();
    await (await u.install()).done;
    const s = await u.state();
    assert.equal(s.job.state, 'error');
    const read = (rel) => realFs.readFile(path.join(root, rel), 'utf8');
    assert.equal(await read('server/a.js'), 'old a');
    assert.equal(await read('server/b.js'), 'old b');
    await assert.rejects(realFs.stat(path.join(root, 'server', 'c.js')), 'a file the update added is removed again');
  });
});

describe('set playing and automatic installs', () => {
  test('never installs while a set is playing (409 set-playing)', async () => {
    const { root, dataDir } = await fakeRoot({ git: true });
    const sp = gitWorld();
    const { u } = makeUpdater({ rootDir: root, dataDir, spawnImpl: sp.spawnImpl, fetchImpl: fakeFetch(release('v0.7.0')).fetchImpl, isSetRunning: () => true, config: { auto: 'notify' } });
    const s = await u.check();
    assert.equal(s.blocked, 'set-playing');
    const r = await u.install();
    assert.deepEqual([r.ok, r.status, r.blocked], [false, 409, 'set-playing']);
    assert.ok(!sp.calls.some((c) => c.args[0] === 'fetch'));
  });

  test('auto install waits for the set to end, then installs', async () => {
    const { root, dataDir } = await fakeRoot({ git: true });
    let playing = true;
    const sp = gitWorld();
    const { u, timers } = makeUpdater({ rootDir: root, dataDir, spawnImpl: sp.spawnImpl, fetchImpl: fakeFetch(release('v0.7.0')).fetchImpl, isSetRunning: () => playing, config: { auto: 'install' } });
    const s = await u.check();
    assert.equal(s.job.state, 'idle');
    const [retry] = timers.pending(SET_RETRY_MS);
    assert.ok(retry, 'a retry is scheduled');
    timers.fire(retry); // still playing: schedules again
    assert.equal(timers.pending(SET_RETRY_MS).length, 1);
    playing = false;
    timers.fire(timers.pending(SET_RETRY_MS)[0]);
    for (let i = 0; i < 50 && (await u.state()).job.state !== 'done'; i++) await new Promise((r) => setImmediate(r));
    assert.equal((await u.state()).job.state, 'done');
    assert.ok(sp.calls.some((c) => c.args[0] === 'merge'));
  });

  test('a restart waits while a set plays', async () => {
    const { root, dataDir } = await fakeRoot({ git: true });
    let playing = false;
    const { u, timers, exits } = makeUpdater({ rootDir: root, dataDir, spawnImpl: gitWorld().spawnImpl, fetchImpl: fakeFetch(release('v0.7.0')).fetchImpl, isSetRunning: () => playing, underLauncher: true, config: { auto: 'notify' } });
    await u.check();
    await (await u.install()).done;
    playing = true;
    timers.fire(timers.pending(RESTART_DELAY_MS)[0]);
    assert.deepEqual(exits, []);
    playing = false;
    timers.fire(timers.list.filter((t) => !t.cleared).at(-1));
    assert.deepEqual(exits, [75]);
  });

  test('notify and off never install; settings are validated and saved', async () => {
    const { root, dataDir } = await fakeRoot({ git: true });
    const sp = gitWorld();
    const saved = [];
    const { u } = makeUpdater({ rootDir: root, dataDir, spawnImpl: sp.spawnImpl, fetchImpl: fakeFetch(release('v0.7.0')).fetchImpl, config: { auto: 'notify' }, saveConfig: async (p) => saved.push(p) });
    assert.equal((await u.check()).job.state, 'idle');
    assert.ok(!sp.calls.some((c) => c.args[0] === 'fetch'));
    await assert.rejects(u.setSettings({ auto: 'sometimes' }));
    const s = await u.setSettings({ auto: 'off' });
    assert.deepEqual(s.settings, { auto: 'off' });
    assert.deepEqual(saved, [{ update: { auto: 'off' } }]);
  });

  test('start: first check after 30 s, then every 6 h; stop clears them', async () => {
    const { root, dataDir } = await fakeRoot();
    const { u, timers } = makeUpdater({ rootDir: root, dataDir, fetchImpl: fakeFetch(null).fetchImpl });
    u.start();
    assert.equal(timers.pending(30_000).length, 1);
    assert.equal(timers.pending(6 * 60 * 60_000).length, 1);
    u.stop();
    assert.equal(timers.list.filter((t) => !t.cleared).length, 0);
  });

  test('a folder that is not SONARA is unsupported', async () => {
    const root = await tempDir();
    const { u } = makeUpdater({ rootDir: root, dataDir: path.join(root, 'data'), fetchImpl: fakeFetch(release('v0.7.0')).fetchImpl });
    const s = await u.check();
    assert.equal(s.mode, 'unsupported');
    assert.equal(s.blocked, 'unsupported');
    assert.equal((await u.install()).blocked, 'unsupported');
  });
});

describe('launcher restart budget', () => {
  test('restarts on 75 only, at most 5 times per 10 minutes', () => {
    let history = [];
    const t0 = 1_000_000;
    for (let i = 0; i < MAX_RESTARTS; i++) {
      const d = restartDecision(RESTART_CODE, history, t0 + i * 1000);
      assert.equal(d.restart, true);
      history = d.history;
    }
    const sixth = restartDecision(RESTART_CODE, history, t0 + 10_000);
    assert.equal(sixth.restart, false);
    assert.equal(sixth.exhausted, true);
    const later = restartDecision(RESTART_CODE, history, t0 + RESTART_WINDOW_MS + 5000);
    assert.equal(later.restart, true, 'old restarts fall out of the window');
    assert.equal(restartDecision(0, [], t0).restart, false);
    assert.equal(restartDecision(1, [], t0).restart, false);
  });

  test('exit code passes through', () => {
    assert.equal(exitCodeFor(0, null), 0);
    assert.equal(exitCodeFor(3, null), 3);
    assert.equal(exitCodeFor(null, 'SIGTERM'), 1);
  });
});

describe('/api/update routes', () => {
  test('host only; settings validated; install refused with 409 when nothing is new', async () => {
    const { createServer } = await import('../server/index.js');
    const { root, dataDir } = await fakeRoot();
    const music = await tempDir();
    const app = await createServer({
      port: 0, host: '127.0.0.1', dataDir, musicDir: music, rootDir: root, log: () => {},
      updaterOptions: { fetchImpl: fakeFetch(release('v0.6.0')).fetchImpl, spawnImpl: fakeSpawn(() => ({ code: 1 })).spawnImpl, timers: fakeTimers() },
    });
    try {
      await app.ready;
      const hostH = { Authorization: `Bearer ${app.auth.hostToken}`, 'Content-Type': 'application/json' };
      assert.equal((await fetch(`${app.url}/api/update`)).status, 401);
      const g = await (await fetch(`${app.url}/api/update`, { headers: hostH })).json();
      assert.equal(typeof g.update.current, 'string');
      assert.equal(g.update.settings.auto, 'install');
      const c = await fetch(`${app.url}/api/update/check`, { method: 'POST', headers: hostH });
      assert.equal(c.status, 200);
      assert.equal((await c.json()).update.available, false);
      const i = await fetch(`${app.url}/api/update/install`, { method: 'POST', headers: hostH });
      assert.equal(i.status, 409);
      const ib = await i.json();
      assert.equal(typeof ib.error, 'string');
      assert.equal(typeof ib.message, 'string');
      assert.equal((await fetch(`${app.url}/api/update/settings`, { method: 'POST', headers: hostH, body: JSON.stringify({ auto: 'never' }) })).status, 400);
      const s = await fetch(`${app.url}/api/update/settings`, { method: 'POST', headers: hostH, body: JSON.stringify({ auto: 'notify' }) });
      assert.equal((await s.json()).update.settings.auto, 'notify');
      const cfg = JSON.parse(await realFs.readFile(path.join(dataDir, 'config.json'), 'utf8'));
      assert.equal(cfg.update.auto, 'notify');
    } finally {
      await app.close();
    }
  });
});

describe('interrupted zip update', () => {
  test('the next start puts every replaced file back and removes the added ones', async () => {
    const { root, dataDir } = await fakeRoot({ files: { 'web/a.js': 'new a', 'web/b.js': 'old b', 'web/new.js': 'added' } });
    const updateDir = path.join(dataDir, 'update');
    await realFs.mkdir(path.join(updateDir, 'backup-0.7.0', 'web'), { recursive: true });
    await realFs.writeFile(path.join(updateDir, 'backup-0.7.0', 'web', 'a.js'), 'old a');
    await realFs.writeFile(path.join(root, 'web', 'b.js.sonara-update'), 'half');
    await realFs.writeFile(path.join(updateDir, IN_PROGRESS_FILE), JSON.stringify({
      target: '0.7.0',
      files: [
        { rel: 'web/a.js', existed: true }, // replaced: restored from the backup
        { rel: 'web/b.js', existed: true }, // not reached: left as it is
        { rel: 'web/new.js', existed: false }, // added by the update: removed
        { rel: '../outside.txt', existed: false }, // never outside the folder
      ],
    }));
    const r = await recoverInterruptedUpdate({ rootDir: root, dataDir });
    assert.equal(r.recovered, true);
    assert.equal(await realFs.readFile(path.join(root, 'web', 'a.js'), 'utf8'), 'old a');
    assert.equal(await realFs.readFile(path.join(root, 'web', 'b.js'), 'utf8'), 'old b');
    await assert.rejects(realFs.stat(path.join(root, 'web', 'new.js')));
    await assert.rejects(realFs.stat(path.join(root, 'web', 'b.js.sonara-update')));
    await assert.rejects(realFs.stat(path.join(updateDir, IN_PROGRESS_FILE)));
    assert.deepEqual(await recoverInterruptedUpdate({ rootDir: root, dataDir }), { recovered: false });
  });
});

test('release notes become plain text', () => {
  const body = '## What is new\r\n**Full Changelog**: https://github.com/x/y/compare/a...b\n\n<!-- hidden -->\n**Firefox:** `file.zip` see [the guide](https://example.com/g)\n<!-- /hidden -->\n\n\n\nEnd';
  assert.equal(plainNotes(body), 'What is new\nFull Changelog: https://github.com/x/y/compare/a...b\n\n\nFirefox: file.zip see the guide (https://example.com/g)\n\nEnd'.replace('\n\n\nFirefox', '\n\nFirefox'));
  assert.equal(plainNotes('<!-- never closed'), '');
});
