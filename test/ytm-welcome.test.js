// Welcome page (extension-ytm/src/pages/welcome.{html,js}): permission status, "Grant access" inside the click,
// "Open YouTube Music", per-browser tip; the HTML has no inline script and the ids the script needs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { initWelcome, viewFor, browserTip, STATUS_TEXT } from '../extension-ytm/src/pages/welcome.js';
import { createFakeExt, createFakeDocument, YTM_SRC_DIR, MANIFEST_HOSTS, flush } from './ytm-helpers.js';

function page() {
  const doc = createFakeDocument();
  for (const [tag, id] of [['button', 'grant'], ['span', 'access-status'], ['button', 'open-ytm'], ['p', 'browser-tip']]) {
    const el = doc.createElement(tag);
    el.id = id;
    doc.body.appendChild(el);
  }
  return doc;
}

test('welcome.html: no inline script, loads welcome.js, has every id the script uses, SONARA web tokens', () => {
  const html = readFileSync(join(YTM_SRC_DIR, 'pages', 'welcome.html'), 'utf8');
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  assert.match(scripts[0][1], /src="welcome\.js"/);
  assert.equal(scripts[0][2].trim(), '', 'extension CSP forbids inline scripts');
  assert.doesNotMatch(html, /\son[a-z]+=/i, 'no inline event handlers');
  for (const id of ['grant', 'access-status', 'open-ytm', 'browser-tip']) assert.match(html, new RegExp(`id="${id}"`));
  for (const token of ['--bg-0: #08080b', '--text-1: #f4f2fb', '--violet-500: #8b5cf6', '--violet-600: #7c3aed', '--violet-700: #6d28d9']) assert.ok(html.includes(token), token);
  assert.doesNotMatch(html, /#ec4899|#db2777|#f472b6|magenta|pink|fuchsia/i, 'no pink or magenta');
  assert.doesNotMatch(html, /backdrop-filter|fonts\.googleapis|@import/i, 'no glass, no external fonts');
  assert.match(html, /role="status"/);
});

test('viewFor maps every state to text, data-state and button state', () => {
  assert.deepEqual(viewFor('granted'), { state: 'granted', text: STATUS_TEXT.granted, grantDisabled: true, grantLabel: 'Access granted' });
  assert.equal(viewFor('missing').grantDisabled, false);
  assert.equal(viewFor('denied').state, 'missing');
  assert.equal(viewFor('error').state, 'missing');
  assert.equal(viewFor('checking').grantDisabled, true);
  assert.equal(viewFor('weird').state, 'missing');
});

test('browserTip differs per browser', () => {
  assert.match(browserTip('firefox'), /Pin to Toolbar/);
  assert.match(browserTip('chrome'), /puzzle-piece/);
});

test('granted at load: status shows granted and Grant access is disabled', async () => {
  const doc = page();
  const w = initWelcome({ doc, api: createFakeExt() });
  assert.equal(doc.getElementById('access-status').textContent, STATUS_TEXT.checking);
  await w.ready;
  assert.equal(w.state(), 'granted');
  assert.equal(doc.getElementById('access-status').getAttribute('data-state'), 'granted');
  assert.equal(doc.getElementById('grant').disabled, true);
});

test('missing → click Grant access requests every host permission synchronously in the click', async () => {
  const doc = page();
  const api = createFakeExt({ flavor: 'firefox', granted: false });
  const w = initWelcome({ doc, api });
  await w.ready;
  assert.equal(w.state(), 'missing');
  assert.equal(doc.getElementById('grant').disabled, false);
  doc.getElementById('grant').click();
  // the request happened before any await in the handler (user-gesture requirement)
  const req = api.calls.find((c) => c[0] === 'permissions.request');
  assert.ok(req, 'requested synchronously');
  assert.deepEqual(req[1], MANIFEST_HOSTS);
  await flush();
  assert.equal(w.state(), 'granted');
  assert.equal(doc.getElementById('grant').textContent, 'Access granted');
  assert.match(doc.getElementById('browser-tip').textContent, /Pin to Toolbar/);
});

test('user declines → status explains; a rejected request shows the settings hint', async () => {
  const doc = page();
  const declined = initWelcome({ doc, api: createFakeExt({ granted: false, grantOnRequest: false }) });
  await declined.ready;
  assert.equal(await declined.grant(), 'denied');
  assert.equal(doc.getElementById('access-status').textContent, STATUS_TEXT.denied);

  const doc2 = page();
  const broken = initWelcome({ doc: doc2, api: createFakeExt({ granted: false, grantOnRequest: new Error('not in a user gesture') }) });
  await broken.ready;
  assert.equal(await broken.grant(), 'error');
  assert.equal(doc2.getElementById('access-status').textContent, STATUS_TEXT.error);
});

test('permission changes made elsewhere (add-on settings) refresh the status', async () => {
  const doc = page();
  const api = createFakeExt({ granted: true });
  const w = initWelcome({ doc, api });
  await w.ready;
  await api.permissions.remove({ origins: MANIFEST_HOSTS });
  await flush();
  assert.equal(w.state(), 'missing');
});

test('Open YouTube Music focuses or opens the tab', async () => {
  const doc = page();
  const api = createFakeExt();
  const w = initWelcome({ doc, api });
  await w.ready;
  assert.deepEqual((await w.open()).action, 'opened');
  assert.deepEqual(api.calls.find((c) => c[0] === 'tabs.create')[1], { url: 'https://music.youtube.com/' });
  assert.equal((await w.open()).action, 'focused');
});
