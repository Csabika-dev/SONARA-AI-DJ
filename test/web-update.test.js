// Updates on the desktop page (web/ui/updatePanel.js): server state -> view model, blocked reasons -> text, version
// change detection (page reload after a restart, extension reload after an update), the polling watcher with fake
// timers and a fake api, the Settings block and the "new version" notice, and every text in English and Hungarian.

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import en from '../web/i18n/en.js';
import hu from '../web/i18n/hu.js';
import { setLanguage } from '../web/i18n/index.js';
import { createFakeDocument, FakeElement } from './ytm-helpers.js';
import {
  ACTIVE_STATES, AUTO_MODES, BLOCKED_REASONS, JOB_STATES, LAST_VERSION_KEY, UPDATE_POLL_MS, JOB_POLL_MS, HEALTH_POLL_MS,
  awaitingRestart, blockedKey, checkLastVersion, createUpdatePanel, createUpdateWatcher, errorDetail, formatReleaseDate,
  lastVersionStep, mountUpdateNotice, notesNeedToggle, plainVersion, safeReleaseUrl, shouldNotify, updateView, versionChanged,
} from '../web/ui/updatePanel.js';

const source = readFileSync(new URL('../web/ui/updatePanel.js', import.meta.url), 'utf8');

const upd = (over = {}) => ({
  current: '0.6.0', latest: 'v0.7.0', available: true, notes: 'Faster mixing.', url: 'https://github.com/x/y/releases/tag/v0.7.0',
  publishedAt: '2026-12-03T10:00:00Z', checkedAt: '2026-12-07T09:00:00Z', mode: 'git', blocked: null,
  settings: { auto: 'notify' }, job: { state: 'idle', progress: null, error: null }, ...over,
});

