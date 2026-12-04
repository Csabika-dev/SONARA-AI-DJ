// web/ui/onboarding.js while the server is still scanning the music folder (first run with a big library).

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { shouldShowWelcome, welcomeDecision, folderText, samePath, createOnboarding } from '../web/ui/onboarding.js';
import { memoryStorage } from './web-fakes.js';
import { createFakeDocument, FakeElement } from './ytm-helpers.js';

const flush = async (rounds = 30) => { for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r)); };

describe('onboarding scan: pure helpers', () => {
  test('a folder with 0 tracks that is still scanning: wait, do not open', () => {
    const health = { musicDir: '/m', tracks: 0, scanning: true };
    assert.equal(welcomeDecision({ dismissed: false, health }), 'wait');
    assert.equal(shouldShowWelcome({ dismissed: false, health }), false);
    assert.equal(welcomeDecision({ dismissed: false, health: { musicDir: '/m', tracks: 0, scanning: false } }), 'show');
    assert.equal(welcomeDecision({ dismissed: false, health: { musicDir: '/m', tracks: 5, scanning: true } }), 'hide');
    assert.equal(welcomeDecision({ dismissed: false, health: { musicDir: null, tracks: 0, scanning: true } }), 'show');
    assert.equal(welcomeDecision({ dismissed: true, health }), 'hide');
  });

  test('folderText says "scanning", not "no tracks", while a scan runs', () => {
    const t = folderText('/m', 0, true);
    assert.match(t, /Scanning it now/);
    assert.doesNotMatch(t, /no tracks|Choose another/);
    assert.match(folderText('/m', 0, false), /no tracks SONARA can play/);
    assert.match(folderText('/m', 0), /no tracks SONARA can play/);
    assert.equal(folderText('/m', 3, true), 'Found your music folder: /m (3 tracks).');
  });

  test('samePath ignores trailing separators and Windows case', () => {
    assert.equal(samePath('/home/me/Music/', '/home/me/Music'), true);
    assert.equal(samePath('/home/me/Music', '/home/me/music'), false);
    assert.equal(samePath('D:\\Music\\', 'd:\\music'), true);
    assert.equal(samePath('D:/Music', 'D:\\Music'), true);
    assert.equal(samePath('', ''), false);
  });
});

