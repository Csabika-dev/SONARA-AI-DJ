import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readConfig, parseCookies, sapisidHeader, buildHeaders, createInnertube, subtleSha1 } from '../extension-ytm/src/ytm/innertube.js';

const sha1hex = (s) => createHash('sha1').update(s).digest('hex');
const sha1 = async (s) => sha1hex(s);
const ORIGIN = 'https://music.youtube.com';

function fakeWin({ data = {}, cookie = '', viaGet = true } = {}) {
  return {
    location: { origin: ORIGIN },
    navigator: { language: 'en-GB' },
    document: { cookie },
    ytcfg: viaGet ? { get: (k) => data[k], data_: {} } : { data_: data },
  };
}

test('subtleSha1 matches node crypto', async () => {
  assert.equal(await subtleSha1('hello world'), sha1hex('hello world'));
});

test('parseCookies splits a document.cookie string', () => {
  assert.deepEqual(parseCookies('a=1; SAPISID=xy/z=; __Secure-3PAPISID=q'), { a: '1', SAPISID: 'xy/z=', '__Secure-3PAPISID': 'q' });
  assert.deepEqual(parseCookies(''), {});
});

test('sapisidHeader: signed out → null', async () => {
  assert.equal(await sapisidHeader({ cookies: 'PREF=f6=1', nowSec: 1000, sha1 }), null);
});

test('sapisidHeader: three schemes, yt-dlp hash input, no user session', async () => {
  const cookies = 'SAPISID=AAA; __Secure-1PAPISID=BBB; __Secure-3PAPISID=CCC';
  const h = await sapisidHeader({ cookies, origin: ORIGIN, nowSec: 1700000000, sha1 });
  assert.equal(
    h,
    [
      `SAPISIDHASH 1700000000_${sha1hex(`1700000000 AAA ${ORIGIN}`)}`,
      `SAPISID1PHASH 1700000000_${sha1hex(`1700000000 BBB ${ORIGIN}`)}`,
      `SAPISID3PHASH 1700000000_${sha1hex(`1700000000 CCC ${ORIGIN}`)}`,
    ].join(' '),
  );
});

test('sapisidHeader: user session id prefixes the hash input and adds the _u suffix', async () => {
  const h = await sapisidHeader({ cookies: 'SAPISID=AAA', origin: ORIGIN, userSessionId: '1234', nowSec: 42, sha1 });
  assert.equal(h, `SAPISIDHASH 42_${sha1hex(`1234 42 AAA ${ORIGIN}`)}_u`);
});

test('sapisidHeader: SAPISIDHASH falls back to __Secure-3PAPISID', async () => {
  const h = await sapisidHeader({ cookies: '__Secure-3PAPISID=CCC', origin: ORIGIN, nowSec: 7, sha1 });
  const parts = h.split(' ');
  assert.equal(parts[0], 'SAPISIDHASH');
  assert.equal(parts[1], `7_${sha1hex(`7 CCC ${ORIGIN}`)}`);
  assert.equal(parts[2], 'SAPISID3PHASH');
});

test('readConfig reads ytcfg.get and ytcfg.data_, splits DATASYNC_ID', () => {
  const data = {
    INNERTUBE_CONTEXT: { client: { clientName: 'WEB_REMIX', clientVersion: '1.2', hl: 'de' } },
    INNERTUBE_CLIENT_VERSION: '1.2',
    INNERTUBE_CONTEXT_CLIENT_NAME: 67,
    VISITOR_DATA: 'VD',
    LOGGED_IN: true,
    SESSION_INDEX: 0,
    DATASYNC_ID: 'DELEG||USER',
  };
  for (const viaGet of [true, false]) {
    const cfg = readConfig(fakeWin({ data, viaGet }));
    assert.equal(cfg.clientName, '67');
    assert.equal(cfg.clientVersion, '1.2');
    assert.equal(cfg.visitorData, 'VD');
    assert.equal(cfg.loggedIn, true);
    assert.equal(cfg.sessionIndex, '0');
    assert.equal(cfg.userSessionId, 'USER');
    assert.equal(cfg.delegatedSessionId, 'DELEG');
    assert.equal(cfg.context.client.hl, 'de');
    assert.equal(cfg.context.client.visitorData, 'VD');
  }
  // A copy, not the page's object.
  const cfg = readConfig(fakeWin({ data }));
  cfg.context.client.hl = 'xx';
  assert.equal(data.INNERTUBE_CONTEXT.client.hl, 'de');
  const plain = readConfig(fakeWin({ data: { DATASYNC_ID: 'ONLYUSER||' } }));
  assert.equal(plain.userSessionId, 'ONLYUSER');
  assert.equal(plain.delegatedSessionId, null);
  assert.equal(plain.loggedIn, false);
  assert.equal(plain.context.client.clientName, 'WEB_REMIX');
  assert.equal(readConfig({}).clientName, '67');
});

