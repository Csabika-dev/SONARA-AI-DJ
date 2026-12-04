// Background (toolbar toggle, onboarding, permission check) and the shared env helpers, against the fake
// extension API in ytm-helpers.js, for both Chrome and Firefox flavours.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installBackground, isNoReceiverError, TOGGLE_MESSAGE, WELCOME_PAGE } from '../extension-ytm/src/background.js';
import {
  getExt,
  ext,
  browserName,
  isYtmUrl,
  hostPermissions,
  hasHostPermissions,
  focusOrOpenYtm,
  features,
  extUrl,
} from '../extension-ytm/src/shared/env.js';
import { createFakeExt, MANIFEST_HOSTS } from './ytm-helpers.js';

const YTM_TAB = { id: 7, url: 'https://music.youtube.com/watch?v=abc', active: true, windowId: 3 };
const names = (api) => api.calls.map((c) => c[0]);

for (const flavor of ['chrome', 'firefox']) {
  test(`${flavor}: listeners are registered synchronously at install`, () => {
    const api = createFakeExt({ flavor });
    installBackground(api);
    assert.equal(api.action.onClicked.listeners.length, 1);
    assert.equal(api.runtime.onInstalled.listeners.length, 1);
    assert.equal(api.runtime.onMessage.listeners.length, 1, 'local AI requests (sonara-llm) from the bridge');
  });

  test(`${flavor}: toolbar click on a YouTube Music tab toggles the panel`, async () => {
    const received = [];
    const api = createFakeExt({ flavor, tabs: [YTM_TAB], tabReceivers: { 7: (m) => received.push(m) } });
    const bg = installBackground(api);
    const r = await bg.onActionClicked(YTM_TAB);
    assert.deepEqual(r, { action: 'toggled', tabId: 7 });
    assert.deepEqual(received, [TOGGLE_MESSAGE]);
    assert.ok(!names(api).includes('tabs.reload'));
    assert.ok(!names(api).includes('tabs.create'));
  });

  test(`${flavor}: toolbar click on a YTM tab without the content scripts reloads it once`, async () => {
    const api = createFakeExt({ flavor, tabs: [YTM_TAB] }); // no receiver → "Receiving end does not exist"
    const bg = installBackground(api);
    const r = await bg.onActionClicked(YTM_TAB);
    assert.deepEqual(r, { action: 'reloaded', tabId: 7 });
    assert.deepEqual(api.calls.filter((c) => c[0] === 'tabs.reload'), [['tabs.reload', 7]]);
    // a second failure on the same tab never reloads it again (not even after the background restarts)
    const r2 = await bg.onActionClicked(YTM_TAB);
    assert.deepEqual(r2, { action: 'error', tabId: 7, error: 'no-bridge' });
    const restarted = installBackground(api);
    assert.equal((await restarted.onActionClicked(YTM_TAB)).error, 'no-bridge', 'remembered in storage.session');
    assert.equal(api.calls.filter((c) => c[0] === 'tabs.reload').length, 1);
  });

  test(`${flavor}: reload guard works without storage.session`, async () => {
    const api = createFakeExt({ flavor, tabs: [YTM_TAB] });
    delete api.storage.session;
    const bg = installBackground(api);
    assert.equal((await bg.onActionClicked(YTM_TAB)).action, 'reloaded');
    assert.equal((await bg.onActionClicked(YTM_TAB)).error, 'no-bridge');
  });

  test(`${flavor}: other sendMessage failures do not reload the user's tab`, async () => {
    const api = createFakeExt({ flavor, tabs: [YTM_TAB], tabReceivers: { 7: new Error('Extension context invalidated.') } });
    const logs = [];
    const bg = installBackground(api, { log: (...a) => logs.push(a) });
    const r = await bg.onActionClicked(YTM_TAB);
    assert.equal(r.action, 'error');
    assert.ok(!names(api).includes('tabs.reload'));
    assert.ok(logs.length > 0);
  });

  test(`${flavor}: toolbar click elsewhere focuses an existing YouTube Music tab`, async () => {
    const api = createFakeExt({ flavor, tabs: [{ id: 1, url: 'https://example.com/', active: true, windowId: 1 }, { ...YTM_TAB, active: false }] });
    const bg = installBackground(api);
    const r = await bg.onActionClicked({ id: 1, url: 'https://example.com/' });
    assert.deepEqual(r, { action: 'focused', tabId: 7 });
    assert.ok(api.calls.some((c) => c[0] === 'tabs.update' && c[1] === 7 && c[2].active === true));
    assert.ok(api.calls.some((c) => c[0] === 'windows.update' && c[1] === 3 && c[2].focused === true));
    assert.ok(!names(api).includes('tabs.create'));
  });

  test(`${flavor}: toolbar click elsewhere with no YouTube Music tab opens one`, async () => {
    const api = createFakeExt({ flavor, tabs: [{ id: 1, url: 'https://example.com/', active: true }] });
    const bg = installBackground(api);
    // tab.url is undefined for sites without host permission
    const r = await bg.onActionClicked({ id: 1 });
    assert.equal(r.action, 'opened');
    assert.deepEqual(api.calls.find((c) => c[0] === 'tabs.create'), ['tabs.create', { url: 'https://music.youtube.com/' }]);
  });

  test(`${flavor}: toolbar click with host permissions withheld opens the welcome page (reusing an open one)`, async () => {
    const api = createFakeExt({ flavor, granted: false, tabs: [YTM_TAB], tabReceivers: { 7: () => true } });
    const bg = installBackground(api);
    const r = await bg.onActionClicked(YTM_TAB);
    assert.equal(r.action, 'welcome');
    const created = api.calls.find((c) => c[0] === 'tabs.create');
    assert.equal(created[1].url, api.runtime.getURL(WELCOME_PAGE));
    assert.ok(!names(api).includes('tabs.sendMessage'), 'no toggle without permissions');
    // second click: the welcome tab is already open → focus it, no new tab
    const r2 = await bg.onActionClicked(YTM_TAB);
    assert.equal(r2.reused, true);
    assert.equal(api.calls.filter((c) => c[0] === 'tabs.create').length, 1);
  });

  test(`${flavor}: onInstalled opens the welcome page only when permissions are missing`, async () => {
    const ok = createFakeExt({ flavor });
    assert.deepEqual(await installBackground(ok).onInstalled({ reason: 'install' }), { action: 'none', reason: 'install' });
    assert.ok(!names(ok).includes('tabs.create'));

    const missing = createFakeExt({ flavor, granted: false });
    const r = await installBackground(missing).onInstalled({ reason: 'install' });
    assert.equal(r.action, 'welcome');
    assert.equal(r.reason, 'install');
    assert.ok(names(missing).includes('tabs.create'));
  });

  test(`${flavor}: the registered listeners drive the same handlers (event dispatch)`, async () => {
    const received = [];
    const api = createFakeExt({ flavor, tabs: [YTM_TAB], tabReceivers: { 7: (m) => received.push(m) } });
    installBackground(api);
    api.action.onClicked.dispatch(YTM_TAB);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(received, [TOGGLE_MESSAGE]);
  });
}

