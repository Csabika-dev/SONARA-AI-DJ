// web/ui/onboarding.js: the first-run welcome guide (pure helpers + the dialog on a fake DOM).

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  WELCOME_KEY, LINKS, STEPS, isDismissed, markDismissed, shouldShowWelcome, trackCountText, folderText,
  formatPairCode, lanAddressText, focusTrapTarget, focusableIn, createOnboarding, mountWelcomeButton,
} from '../web/ui/onboarding.js';
import { memoryStorage } from './web-fakes.js';
import { createFakeDocument, FakeElement } from './ytm-helpers.js';

const flush = async (rounds = 20) => { for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r)); };

describe('onboarding: pure helpers', () => {
  test('dismissed flag round-trips through storage', () => {
    const storage = memoryStorage();
    assert.equal(isDismissed(storage), false);
    markDismissed(storage, 123);
    assert.deepEqual(storage.get(WELCOME_KEY), { dismissed: true, at: 123 });
    assert.equal(isDismissed(storage), true);
    assert.equal(isDismissed(memoryStorage({ [WELCOME_KEY]: true })), true);
    assert.equal(isDismissed(null), false);
    assert.equal(isDismissed({ get() { throw new Error('disabled'); } }), false);
  });

  test('shouldShowWelcome: no folder or an empty folder, unless dismissed or the server is unreachable', () => {
    assert.equal(shouldShowWelcome({ dismissed: false, health: { musicDir: null, tracks: 0 } }), true);
    assert.equal(shouldShowWelcome({ dismissed: false, health: { tracks: 0 } }), true);
    assert.equal(shouldShowWelcome({ dismissed: false, health: { musicDir: '/m', tracks: 0 } }), true);
    assert.equal(shouldShowWelcome({ dismissed: false, health: { musicDir: '/m', tracks: 12 } }), false);
    assert.equal(shouldShowWelcome({ dismissed: true, health: { musicDir: null, tracks: 0 } }), false);
    assert.equal(shouldShowWelcome({ dismissed: false, health: null }), false);
  });

  test('text helpers', () => {
    assert.equal(trackCountText(0), 'no tracks yet');
    assert.equal(trackCountText(1), '1 track');
    assert.equal(trackCountText(1234), '1,234 tracks');
    assert.equal(trackCountText('x'), 'no tracks yet');
    assert.match(folderText(null), /No music folder found/);
    assert.equal(folderText('/m', 3), 'Found your music folder: /m (3 tracks).');
    assert.match(folderText('/m', 0), /no tracks SONARA can play/);
    assert.equal(formatPairCode('123456'), '123 456');
    assert.equal(formatPairCode(null), '······');
    assert.equal(lanAddressText(['http://192.168.1.5:4870', 'http://10.0.0.2:4870']), 'Address: http://192.168.1.5:4870  or  http://10.0.0.2:4870');
    assert.match(lanAddressText([], '5000'), /printed in the terminal.*:5000/);
  });

  test('links point at the public site, the Claude app docs and the latest APK release', () => {
    assert.equal(LINKS.docs, 'https://csabika-dev.github.io/SONARA-AI-DJ/docs/');
    assert.ok(LINKS.youtube.startsWith(LINKS.docs));
    assert.ok(LINKS.claudeApp.startsWith(LINKS.docs));
    assert.equal(LINKS.apk, 'https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest');
    assert.equal(STEPS.length, 3);
  });

  test('the doc anchors the links use exist on the site', () => {
    const html = readFileSync(fileURLToPath(new URL('../site/docs/index.html', import.meta.url)), 'utf8');
    for (const url of [LINKS.youtube, LINKS.localAi, LINKS.claudeApp, LINKS.phone]) {
      const anchor = url.split('#')[1];
      assert.ok(html.includes(`id="${anchor}"`), `missing #${anchor}`);
    }
  });

  test('focusTrapTarget wraps at both ends and pulls focus back in', () => {
    const [a, b, c] = ['a', 'b', 'c'];
    const list = [a, b, c];
    assert.equal(focusTrapTarget(list, c, false), a);
    assert.equal(focusTrapTarget(list, a, true), c);
    assert.equal(focusTrapTarget(list, b, false), null);
    assert.equal(focusTrapTarget(list, b, true), null);
    assert.equal(focusTrapTarget(list, 'outside', false), a);
    assert.equal(focusTrapTarget(list, 'outside', true), c);
    assert.equal(focusTrapTarget(list, 'heading', false, true), null, 'inside but not tabbable: the browser moves on');
    assert.equal(focusTrapTarget([], a, false), null);
  });
});