describe('onboarding scan: the dialog', () => {
  let doc;
  let saved;
  beforeEach(() => {
    saved = { document: globalThis.document, Node: globalThis.Node };
    doc = createFakeDocument();
    globalThis.document = doc;
    globalThis.Node = FakeElement;
    const toasts = doc.createElement('div');
    toasts.id = 'toasts';
    doc.body.append(toasts);
    FakeElement.prototype.showModal ??= function showModal() { this.open = true; };
    FakeElement.prototype.close ??= function close() { this.open = false; };
  });
  afterEach(() => {
    globalThis.document = saved.document;
    globalThis.Node = saved.Node;
  });

  /** health answers come from a queue; the last one repeats. sleep() resolves at once (no real timers). */
  function mount({ healths, over = {}, storage = memoryStorage(), maxWaitMs, sleep } = {}) {
    const calls = [];
    let source = 'youtube-capture';
    const queue = [...healths];
    const services = {
      health: async () => { calls.push(['health']); return { ...(queue.length > 1 ? queue.shift() : queue[0]) }; },
      hostInfo: async () => ({ pairingCode: '654321', lanUrls: [] }),
      setMusicDir: async (path) => { calls.push(['setMusicDir', path]); return { musicDir: path, tracks: 7 }; },
      reloadLibrary: async () => { calls.push(['reloadLibrary']); },
      libraryProgress: () => ({ total: 0, analysed: 0 }),
      getSource: () => source,
      setSource: async (s) => { calls.push(['setSource', s]); source = s; },
      ...over,
    };
    const sleeps = [];
    const w = createOnboarding({
      services, storage, pollMs: 1000, ...(maxWaitMs ? { maxWaitMs } : {}),
      sleep: async (ms) => { sleeps.push(ms); if (sleep) await sleep(ms); },
    });
    doc.body.append(w.el);
    return { w, calls, sleeps, storage };
  }

  const submit = (w) => w.el.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
  const text = (w, sel) => w.el.querySelector(sel).textContent;

  test('maybeShow waits for the first scan and stays closed when the folder turns out to have tracks', async () => {
    const { w, sleeps } = mount({ healths: [
      { musicDir: '/home/me/Music', tracks: 0, scanning: true },
      { musicDir: '/home/me/Music', tracks: 0, scanning: true },
      { musicDir: '/home/me/Music', tracks: 3200, scanning: false },
    ] });
    assert.equal(await w.maybeShow(), false);
    assert.equal(w.isOpen(), false);
    assert.equal(sleeps.length, 2);
  });

  test('maybeShow opens after the scan when the folder really is empty', async () => {
    const { w } = mount({ healths: [
      { musicDir: '/m', tracks: 0, scanning: true },
      { musicDir: '/m', tracks: 0, scanning: false },
    ] });
    assert.equal(await w.maybeShow(), true);
    await flush();
    assert.match(text(w, '.onb-detected'), /no tracks SONARA can play/);
  });

  test('maybeShow gives up quietly when the scan never ends', async () => {
    const { w, sleeps } = mount({ healths: [{ musicDir: '/m', tracks: 0, scanning: true }], maxWaitMs: 5000 });
    assert.equal(await w.maybeShow(), false);
    assert.equal(sleeps.length, 5);
  });

  test('opened during a scan: says "scanning" (not "no tracks") until the scan ends', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const w = createOnboarding({
      services: { health: async () => ({ musicDir: '/m', tracks: 0, scanning: true }) },
      storage: memoryStorage(), pollMs: 1000, sleep: () => gate,
    });
    doc.body.append(w.el);
    w.open();
    await flush();
    assert.match(text(w, '.onb-detected'), /Found your music folder: \/m\. Scanning it now/);
    assert.doesNotMatch(text(w, '.onb-detected'), /no tracks/);
    w.close();
    release();
  });

  test('opened during a scan: updates the line when the scan ends', async () => {
    const { w, calls } = mount({ healths: [
      { musicDir: '/m', tracks: 0, scanning: true },
      { musicDir: '/m', tracks: 0, scanning: true },
      { musicDir: '/m', tracks: 120, scanning: false },
    ] });
    w.open();
    await flush();
    assert.match(text(w, '.onb-detected'), /Found your music folder: \/m \(120 tracks\)/);
    assert.ok(calls.some((c) => c[0] === 'reloadLibrary'));
  });

  test('"Use this folder" on the detected folder while it scans: no second scan, waits, then switches to Your music', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const { w, calls } = mount({ healths: [
      { musicDir: '/home/me/Music', tracks: 0, scanning: true },
      { musicDir: '/home/me/Music', tracks: 0, scanning: true },
      { musicDir: '/home/me/Music', tracks: 0, scanning: true },
      { musicDir: '/home/me/Music', tracks: 2500, scanning: false },
    ], sleep: () => gate });
    w.open();
    await flush();
    assert.equal(w.el.querySelector('#onb-music-dir').value, '/home/me/Music');
    w.el.querySelector('#onb-music-dir').value = '/home/me/Music/';
    submit(w);
    await flush();
    assert.match(text(w, '.onb-scan'), /this can take a few minutes/);
    release();
    await flush();
    assert.equal(calls.some((c) => c[0] === 'setMusicDir'), false, 'no POST while the same folder is being scanned');
    assert.match(text(w, '.onb-scan'), /Scanned: 2,500 tracks in \/home\/me\/Music/);
    assert.match(text(w, '.onb-detected'), /\(2,500 tracks\)/);
    assert.deepEqual(calls.find((c) => c[0] === 'setSource'), ['setSource', 'local']);
  });

  test('a client timeout on the folder POST is followed via /api/health instead of shown as an error', async () => {
    const timeout = Object.assign(new Error('POST /api/library/path timed out after 20000 ms'), { code: 'TIMEOUT' });
    const { w, calls } = mount({
      healths: [
        { musicDir: null, tracks: 0, scanning: false },
        { musicDir: '/data/Music', tracks: 0, scanning: true },
        { musicDir: '/data/Music', tracks: 40, scanning: false },
      ],
      over: { setMusicDir: async (p) => { calls.push(['setMusicDir', p]); throw timeout; } },
    });
    w.open();
    await flush();
    w.el.querySelector('#onb-music-dir').value = '/data/Music';
    submit(w);
    await flush();
    assert.deepEqual(calls.find((c) => c[0] === 'setMusicDir'), ['setMusicDir', '/data/Music']);
    assert.doesNotMatch(text(w, '.onb-scan'), /Couldn.t use that folder/);
    assert.match(text(w, '.onb-scan'), /Scanned: 40 tracks in \/data\/Music/);
    assert.match(text(w, '.onb-detected'), /Found your music folder: \/data\/Music \(40 tracks\)/);
    assert.ok(calls.some((c) => c[0] === 'reloadLibrary'));
    assert.deepEqual(calls.find((c) => c[0] === 'setSource'), ['setSource', 'local']);
  });

  test('a timeout where the server ends up on another folder is reported, not claimed as done', async () => {
    const timeout = Object.assign(new Error('timed out'), { code: 'TIMEOUT' });
    const { w, calls } = mount({
      healths: [{ musicDir: '/old', tracks: 5, scanning: false }],
      over: { setMusicDir: async () => { throw timeout; } },
    });
    w.open();
    await flush();
    w.el.querySelector('#onb-music-dir').value = '/new';
    submit(w);
    await flush();
    assert.match(text(w, '.onb-scan'), /Couldn.t confirm that folder: the server still uses \/old/);
    assert.equal(calls.some((c) => c[0] === 'setSource'), false);
  });
});

describe('onboarding scan: app.js wiring', () => {
  test('the guide gets scanning state, a long folder timeout and a library reload', () => {
    const app = readFileSync(fileURLToPath(new URL('../web/app.js', import.meta.url)), 'utf8');
    const i = app.indexOf('const welcome = createOnboarding(');
    assert.ok(i > 0);
    const block = app.slice(i, app.indexOf('document.getElementById(\'overlays\').append(welcome.el)', i));
    assert.match(block, /api\.get\('\/api\/library'\)/);
    assert.match(block, /scanning/);
    assert.match(block, /postSlow\('\/api\/library\/path'/);
    assert.match(block, /reloadLibrary: \(\) => library\.reload\(\)/);
  });
});