test('handler failures are caught and logged, never thrown into the event dispatcher', async () => {
  const api = createFakeExt();
  api.tabs.query = async () => {
    throw new Error('boom');
  };
  api.tabs.create = async () => {
    throw new Error('create failed');
  };
  const logs = [];
  const bg = installBackground(api, { log: (...a) => logs.push(a) });
  const r = await bg.onActionClicked({ id: 1, url: 'https://example.com/' });
  assert.equal(r.action, 'error');
  assert.match(r.error, /create failed/);
  assert.ok(logs.some((l) => /action click failed/.test(l[0])));
});

test('isNoReceiverError recognises the Chrome and Firefox wording only', () => {
  assert.ok(isNoReceiverError(new Error('Could not establish connection. Receiving end does not exist.')));
  assert.ok(isNoReceiverError('Error: Receiving end does not exist.'));
  assert.ok(!isNoReceiverError(new Error('Extension context invalidated.')));
  assert.ok(!isNoReceiverError(undefined));
});

// ---- env.js

test('env: getExt prefers browser, requires runtime.id, ignores the page-level chrome object', () => {
  const fx = createFakeExt({ flavor: 'firefox' });
  const cr = createFakeExt({ flavor: 'chrome' });
  assert.equal(getExt({ browser: fx, chrome: cr }), fx);
  assert.equal(getExt({ chrome: cr }), cr);
  assert.equal(getExt({ chrome: { loadTimes() {}, runtime: {} } }), null, 'page chrome object without runtime.id');
  assert.equal(getExt({ chrome: { app: {} } }), null);
  assert.equal(getExt({}), null);
  assert.equal(getExt(undefined), null);
  assert.equal(ext, null, 'no extension API in Node');
});