describe('onboarding: the dialog', () => {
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

  function makeServices(over = {}) {
    const calls = [];
    let source = 'local';
    const services = {
      calls,
      health: async () => { calls.push(['health']); return { musicDir: null, tracks: 0 }; },
      hostInfo: async () => { calls.push(['hostInfo']); return { pairingCode: '654321', lanUrls: ['http://192.168.1.20:4870'] }; },
      setMusicDir: async (path) => { calls.push(['setMusicDir', path]); return { musicDir: path, tracks: 42 }; },
      libraryProgress: () => ({ total: 42, analysed: 0 }),
      getSource: () => source,
      setSource: async (s) => { calls.push(['setSource', s]); source = s; },
      openSettings: (id) => calls.push(['openSettings', id]),
      ...over,
    };
    return services;
  }

  function mount(over = {}, storage = memoryStorage()) {
    const services = makeServices(over);
    const w = createOnboarding({ services, storage });
    doc.body.append(w.el);
    return { w, services, storage };
  }

  const keydown = (target, key, shiftKey = false) => {
    const e = new Event('keydown', { cancelable: true });
    Object.assign(e, { key, shiftKey });
    target.dispatchEvent(e);
    return e;
  };
  const visibleStep = (w) => w.el.querySelectorAll('section.onb-step').findIndex((s) => s.hidden !== true);
  const button = (w, text) => w.el.querySelectorAll('button').find((b) => b.textContent.trim() === text);

  test('maybeShow opens on first run with no folder, shows the detected state, and Skip remembers it', async () => {
    const { w, storage } = mount();
    assert.equal(await w.maybeShow(), true);
    assert.equal(w.isOpen(), true);
    await flush();
    assert.equal(visibleStep(w), 0);
    assert.match(w.el.textContent, /Step 1 of 3/);
    assert.match(w.el.querySelector('.onb-detected').textContent, /No music folder found/);
    assert.equal(w.el.querySelector('.onb-back').hidden, true, 'no Back on the first step');

    button(w, 'Skip').click();
    assert.equal(w.isOpen(), false);
    assert.equal(isDismissed(storage), true);

    // Next start: stays closed.
    const again = mount({}, storage);
    assert.equal(await again.w.maybeShow(), false);
    assert.equal(again.w.isOpen(), false);
  });

  test('maybeShow stays closed when the library has tracks or the server is unreachable', async () => {
    const full = mount({ health: async () => ({ musicDir: '/music', tracks: 9 }) });
    assert.equal(await full.w.maybeShow(), false);
    const down = mount({ health: async () => { throw new Error('offline'); } });
    assert.equal(await down.w.maybeShow(), false);
    assert.equal(down.w.isOpen(), false);
  });

  test('the detected default folder is prefilled; setting it scans and shows the track count', async () => {
    const { w, services } = mount({ health: async () => ({ musicDir: '/home/me/Music', tracks: 0 }), getSource: () => 'youtube-capture' });
    w.open();
    await flush();
    const input = w.el.querySelector('#onb-music-dir');
    // getSource says YouTube: the YouTube panel shows first. Switch to Your music.
    assert.equal(button(w, 'Use YouTube Music (full mixing)').parentNode.parentNode.hidden, false);
    w.el.querySelectorAll('button.onb-choice')[0].click();
    assert.equal(w.el.querySelectorAll('button.onb-choice')[0].getAttribute('aria-pressed'), 'true');
    assert.equal(input.value, '/home/me/Music');
    assert.match(w.el.querySelector('.onb-detected').textContent, /no tracks SONARA can play/);

    input.value = '  /data/Music  ';
    w.el.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    assert.deepEqual(services.calls.find((c) => c[0] === 'setMusicDir'), ['setMusicDir', '/data/Music']);
    assert.match(w.el.querySelector('.onb-scan').textContent, /Scanned: 42 tracks in \/data\/Music/);
    assert.match(w.el.querySelector('.onb-detected').textContent, /Found your music folder: \/data\/Music \(42 tracks\)/);
    assert.deepEqual(services.calls.find((c) => c[0] === 'setSource'), ['setSource', 'local']);
  });

  test('a folder error is shown, and an empty path asks for one', async () => {
    const { w } = mount({ setMusicDir: async () => { throw new Error('Folder not found or not readable'); } });
    w.open();
    await flush();
    w.el.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    assert.match(w.el.querySelector('.onb-scan').textContent, /Enter a folder path/);
    w.el.querySelector('#onb-music-dir').value = '/nope';
    w.el.querySelector('form').dispatchEvent(new Event('submit', { cancelable: true }));
    await flush();
    assert.match(w.el.querySelector('.onb-scan').textContent, /Couldn.t use that folder: Folder not found/);
  });

  test('YouTube Music: explains the extension, links the guide and switches the source', async () => {
    const { w, services } = mount();
    w.open();
    await flush();
    w.el.querySelectorAll('button.onb-choice')[1].click();
    const link = w.el.querySelectorAll('a').find((a) => a.textContent === 'Open the setup guide');
    assert.equal(link.getAttribute('href'), LINKS.youtube);
    assert.equal(link.getAttribute('target'), '_blank');
    assert.match(link.getAttribute('rel'), /noopener/);
    assert.match(w.el.textContent, /SONARA Capture/);
    button(w, 'Use YouTube Music (full mixing)').click();
    await flush();
    assert.deepEqual(services.calls.find((c) => c[0] === 'setSource'), ['setSource', 'youtube-capture']);
  });

  test('steps: Next/Back, AI settings link, then pairing code + address + APK link, and Start mixing finishes', async () => {
    const { w, services, storage } = mount();
    w.open();
    await flush();
    button(w, 'Next').click();
    assert.equal(visibleStep(w), 1);
    assert.equal(doc.activeElement, w.el.querySelector('#onb-title-1'), 'focus moves to the step heading');
    assert.match(w.el.textContent, /Built-in/);
    assert.match(w.el.textContent, /Free local AI/);
    assert.equal(w.el.querySelectorAll('a').find((a) => a.textContent === 'Connect the Claude app').getAttribute('href'), LINKS.claudeApp);
    button(w, 'Open AI settings').click();
    assert.deepEqual(services.calls.find((c) => c[0] === 'openSettings'), ['openSettings', 'ai-provider']);
    assert.equal(w.isOpen(), true, 'Settings opens on top; the guide stays');

    button(w, 'Back').click();
    assert.equal(visibleStep(w), 0);
    button(w, 'Next').click();
    button(w, 'Next').click();
    assert.equal(visibleStep(w), 2);
    await flush();
    assert.equal(w.el.querySelector('.onb-code').textContent, '654 321');
    assert.match(w.el.querySelector('.onb-lan').textContent, /http:\/\/192\.168\.1\.20:4870/);
    assert.equal(w.el.querySelectorAll('a').find((a) => a.textContent === 'download the APK').getAttribute('href'), LINKS.apk);
    w.setPairingCode('111222');
    assert.equal(w.el.querySelector('.onb-code').textContent, '111 222');

    assert.equal(button(w, 'Next'), undefined);
    button(w, 'Start mixing').click();
    assert.equal(w.isOpen(), false);
    assert.equal(isDismissed(storage), true);
  });

  test('Escape (cancel) and the close button skip the guide', async () => {
    const a = mount();
    a.w.open();
    const cancel = new Event('cancel', { cancelable: true });
    a.w.el.dispatchEvent(cancel);
    assert.equal(cancel.defaultPrevented, true);
    assert.equal(a.w.isOpen(), false);
    assert.equal(isDismissed(a.storage), true);

    const b = mount();
    b.w.open();
    b.w.el.querySelector('button[aria-label="Close the welcome guide"]').click();
    assert.equal(b.w.isOpen(), false);
    assert.equal(isDismissed(b.storage), true);
  });

  test('Tab is trapped inside the dialog and skips hidden panels', async () => {
    const { w } = mount();
    w.open();
    await flush();
    const list = focusableIn(w.el);
    assert.ok(list.length >= 5);
    assert.ok(!list.includes(button(w, 'Back')), 'hidden Back is not tabbable');
    assert.ok(!list.includes(button(w, 'Use YouTube Music (full mixing)')), 'hidden YouTube panel is not tabbable');
    const first = list[0];
    const last = list.at(-1);
    assert.equal(last, button(w, 'Next'));

    last.focus();
    const e1 = keydown(w.el, 'Tab');
    assert.equal(e1.defaultPrevented, true);
    assert.equal(doc.activeElement, first);

    const e2 = keydown(w.el, 'Tab', true);
    assert.equal(e2.defaultPrevented, true);
    assert.equal(doc.activeElement, last);

    list[1].focus();
    const e3 = keydown(w.el, 'Tab');
    assert.equal(e3.defaultPrevented, false, 'in the middle the browser moves focus');
    assert.equal(keydown(w.el, 'Enter').defaultPrevented, false);
  });

  test('Settings gets one "Show welcome guide" button that reopens the guide', async () => {
    const settingsEl = doc.createElement('dialog');
    const body = doc.createElement('div');
    body.className = 'settings-body';
    settingsEl.append(body);
    let opened = 0;
    const btn = mountWelcomeButton(settingsEl, () => { opened++; });
    assert.equal(mountWelcomeButton(settingsEl, () => {}), btn, 'idempotent');
    assert.equal(body.querySelectorAll('.onb-reopen').length, 1);
    assert.equal(btn.textContent, 'Show welcome guide');
    btn.click();
    assert.equal(opened, 1);

    // Reopening works after dismissal.
    const { w, storage } = mount();
    markDismissed(storage);
    assert.equal(await w.maybeShow(), false);
    w.open();
    assert.equal(w.isOpen(), true);
    assert.equal(visibleStep(w), 0);
  });
});

