// GET /link (the page a scanned pairing QR opens) and the shared link helpers (docs/QR-LINKING.md).

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createServer } from '../server/index.js';
import { LINK_PAGE_HEADERS } from '../server/static.js';
import {
  APK_URL, androidIntentUrl, appDeepLink, hostOf, isPairHost, pairLinkUrl, parseLinkFragment,
} from '../web/ui/pairLink.js';
import { AUTO_KEY, linkModel, shouldAutoOpen } from '../web/link/link.js';

const quiet = () => {};

describe('GET /link', () => {
  let app;
  let dir;

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'sonara-link-'));
    app = await createServer({ port: 0, host: '127.0.0.1', dataDir: path.join(dir, 'data'), musicDir: path.join(dir, 'music'), log: quiet });
    await app.ready;
  });

  after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  test('serves the static page without a token, with strict headers', async () => {
    const res = await fetch(`${app.url}/link`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
    const csp = res.headers.get('content-security-policy');
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'self'(;|$)/);
    assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
    assert.match(csp, /frame-ancestors 'none'/);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    for (const [k, v] of Object.entries(LINK_PAGE_HEADERS)) assert.equal(res.headers.get(k), v, k);
    const html = await res.text();
    assert.match(html, /<script type="module" src="\/web\/link\/link\.js"><\/script>/);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline scripts');
    assert.doesNotMatch(html, /\sstyle=|<style/, 'no inline styles');
  });

  test('never contains the pairing code or a token', async () => {
    const html = await (await fetch(`${app.url}/link`)).text();
    assert.match(app.auth.pairingCode, /^\d{6}$/);
    assert.ok(app.auth.hostToken.length > 10);
    assert.ok(!html.includes(app.auth.pairingCode), 'pairing code leaked');
    assert.ok(!html.includes(app.auth.hostToken), 'host token leaked');
    // A query string (or anything else the client sends) changes nothing: the answer is the same file.
    const other = await (await fetch(`${app.url}/link?c=${app.auth.pairingCode}`)).text();
    assert.equal(other, html);
  });

  test('HEAD works, a trailing slash works, other methods and sub-paths are 404', async () => {
    const head = await fetch(`${app.url}/link`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), '');
    assert.equal((await fetch(`${app.url}/link/`)).status, 200);
    assert.equal((await fetch(`${app.url}/link`, { method: 'POST' })).status, 404);
    assert.equal((await fetch(`${app.url}/link/x`)).status, 404);
  });

  test('the page script, its helpers and stylesheet load (same origin, no token)', async () => {
    for (const [p, type] of [['/web/link/link.js', 'text/javascript'], ['/web/ui/pairLink.js', 'text/javascript'], ['/web/link/link.css', 'text/css']]) {
      const res = await fetch(`${app.url}${p}`);
      assert.equal(res.status, 200, p);
      assert.ok(res.headers.get('content-type').startsWith(type), p);
    }
  });
});