test('env: browserName from the extension base URL, then the user agent', () => {
  assert.equal(browserName(createFakeExt({ flavor: 'firefox' })), 'firefox');
  assert.equal(browserName(createFakeExt({ flavor: 'chrome' })), 'chrome');
  assert.equal(browserName(null, { navigator: { userAgent: 'Mozilla/5.0 (X11; rv:140.0) Gecko/20100101 Firefox/140.0' } }), 'firefox');
  assert.equal(browserName(null, { navigator: { userAgent: 'Mozilla/5.0 AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36' } }), 'chrome');
  assert.equal(browserName(null, {}), 'unknown');
  assert.equal(browserName({ runtime: { getURL() { throw new Error('x'); } } }, {}), 'unknown');
});

test('env: isYtmUrl accepts only the music.youtube.com origin', () => {
  assert.ok(isYtmUrl('https://music.youtube.com/'));
  assert.ok(isYtmUrl('https://music.youtube.com/playlist?list=PL1'));
  assert.ok(!isYtmUrl('https://www.youtube.com/watch?v=x'));
  assert.ok(!isYtmUrl('http://music.youtube.com/'));
  assert.ok(!isYtmUrl('https://music.youtube.com.evil.example/'));
  assert.ok(!isYtmUrl('not a url'));
  assert.ok(!isYtmUrl(undefined));
});

test('env: hostPermissions / hasHostPermissions / extUrl', async () => {
  const granted = createFakeExt();
  assert.deepEqual(hostPermissions(granted), MANIFEST_HOSTS);
  assert.equal(await hasHostPermissions(granted), true);
  assert.equal(await hasHostPermissions(createFakeExt({ granted: false })), false);
  const broken = createFakeExt();
  broken.permissions.contains = async () => {
    throw new Error('nope');
  };
  assert.equal(await hasHostPermissions(broken), false, 'errors count as missing');
  assert.equal(await hasHostPermissions(createFakeExt({ manifest: { host_permissions: [] } })), true);
  assert.deepEqual(hostPermissions(null), []);
  assert.equal(extUrl('pages/welcome.html', createFakeExt({ flavor: 'firefox', id: 'x' })), 'moz-extension://x/pages/welcome.html');
});

test('env: focusOrOpenYtm prefers the active YouTube Music tab', async () => {
  const api = createFakeExt({
    tabs: [
      { id: 1, url: 'https://music.youtube.com/', active: false, windowId: 1 },
      { id: 2, url: 'https://music.youtube.com/explore', active: true, windowId: 2 },
    ],
  });
  assert.deepEqual(await focusOrOpenYtm(api), { action: 'focused', tabId: 2 });
});

test('env: features() reports the web platform pieces present in a realm', () => {
  class AC {}
  AC.prototype.getOutputTimestamp = () => {};
  AC.prototype.createScriptProcessor = () => {};
  AC.prototype.createMediaElementSource = () => {};
  class Media {}
  Media.prototype.preservesPitch = true;
  const full = features({
    AudioContext: AC,
    HTMLMediaElement: Media,
    Worker: function Worker() {},
    trustedTypes: { createPolicy() {} },
    crypto: { subtle: { digest() {} } },
  });
  assert.deepEqual(full, {
    webAudio: true,
    outputTimestamp: true,
    scriptProcessor: true,
    mediaElementSource: true,
    preservesPitch: true,
    worker: true,
    trustedTypes: true,
    subtleCrypto: true,
  });
  const none = features({});
  assert.ok(Object.values(none).every((v) => v === false));
  class OldMedia {}
  OldMedia.prototype.mozPreservesPitch = true;
  assert.equal(features({ HTMLMediaElement: OldMedia }).preservesPitch, true);
});
