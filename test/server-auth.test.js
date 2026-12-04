import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createAuth, createRateLimiter, safeEqual } from '../server/auth.js';
import { isLoopbackAddress, isLoopbackHost } from '../server/http-util.js';
import { createServer } from '../server/index.js';

const quiet = () => {};

/** Plain http.request so the Host header can be set (fetch forbids it). */
function request(port, { method = 'GET', path: p = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('auth primitives', () => {
  let dir;
  before(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'sonara-auth-')); });
  after(() => rm(dir, { recursive: true, force: true }));

  test('safeEqual compares in constant time and rejects non-strings', () => {
    assert.equal(safeEqual('abc', 'abc'), true);
    assert.equal(safeEqual('abc', 'abd'), false);
    assert.equal(safeEqual('abc', 'abcd'), false);
    assert.equal(safeEqual(null, 'abc'), false);
    assert.equal(safeEqual(undefined, undefined), false);
  });

  test('rate limiter allows `limit` hits per window per key', () => {
    let t = 0;
    const limiter = createRateLimiter({ limit: 2, windowMs: 1000, now: () => t });
    assert.equal(limiter.hit('a').allowed, true);
    assert.equal(limiter.hit('a').allowed, true);
    const refused = limiter.hit('a');
    assert.equal(refused.allowed, false);
    assert.equal(refused.retryAfterSec, 1);
    assert.equal(limiter.hit('b').allowed, true);
    t = 1001;
    assert.equal(limiter.hit('a').allowed, true);
  });

  test('pairing issues tokens that persist only as hashes', async () => {
    const auth = createAuth({ dataDir: dir });
    await auth.load();
    assert.match(auth.pairingCode, /^\d{6}$/);
    assert.equal((await auth.pair('000000x', 'ip1')).status, 401);
    const ok = await auth.pair(auth.pairingCode, 'ip1');
    assert.equal(ok.ok, true);
    assert.ok(ok.token.length >= 40);
    assert.equal(auth.isRemoteToken(ok.token), true);
    assert.equal(auth.isValidToken(ok.token), true);
    assert.equal(auth.isHostToken(ok.token), false);
    assert.equal(auth.isValidToken(auth.hostToken), true);

    const stored = await readFile(path.join(dir, 'tokens.json'), 'utf8');
    assert.ok(!stored.includes(ok.token), 'raw token must not be written to disk');

    // A fresh instance (server restart) accepts the old remote token but has a new host token.
    const restarted = createAuth({ dataDir: dir });
    await restarted.load();
    assert.equal(restarted.isRemoteToken(ok.token), true);
    assert.notEqual(restarted.hostToken, auth.hostToken);

    await restarted.revokeAll();
    assert.equal(restarted.isRemoteToken(ok.token), false);
  });

  test('pairing is rate limited per address and rotates the code after many failures', async () => {
    const auth = createAuth({ dataDir: dir });
    await auth.load();
    const code = auth.pairingCode;
    for (let i = 0; i < 5; i++) assert.equal((await auth.pair('bad', 'ip-x')).status, 401);
    const blocked = await auth.pair(code, 'ip-x');
    assert.equal(blocked.status, 429);
    assert.ok(blocked.retryAfterSec >= 1);
    // 20 failures across addresses replace the code.
    for (let i = 0; i < 15; i++) await auth.pair('bad', `ip-${i}`);
    assert.notEqual(auth.pairingCode, code);
  });

  test('loopback detection', () => {
    for (const a of ['127.0.0.1', '::1', '::ffff:127.0.0.1', '127.0.1.1']) assert.equal(isLoopbackAddress(a), true, a);
    for (const a of ['192.168.1.4', '::ffff:10.0.0.2', '', undefined]) assert.equal(isLoopbackAddress(a), false, String(a));
    for (const h of ['localhost:4870', '127.0.0.1:4870', '[::1]:4870', 'localhost']) assert.equal(isLoopbackHost(h), true, h);
    for (const h of ['evil.example:4870', '192.168.1.4:4870', '127.0.0.1.evil.example', undefined]) assert.equal(isLoopbackHost(h), false, String(h));
  });
});