describe('pairing link helpers', () => {
  test('QR text: the LAN URL + /link + the code in the fragment', () => {
    assert.equal(pairLinkUrl('http://192.168.1.20:4870', '123456'), 'http://192.168.1.20:4870/link#c=123456');
    assert.equal(pairLinkUrl('http://192.168.1.20:4870/', 123456), 'http://192.168.1.20:4870/link#c=123456');
    assert.equal(pairLinkUrl('http://192.168.1.20:4870', '12345'), null);
    assert.equal(pairLinkUrl('http://192.168.1.20:4870', '12345a'), null);
    assert.equal(pairLinkUrl('ftp://192.168.1.20', '123456'), null);
    assert.equal(pairLinkUrl('not a url', '123456'), null);
    // A default port is written out: the app would otherwise assume 4870.
    assert.equal(pairLinkUrl('http://1.2.3.4:80', '123456'), 'http://1.2.3.4:80/link#c=123456');
    assert.equal(pairLinkUrl('http://1.2.3.4', '123456'), 'http://1.2.3.4:80/link#c=123456');
    assert.equal(pairLinkUrl('https://my-pc.local', '123456'), 'https://my-pc.local:443/link#c=123456');
  });

  test('fragment parsing accepts exactly six digits', () => {
    assert.equal(parseLinkFragment('#c=123456'), '123456');
    assert.equal(parseLinkFragment('c=000001'), '000001');
    assert.equal(parseLinkFragment('#x=1&c=654321'), '654321');
    for (const bad of ['', '#', '#c=', '#c=12345', '#c=1234567', '#c=12a456', '#code=123456', null]) assert.equal(parseLinkFragment(bad), null, String(bad));
  });

  test('deep link and Android intent follow the contract', () => {
    assert.equal(appDeepLink('192.168.1.20:4870', '123456'), 'sonara://pair?h=192.168.1.20:4870&c=123456');
    assert.equal(androidIntentUrl('192.168.1.20:4870', '123456'),
      'intent://pair?h=192.168.1.20:4870&c=123456#Intent;scheme=sonara;package=com.sonara.remote;'
      + 'S.browser_fallback_url=https%3A%2F%2Fgithub.com%2FCsabika-dev%2FSONARA-AI-DJ%2Freleases%2Flatest%2Fdownload%2Fsonara-remote.apk;end');
    assert.equal(APK_URL, 'https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest/download/sonara-remote.apk');
    assert.equal(appDeepLink('evil;end', '123456'), null);
    assert.equal(androidIntentUrl('a.b:1#Intent;scheme=x', '123456'), null);
    assert.equal(appDeepLink('192.168.1.20:4870', 'abc'), null);
  });

  test('host validation', () => {
    for (const ok of ['192.168.1.20:4870', 'my-pc.local:4870', 'localhost']) assert.ok(isPairHost(ok), ok);
    for (const bad of ['', 'a b', 'a/b', 'a?b', 'a&b', 'a#b', '-x', 'x:', 'x:123456', '[fe80::1]:4870', '[::1]']) assert.ok(!isPairHost(bad), bad);
    assert.equal(hostOf('http://10.0.0.2:4870'), '10.0.0.2:4870');
    assert.equal(hostOf('nope'), '');
  });
});

describe('/link page model', () => {
  const android = 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/140 Mobile Safari/537.36';
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)';

  test('Android: the intent button, tried once automatically', () => {
    const m = linkModel({ hash: '#c=123456', host: '192.168.1.20:4870', userAgent: android, nav: { languages: ['hu-HU'] } });
    assert.equal(m.lang, 'hu');
    assert.equal(m.code, '123456');
    assert.equal(m.openHref, androidIntentUrl('192.168.1.20:4870', '123456'));
    assert.equal(m.autoOpen, true);
    const store = new Map();
    const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
    assert.equal(shouldAutoOpen(m, storage), true);
    assert.equal(store.get(AUTO_KEY), '123456');
    assert.equal(shouldAutoOpen(m, storage), false, 'only once per code');
    const fresh = linkModel({ hash: '#c=654321', host: '192.168.1.20:4870', userAgent: android });
    assert.equal(shouldAutoOpen(fresh, storage), true, 'a new code tries again');
    assert.equal(shouldAutoOpen(m, { getItem() { throw new Error('blocked'); } }), true);
  });

  test('other phones get the sonara:// link and no automatic jump; English by default', () => {
    const m = linkModel({ hash: '#c=123456', host: '192.168.1.20:4870', userAgent: iphone, nav: { languages: ['de-DE'] } });
    assert.equal(m.lang, 'en');
    assert.equal(m.openHref, 'sonara://pair?h=192.168.1.20:4870&c=123456');
    assert.equal(m.autoOpen, false);
    assert.equal(shouldAutoOpen(m, null), false);
  });

  test('no code in the fragment: no open button, still the address and the APK link', () => {
    const m = linkModel({ hash: '', host: '192.168.1.20:4870', userAgent: android });
    assert.equal(m.code, null);
    assert.equal(m.openHref, null);
    assert.equal(m.autoOpen, false);
    assert.equal(m.host, '192.168.1.20:4870');
    assert.equal(m.apkUrl, APK_URL);
  });
});