test('buildHeaders: signed out has no auth headers; signed in has all of them', async () => {
  const out = await buildHeaders({ clientName: '67', clientVersion: '1.2', visitorData: 'VD' }, { cookies: '', sha1 });
  assert.deepEqual(out, { 'Content-Type': 'application/json', 'X-Youtube-Client-Name': '67', 'X-Youtube-Client-Version': '1.2', 'X-Goog-Visitor-Id': 'VD' });
  const signed = await buildHeaders(
    { clientName: '67', clientVersion: '1.2', loggedIn: true, sessionIndex: '1', userSessionId: 'U', delegatedSessionId: 'D' },
    { cookies: 'SAPISID=AAA', sha1, nowSec: 5 },
  );
  assert.equal(signed.Authorization, `SAPISIDHASH 5_${sha1hex(`U 5 AAA ${ORIGIN}`)}_u`);
  assert.equal(signed['X-Origin'], ORIGIN);
  assert.equal(signed['X-Goog-AuthUser'], '1');
  assert.equal(signed['X-Goog-PageId'], 'D');
  assert.equal(signed['X-Youtube-Bootstrap-Logged-In'], 'true');
});

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

const instantTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms > 1000 ? ms : 0),
  clearTimeout: (t) => clearTimeout(t),
};

test('createInnertube.call posts JSON with the page context, credentials and auth', async () => {
  const calls = [];
  const win = fakeWin({ data: { INNERTUBE_CONTEXT: { client: { clientName: 'WEB_REMIX', clientVersion: '9' } }, LOGGED_IN: true, INNERTUBE_API_KEY: 'K' }, cookie: 'SAPISID=AAA' });
  const it = createInnertube({ win, sha1, fetchImpl: async (url, init) => (calls.push({ url, init }), response(200, { ok: 1 })), timers: instantTimers });
  const res = await it.call('browse', { browseId: 'VLPL1', context: { evil: true } });
  assert.deepEqual(res, { ok: 1 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://music.youtube.com/youtubei/v1/browse?prettyPrint=false&key=K');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.credentials, 'include');
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.browseId, 'VLPL1');
  assert.deepEqual(body.context, { client: { clientName: 'WEB_REMIX', clientVersion: '9' } });
  assert.match(calls[0].init.headers.Authorization, /^SAPISIDHASH \d+_[0-9a-f]{40}$/);
  assert.equal(it.config().loggedIn, true);
});

test('createInnertube retries once on 5xx and network errors', async () => {
  let n = 0;
  const it = createInnertube({ win: fakeWin(), sha1, fetchImpl: async () => (++n === 1 ? response(503, {}) : response(200, { n })), timers: instantTimers });
  assert.deepEqual(await it.call('search', {}), { n: 2 });
  let m = 0;
  const it2 = createInnertube({
    win: fakeWin(),
    sha1,
    fetchImpl: async () => {
      m++;
      throw new TypeError('Failed to fetch');
    },
    timers: instantTimers,
  });
  await assert.rejects(it2.call('next', {}), (e) => e.code === 'NETWORK');
  assert.equal(m, 2);
});

test('createInnertube maps 401/403 to code AUTH without retry; 404 to HTTP', async () => {
  let n = 0;
  const it = createInnertube({ win: fakeWin(), sha1, fetchImpl: async () => (n++, response(401, {})), timers: instantTimers });
  await assert.rejects(it.call('browse', {}), (e) => e.code === 'AUTH' && e.status === 401);
  assert.equal(n, 1);
  const it2 = createInnertube({ win: fakeWin(), sha1, fetchImpl: async () => response(404, {}), timers: instantTimers });
  await assert.rejects(it2.call('browse', {}), (e) => e.code === 'HTTP');
});

test('createInnertube times out (aborts) and reports TIMEOUT', async () => {
  const it = createInnertube({
    win: fakeWin(),
    sha1,
    timeoutMs: 20,
    retryDelayMs: 1,
    fetchImpl: (url, init) =>
      new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
  });
  await assert.rejects(it.call('browse', {}), (e) => e.code === 'TIMEOUT');
});

test('createInnertube rejects odd endpoint names', async () => {
  const it = createInnertube({ win: fakeWin(), sha1, fetchImpl: async () => response(200, {}) });
  await assert.rejects(it.call('../x?y', {}));
});