describe('auth over HTTP and WebSocket', () => {
  let app;
  let dir;
  let base;

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'sonara-authhttp-'));
    app = await createServer({ port: 0, host: '127.0.0.1', dataDir: path.join(dir, 'data'), musicDir: dir, log: quiet });
    await app.ready;
    base = `http://127.0.0.1:${app.port}`;
  });
  after(async () => {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });

  test('host token is served to loopback requests only', async () => {
    const ok = await request(app.port, { path: '/api/host-token' });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.token, app.auth.hostToken);
    assert.equal(ok.json.pairingCode, app.auth.pairingCode);
    assert.ok(Array.isArray(ok.json.lanUrls));
    for (const u of ok.json.lanUrls) assert.match(u, new RegExp(`^http://\\d+\\.\\d+\\.\\d+\\.\\d+:${app.port}$`));
    // DNS rebinding: loopback peer, foreign Host header.
    const rebound = await request(app.port, { path: '/api/host-token', headers: { Host: `evil.example:${app.port}` } });
    assert.equal(rebound.status, 403);
    assert.equal(rebound.json.token, undefined);
  });

  test('pairing over HTTP: success, failure, rate limit', async () => {
    const good = await fetch(`${base}/api/pair`, { method: 'POST', body: JSON.stringify({ code: app.auth.pairingCode }) });
    assert.equal(good.status, 200);
    const { token } = await good.json();
    assert.equal(app.auth.isRemoteToken(token), true);

    const bad = await fetch(`${base}/api/pair`, { method: 'POST', body: JSON.stringify({ code: '12345x' }) });
    assert.equal(bad.status, 401);
    assert.equal((await bad.json()).token, undefined);

    let last;
    for (let i = 0; i < 5; i++) {
      last = await fetch(`${base}/api/pair`, { method: 'POST', body: JSON.stringify({ code: 'nope' }) });
    }
    assert.equal(last.status, 429);
    assert.ok(Number(last.headers.get('retry-after')) >= 1);

    const malformed = await fetch(`${base}/api/pair`, { method: 'POST', body: '{not json' });
    assert.equal(malformed.status, 400);
  });

  test('token-protected routes reject missing and bad tokens', async () => {
    for (const p of ['/api/library', '/api/yt/search?q=x', '/api/analysis/0123456789abcdef', '/api/track/0123456789abcdef']) {
      assert.equal((await fetch(`${base}${p}`)).status, 401, p);
      assert.equal((await fetch(`${base}${p}`, { headers: { Authorization: 'Bearer wrong' } })).status, 401, p);
    }
    const ok = await fetch(`${base}/api/library`, { headers: { Authorization: `Bearer ${app.auth.hostToken}` } });
    assert.equal(ok.status, 200);
    // Query tokens are only accepted on the media routes (<audio>/<img> can't send headers).
    const viaQuery = await fetch(`${base}/api/library?token=${app.auth.hostToken}`);
    assert.equal(viaQuery.status, 401);
    const plan = await fetch(`${base}/api/plan`, { method: 'POST', body: '{}' });
    assert.equal(plan.status, 401);
  });

  test('host-only routes need the host token and a loopback request', async () => {
    // The previous test used up this address's pairing attempts, so pair directly.
    const { token: remoteToken } = await app.auth.pair(app.auth.pairingCode, 'host-only-test');

    const asRemote = await fetch(`${base}/api/pairing/regenerate`, { method: 'POST', headers: { Authorization: `Bearer ${remoteToken}` } });
    assert.equal(asRemote.status, 401);
    const foreignHost = await request(app.port, {
      method: 'POST', path: '/api/pairing/regenerate',
      headers: { Host: 'evil.example', Authorization: `Bearer ${app.auth.hostToken}` },
    });
    assert.equal(foreignHost.status, 403);
    const asHost = await fetch(`${base}/api/pairing/regenerate`, { method: 'POST', headers: { Authorization: `Bearer ${app.auth.hostToken}` } });
    assert.equal(asHost.status, 200);
    const { pairingCode } = await asHost.json();
    assert.match(pairingCode, /^\d{6}$/);
    assert.equal(app.auth.pairingCode, pairingCode);

    const libPath = await fetch(`${base}/api/library/path`, { method: 'POST', body: JSON.stringify({ path: dir }), headers: { Authorization: `Bearer ${remoteToken}` } });
    assert.equal(libPath.status, 401);
  });

  test('revoking all tokens disconnects remotes and invalidates their tokens', async () => {
    const { token } = await app.auth.pair(app.auth.pairingCode, 'revoke-test');
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws?role=remote&token=${token}`);
    await new Promise((resolve) => ws.addEventListener('open', resolve));
    const closed = new Promise((resolve) => ws.addEventListener('close', (e) => resolve(e.code)));

    const res = await fetch(`${base}/api/tokens/revoke-all`, { method: 'POST', headers: { Authorization: `Bearer ${app.auth.hostToken}` } });
    assert.equal(res.status, 200);
    assert.equal(await closed, 4001);
    assert.equal((await fetch(`${base}/api/library`, { headers: { Authorization: `Bearer ${token}` } })).status, 401);

    const again = new WebSocket(`ws://127.0.0.1:${app.port}/ws?role=remote&token=${token}`);
    await assert.rejects(new Promise((resolve, reject) => {
      again.addEventListener('open', resolve);
      again.addEventListener('error', () => reject(new Error('refused')));
    }));
  });

  test('health is public and reports capabilities without secrets', async () => {
    const res = await fetch(`${base}/api/health`);
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(typeof body.claude, 'boolean');
    assert.equal(body.youtubeApi, false);
    assert.equal(body.tracks, 0);
    assert.ok(!JSON.stringify(body).includes(app.auth.hostToken));
  });
});