/** Fake timers: setTimeout/clearTimeout recorded, run by hand. */
function fakeTimers() {
  let id = 0;
  const pending = new Map();
  return {
    setTimeout(fn, ms) { pending.set(++id, { fn, ms }); return id; },
    clearTimeout(i) { pending.delete(i); },
    pending: () => [...pending.values()],
    async fire() {
      const [[i, entry]] = [...pending.entries()];
      pending.delete(i);
      await entry.fn();
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('version helpers', () => {
  test('plainVersion drops a leading v; versionChanged needs both sides', () => {
    assert.equal(plainVersion('v0.7.0'), '0.7.0');
    assert.equal(plainVersion(' 0.7.0 '), '0.7.0');
    assert.equal(plainVersion(null), '');
    assert.equal(versionChanged('0.6.0', '0.7.0'), true);
    assert.equal(versionChanged('v0.7.0', '0.7.0'), false);
    assert.equal(versionChanged(null, '0.7.0'), false);
    assert.equal(versionChanged('0.6.0', undefined), false);
  });

  test('lastVersionStep: first load only stores, a change reloads the extension, same version does nothing', () => {
    assert.deepEqual(lastVersionStep(null, '0.6.0'), { reloadExtension: false, store: true });
    assert.deepEqual(lastVersionStep('0.6.0', '0.7.0'), { reloadExtension: true, store: true });
    assert.deepEqual(lastVersionStep('0.7.0', 'v0.7.0'), { reloadExtension: false, store: false });
    assert.deepEqual(lastVersionStep('0.6.0', ''), { reloadExtension: false, store: false });
    assert.deepEqual(lastVersionStep(42, '0.7.0'), { reloadExtension: false, store: true }, 'garbage counts as nothing stored');
  });

  test('checkLastVersion asks the bridge to reload only after a change, and never throws', async () => {
    const store = new Map();
    const storage = { get: (k) => store.get(k) ?? null, set: (k, v) => store.set(k, v) };
    let reloads = 0;
    const bridge = { reloadExtension: async () => { reloads += 1; return { ok: true }; } };
    let version = '0.6.0';
    const fetchHealth = async () => ({ version });

    assert.deepEqual(await checkLastVersion({ fetchHealth, storage, bridge }), { version: '0.6.0', reloaded: false });
    assert.equal(store.get(LAST_VERSION_KEY), '0.6.0');
    assert.equal(reloads, 0, 'first load: nothing to reload');

    assert.equal((await checkLastVersion({ fetchHealth, storage, bridge })).reloaded, false);
    assert.equal(reloads, 0);

    version = '0.7.0';
    assert.deepEqual(await checkLastVersion({ fetchHealth, storage, bridge }), { version: '0.7.0', reloaded: true });
    assert.equal(reloads, 1);
    assert.equal(store.get(LAST_VERSION_KEY), '0.7.0');

    version = '0.8.0';
    const r = await checkLastVersion({ fetchHealth, storage, bridge: { reloadExtension: async () => { throw new Error('gone'); } } });
    assert.equal(r.reloaded, false);
    assert.equal(store.get(LAST_VERSION_KEY), '0.8.0', 'stored even when the extension did not answer');

    version = '0.9.0';
    assert.equal((await checkLastVersion({ fetchHealth, storage, bridge: {} })).version, '0.9.0', 'a bridge without the method');
    assert.equal((await checkLastVersion({ fetchHealth, storage, bridge: null })).reloaded, false);
    assert.deepEqual(await checkLastVersion({ fetchHealth: async () => { throw new Error('down'); }, storage, bridge }), { version: '', reloaded: false });
  });
});

describe('blocked reasons and small helpers', () => {
  test('every blocked reason has its own key, unknown ones a generic key, none -> null', () => {
    const keys = BLOCKED_REASONS.map(blockedKey);
    assert.equal(new Set(keys).size, BLOCKED_REASONS.length);
    assert.equal(blockedKey('local-changes'), 'update.blocked.localChanges');
    assert.equal(blockedKey('set-playing'), 'update.blocked.setPlaying');
    assert.equal(blockedKey('no-launcher'), 'update.blocked.noLauncher');
    assert.equal(blockedKey('something-new'), 'update.blocked.other');
    assert.equal(blockedKey(null), null);
  });

  test('friendly texts for the blocked reasons', () => {
    assert.match(en['update.blocked.localChanges'], /own changes, update it with git/);
    assert.match(en['update.blocked.setPlaying'], /Updates install when no set is playing/);
    assert.match(en['update.blocked.noLauncher'], /Restart SONARA to finish the update/);
  });

  test('notes toggle, release link, dates, error details', () => {
    assert.equal(notesNeedToggle('short'), false);
    assert.equal(notesNeedToggle('a\nb\nc\nd\ne'), true);
    assert.equal(notesNeedToggle('x'.repeat(400)), true);
    assert.equal(safeReleaseUrl('https://github.com/a/b/releases/tag/v1'), 'https://github.com/a/b/releases/tag/v1');
    assert.equal(safeReleaseUrl('javascript:alert(1)'), null);
    assert.equal(safeReleaseUrl('http://github.com/a'), null);
    assert.match(formatReleaseDate('2026-12-03T10:00:00Z', 'en'), /2026/);
    assert.match(formatReleaseDate('2026-12-03T10:00:00Z', 'hu'), /2026/);
    assert.equal(formatReleaseDate('nope'), '');
    assert.equal(formatReleaseDate(null), '');
    assert.equal(errorDetail(new Error('POST /api/update/install failed: HTTP 409 (set-playing)')), 'set-playing');
    assert.equal(errorDetail(new Error('offline')), 'offline');
  });

  test('awaitingRestart: under the launcher, or done without it', () => {
    assert.equal(awaitingRestart(upd({ job: { state: 'restarting' } })), true);
    assert.equal(awaitingRestart(upd({ job: { state: 'done' }, blocked: 'no-launcher' })), true);
    assert.equal(awaitingRestart(upd({ job: { state: 'done' } })), false);
    assert.equal(awaitingRestart(null), false);
  });

  test('shouldNotify: once per version, not while Off or while installing', () => {
    assert.equal(shouldNotify(upd(), null), true);
    assert.equal(shouldNotify(upd(), '0.7.0'), false);
    assert.equal(shouldNotify(upd({ settings: { auto: 'off' } }), null), false);
    assert.equal(shouldNotify(upd({ available: false }), null), false);
    assert.equal(shouldNotify(upd({ job: { state: 'downloading', progress: 0.2 } }), null), false);
    assert.equal(shouldNotify(upd({ settings: { auto: 'install' } }), null), true);
  });
});

describe('updateView (server state -> what the panel shows)', () => {
  test('nothing yet / server unreachable', () => {
    assert.equal(updateView(null).statusKey, 'update.status.notChecked');
    const v = updateView(null, { loadError: 'HTTP 500' });
    assert.equal(v.statusKey, 'update.status.unreachable');
    assert.equal(v.tone, 'error');
    assert.equal(v.canInstall, false);
    assert.equal(v.auto, 'notify');
  });

  test('available and not blocked: Update now', () => {
    const v = updateView(upd());
    assert.equal(v.current, '0.6.0');
    assert.equal(v.latest, '0.7.0');
    assert.equal(v.statusKey, 'update.status.available');
    assert.deepEqual(v.statusVars, { version: '0.7.0' });
    assert.equal(v.canInstall, true);
    assert.equal(v.blockedKey, null);
    assert.equal(v.notes, 'Faster mixing.');
  });

  test('up to date', () => {
    const v = updateView(upd({ available: false, latest: '0.6.0' }));
    assert.equal(v.statusKey, 'update.status.upToDate');
    assert.equal(v.tone, 'ok');
    assert.equal(v.canInstall, false);
  });

  test('blocked: no Update now, and the reason is shown', () => {
    for (const reason of BLOCKED_REASONS) {
      const v = updateView(upd({ blocked: reason }));
      assert.equal(v.canInstall, false, reason);
      assert.equal(v.blockedKey, blockedKey(reason), reason);
    }
    assert.equal(updateView(upd({ mode: 'unsupported', available: false })).blockedKey, 'update.blocked.unsupported');
    assert.equal(updateView(upd({ available: false, blocked: 'set-playing' })).blockedKey, null, 'nothing to install: nothing to explain');
  });

  test('job states: progress, busy, error, done without the launcher', () => {
    const dl = updateView(upd({ job: { state: 'downloading', progress: 0.42, error: null } }));
    assert.equal(dl.busy, true);
    assert.equal(dl.canInstall, false);
    assert.equal(dl.canCheck, false);
    assert.equal(dl.progress, 0.42);
    assert.equal(dl.statusKey, 'update.status.downloadingPct');
    assert.deepEqual(dl.statusVars, { pct: 42 });
    assert.equal(updateView(upd({ job: { state: 'downloading', progress: null } })).statusKey, 'update.status.downloading');
    assert.equal(updateView(upd({ job: { state: 'downloading', progress: 7 } })).progress, 1, 'clamped');
    assert.equal(updateView(upd({ job: { state: 'installing', progress: 0.5 } })).progress, null, 'progress only while downloading');
    for (const s of ACTIVE_STATES) assert.equal(updateView(upd({ job: { state: s } })).busy, true, s);
    const err = updateView(upd({ job: { state: 'error', error: 'disk full' } }));
    assert.equal(err.statusKey, 'update.status.error');
    assert.deepEqual(err.statusVars, { error: 'disk full' });
    assert.equal(err.canInstall, true, 'a failed install can be tried again');
    const done = updateView(upd({ job: { state: 'done' }, blocked: 'no-launcher' }));
    assert.equal(done.statusKey, 'update.status.done');
    assert.equal(done.blockedKey, 'update.blocked.noLauncher');
    assert.equal(done.canInstall, false);
    assert.equal(updateView(upd({ job: { state: 'weird' } })).state, 'idle');
  });

  test('auto setting, unsafe links and action errors', () => {
    for (const a of AUTO_MODES) assert.equal(updateView(upd({ settings: { auto: a } })).auto, a);
    assert.equal(updateView(upd({ settings: { auto: 'sometimes' } })).auto, 'notify');
    assert.equal(updateView(upd({ url: 'javascript:alert(1)' })).url, null);
    assert.equal(updateView(upd(), { actionError: 'nope' }).errorText, 'nope');
    assert.equal(updateView(upd({ notes: 'a\r\nb  ' })).notes, 'a\nb');
  });
});

describe('createUpdateWatcher (polling)', () => {
  function setup({ answers = [upd()], health = async () => ({ version: '0.6.0' }) } = {}) {
    const timers = fakeTimers();
    const calls = [];
    let i = 0;
    let reloads = 0;
    const api = {
      async get(path) { calls.push(['GET', path]); return { update: answers[Math.min(i++, answers.length - 1)] }; },
      async post(path, body) { calls.push(['POST', path, body]); return { update: answers[Math.min(i++, answers.length - 1)] }; },
    };
    const w = createUpdateWatcher({ api, fetchHealth: health, timers, reload: () => { reloads += 1; } });
    return { w, timers, calls, reloads: () => reloads };
  }

  test('GET on start, then every 10 minutes', async () => {
    const { w, timers, calls } = setup();
    w.start();
    await tick();
    assert.deepEqual(calls, [['GET', '/api/update']]);
    assert.equal(timers.pending().length, 1);
    assert.equal(timers.pending()[0].ms, UPDATE_POLL_MS);
    await timers.fire();
    assert.equal(calls.length, 2);
    w.stop();
    assert.equal(timers.pending().length, 0);
  });

  test('every 2 s while a job runs', async () => {
    const { w, timers } = setup({ answers: [upd({ job: { state: 'downloading', progress: 0.1 } })] });
    w.start();
    await tick();
    assert.equal(timers.pending()[0].ms, JOB_POLL_MS);
  });

  test('restarting: polls /api/health and reloads once the version changed', async () => {
    let version = '0.6.0';
    let fail = false;
    const { w, timers, reloads, calls } = setup({
      answers: [upd(), upd({ job: { state: 'restarting' } })],
      health: async () => { if (fail) throw new Error('down'); return { version }; },
    });
    w.start();
    await tick();
    await w.install();
    assert.deepEqual(calls.at(-1), ['POST', '/api/update/install', {}]);
    assert.equal(timers.pending().length, 1);
    assert.equal(timers.pending()[0].ms, HEALTH_POLL_MS);
    await timers.fire(); // same version: keep waiting
    assert.equal(reloads(), 0);
    fail = true;
    await timers.fire(); // server down: keep waiting
    assert.equal(reloads(), 0);
    assert.equal(timers.pending()[0].ms, HEALTH_POLL_MS);
    fail = false;
    version = 'v0.7.0';
    await timers.fire();
    assert.equal(reloads(), 1);
    assert.equal(timers.pending().length, 0, 'no more polling once reloading');
  });

  test('a blocked install (409) shows the friendly reason and refreshes', async () => {
    setLanguage('en', { doc: null });
    const timers = fakeTimers();
    const api = {
      get: async () => ({ update: upd({ blocked: 'set-playing' }) }),
      post: async () => { const e = new Error('POST /api/update/install failed: HTTP 409 (set-playing)'); e.status = 409; throw e; },
    };
    const w = createUpdateWatcher({ api, fetchHealth: async () => ({}), timers, reload: () => {} });
    await w.install();
    const v = w.view();
    assert.equal(v.errorText, en['update.blocked.setPlaying']);
    assert.equal(v.blockedKey, 'update.blocked.setPlaying');
    assert.equal(v.canInstall, false);
  });

  test('check and settings post to their routes; an unknown auto value is ignored', async () => {
    const { w, calls } = setup();
    await w.check();
    await w.setAuto('install');
    await w.setAuto('sometimes');
    assert.deepEqual(calls, [['POST', '/api/update/check', {}], ['POST', '/api/update/settings', { auto: 'install' }]]);
  });

  test('a failed GET keeps polling and reports the server as unreachable', async () => {
    const timers = fakeTimers();
    const w = createUpdateWatcher({ api: { get: async () => { throw new Error('HTTP 500'); } }, fetchHealth: async () => ({}), timers, reload: () => {} });
    w.start();
    await tick();
    assert.equal(w.view().statusKey, 'update.status.unreachable');
    // First the public health check (the server may be restarting with a new version or token).
    assert.equal(timers.pending()[0].ms, HEALTH_POLL_MS);
  });
});

describe('Settings block and notice (fake DOM)', () => {
  let saved;
  beforeEach(() => {
    saved = { document: globalThis.document, Node: globalThis.Node };
    const doc = createFakeDocument();
    globalThis.document = doc;
    globalThis.Node = FakeElement;
    setLanguage('en', { doc: null });
  });
  afterEach(() => {
    setLanguage('en', { doc: null });
    globalThis.document = saved.document;
    globalThis.Node = saved.Node;
  });

  function staticWatcher(update, extra = {}) {
    const listeners = new Set();
    const calls = [];
    return {
      calls,
      view: () => updateView(update, extra),
      pending: () => false,
      onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      emit(u) { update = u; for (const fn of listeners) fn(u); },
      check: () => calls.push('check'),
      install: () => calls.push('install'),
      setAuto: (a) => calls.push(`auto:${a}`),
    };
  }

  const all = (el) => [el, ...(el.children || []).flatMap((c) => all(c))];
  const byClass = (el, c) => all(el).find((n) => n.classList?.contains(c));

  test('shows versions, plain-text notes and Update now; follows the language', () => {
    const w = staticWatcher(upd({ notes: '<b>bold</b> notes' }));
    const panel = createUpdatePanel(w);
    assert.match(byClass(panel.el, 'update-current').textContent, /This version: 0\.6\.0/);
    assert.match(byClass(panel.el, 'update-latest').textContent, /0\.7\.0/);
    assert.equal(byClass(panel.el, 'update-notes').textContent, '<b>bold</b> notes', 'notes stay text');
    const install = all(panel.el).find((n) => n.textContent === 'Update now' && n.localName === 'button');
    assert.ok(install && !install.hidden);
    install.dispatchEvent(new Event('click'));
    assert.deepEqual(w.calls, ['install']);
    const radios = all(panel.el).filter((n) => n.getAttribute?.('role') === 'radio');
    assert.equal(radios.length, 3);
    assert.equal(radios.find((r) => r.getAttribute('aria-checked') === 'true').dataset.auto, 'notify');
    radios[0].dispatchEvent(new Event('click'));
    assert.deepEqual(w.calls, ['install', 'auto:install']);
    setLanguage('hu', { doc: null });
    assert.match(byClass(panel.el, 'update-current').textContent, /Ez a verzió/);
  });

  test('blocked: Update now hidden, reason shown', () => {
    const panel = createUpdatePanel(staticWatcher(upd({ blocked: 'local-changes' })));
    const install = all(panel.el).find((n) => n.textContent === 'Update now' && n.localName === 'button');
    assert.equal(install.hidden, true);
    const blocked = byClass(panel.el, 'update-blocked');
    assert.equal(blocked.hidden, false);
    assert.equal(blocked.textContent, en['update.blocked.localChanges']);
  });

  test('the notice shows once per version and opens Settings at Updates', () => {
    const w = staticWatcher(null);
    const shown = [];
    let opened = 0;
    mountUpdateNotice(w, { onOpen: () => { opened += 1; }, notify: (msg, opts) => shown.push({ msg, opts }) });
    w.emit(upd());
    w.emit(upd());
    assert.equal(shown.length, 1);
    assert.match(shown[0].msg, /0\.7\.0/);
    shown[0].opts.action.onClick();
    assert.equal(opened, 1);
    w.emit(upd({ latest: '0.8.0' }));
    assert.equal(shown.length, 2);
    w.emit(upd({ latest: '0.9.0', settings: { auto: 'off' } }));
    assert.equal(shown.length, 2);
  });
});

describe('texts', () => {
  test('every update key the module uses exists in English and Hungarian', () => {
    const keys = new Set([...source.matchAll(/'(update\.[\w.]+)'/g)].map((m) => m[1]));
    for (const s of JOB_STATES) if (s !== 'idle') keys.add(`update.status.${s}`);
    for (const r of [...BLOCKED_REASONS, 'other-reason']) keys.add(blockedKey(r));
    for (const a of AUTO_MODES) { keys.add(`update.auto.${a}`); keys.add(`update.auto.${a}Hint`); }
    assert.ok(keys.size > 30);
    for (const k of keys) {
      assert.equal(typeof en[k], 'string', `en: ${k}`);
      assert.equal(typeof hu[k], 'string', `hu: ${k}`);
      assert.notEqual(hu[k], '', `hu: ${k}`);
    }
  });

  test('Settings has an Updates section built from the panel', () => {
    const settings = readFileSync(new URL('../web/ui/settingsPanel.js', import.meta.url), 'utf8');
    assert.match(settings, /section\('updates', L\('update\.title'\), L\('update\.hint'\), updateSection\)/);
    const app = readFileSync(new URL('../web/app.js', import.meta.url), 'utf8');
    assert.match(app, /updateSection: createUpdatePanel\(updates\)\.el/);
    assert.match(app, /settings\.openAt\('updates'\)/);
    assert.match(app, /checkLastVersion\(\{ fetchHealth, storage, bridge, reloadPage: \(\) => location\.reload\(\) \}\)/);
  });

  test('notes never go through innerHTML', () => {
    assert.doesNotMatch(source, /innerHTML/);
  });
});

describe('reload after an update', () => {
  test('a poll that sees a new version reloads the page even when the restart was missed', async () => {
    const timers = fakeTimers();
    let current = '0.6.0';
    let reloads = 0;
    const base = (v) => ({ update: { current: v, latest: '0.7.0', available: v === '0.6.0', settings: { auto: 'install' }, job: { state: 'idle', progress: null, error: null }, blocked: null, mode: 'git' } });
    const w = createUpdateWatcher({ api: { get: async () => base(current) }, fetchHealth: async () => ({ version: current }), timers, reload: () => { reloads++; } });
    w.start();
    await tick();
    assert.equal(reloads, 0);
    current = '0.7.0'; // automatic update + restart between two polls
    await timers.fire();
    assert.equal(reloads, 1);
  });

  test('a failed poll asks /api/health, which reloads on a new version', async () => {
    const timers = fakeTimers();
    let fail = false;
    let version = '0.6.0';
    let reloads = 0;
    const api = { get: async () => { if (fail) throw new Error('HTTP 401'); return { update: { current: '0.6.0', job: { state: 'installing' }, settings: { auto: 'install' } } }; } };
    const w = createUpdateWatcher({ api, fetchHealth: async () => ({ version }), timers, reload: () => { reloads++; } });
    w.start();
    await tick();
    fail = true;
    version = '0.7.0';
    await timers.fire(); // the poll fails
    await timers.fire(); // the health check sees 0.7.0
    assert.equal(reloads, 1);
  });

  test('after the extension reloaded, the page reloads once (version stored first)', async () => {
    const timers = fakeTimers();
    const store = new Map([[LAST_VERSION_KEY, '0.6.0']]);
    const storage = { get: (k) => store.get(k) ?? null, set: (k, v) => store.set(k, v) };
    let pageReloads = 0;
    const r = await checkLastVersion({
      fetchHealth: async () => ({ version: '0.7.0' }), storage, timers,
      bridge: { reloadExtension: async () => ({ ok: true }) }, reloadPage: () => { pageReloads++; },
    });
    assert.equal(r.reloaded, true);
    assert.equal(store.get(LAST_VERSION_KEY), '0.7.0');
    await timers.fire();
    assert.equal(pageReloads, 1);
    const again = await checkLastVersion({ fetchHealth: async () => ({ version: '0.7.0' }), storage, timers, bridge: { reloadExtension: async () => ({ ok: true }) }, reloadPage: () => { pageReloads++; } });
    assert.equal(again.reloaded, false);
  });
});