describe('onboarding: wiring and styles', () => {
  const root = new URL('..', import.meta.url);
  const read = (p) => readFileSync(fileURLToPath(new URL(p, root)), 'utf8');

  test('app.js hooks are marked and the guide is created, mounted and offered at boot', () => {
    const app = read('web/app.js');
    assert.match(app, /import \{ createOnboarding, mountWelcomeButton \} from '\.\/ui\/onboarding\.js'; \/\/ onboarding hook/);
    assert.match(app, /onboarding hook: first-run welcome guide/);
    assert.match(app, /welcome\.maybeShow\(\)/);
    assert.match(app, /mountWelcomeButton\(settings\.el/);
  });

  test('styles: web/styles/onboarding.css has the /* onboarding */ block, purple accents and no pink', () => {
    const css = read('web/styles/onboarding.css');
    const i = css.indexOf('/* onboarding');
    assert.ok(i > 0, 'onboarding block present');
    const block = css.slice(i);
    assert.match(block, /\.onboarding\b/);
    assert.match(block, /prefers-reduced-motion/);
    assert.doesNotMatch(block, /pink|#ec4899|#f472b6|#db2777|#ff69b4|magenta|fuchsia/i);
  });

  test('no personal paths in the new files', () => {
    for (const p of ['web/ui/onboarding.js', 'test/web-onboarding.test.js']) {
      assert.doesNotMatch(read(p), /[A-Z]:\\\\Users\\\\(?!you\\\\)\w+/);
    }
  });
});
