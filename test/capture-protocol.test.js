import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const P = require('../extension/lib/protocol.js');
const { createRegistry, createPendingTable } = require('../extension/lib/registry.js');

test('protocol: contract message names are all present', () => {
  for (const t of ['openDecks', 'captureDeck', 'deck']) assert.ok(P.PAGE_REQUESTS.includes(t), t);
  for (const c of ['load', 'play', 'pause', 'seek', 'rate', 'mute']) assert.ok(P.DECK_COMMANDS.includes(c), c);
  for (const e of ['deckState', 'deckError', 'decksClosed']) assert.ok(P.EVENTS.includes(e), e);
  assert.equal(P.SOURCE.PAGE, 'sonara-page');
  assert.equal(P.SOURCE.EXT, 'sonara-ext');
  assert.deepEqual([...P.DECKS], ['A', 'B']);
});

test('parsePageRequest: valid requests are normalised', () => {
  assert.deepEqual(P.parsePageRequest({ id: 'p1-1', type: 'openDecks' }), { ok: true, req: { id: 'p1-1', type: 'openDecks' } });
  assert.deepEqual(P.parsePageRequest({ id: 'x', type: 'captureDeck', deck: 'B' }), {
    ok: true,
    req: { id: 'x', type: 'captureDeck', deck: 'B', focus: true },
  });
  assert.equal(P.parsePageRequest({ id: 'x', type: 'captureDeck', deck: 'A', focus: false }).req.focus, false);
  const load = P.parsePageRequest({ id: 'x', type: 'deck', deck: 'A', cmd: 'load', args: { videoId: 'dQw4w9WgXcQ' } });
  assert.deepEqual(load.req.args, { videoId: 'dQw4w9WgXcQ', startSeconds: 0, autoplay: true, timeoutMs: 20000 });
  const rate = P.parsePageRequest({ id: 'x', type: 'deck', deck: 'B', cmd: 'rate', args: { rate: 2, preservesPitch: false } });
  assert.deepEqual(rate.req.args, { rate: 2, preservesPitch: false });
  assert.deepEqual(P.parsePageRequest({ id: 'x', type: 'deck', deck: 'B', cmd: 'mute', args: {} }).req.args, { muted: true });
  assert.deepEqual(P.parsePageRequest({ id: 'x', type: 'deck', deck: 'B', cmd: 'play' }).req.args, {});
});

test('parsePageRequest: reloadExtension is a plain request with the short timeout', () => {
  assert.ok(P.PAGE_REQUESTS.includes('reloadExtension'));
  const r = P.parsePageRequest({ id: 'r1', type: 'reloadExtension', extra: 'ignored' });
  assert.deepEqual(r, { ok: true, req: { id: 'r1', type: 'reloadExtension' } });
  assert.equal(P.timeoutFor(r.req), 8000);
});

test('parsePageRequest: invalid requests are rejected with a code and keep the id when it is valid', () => {
  const cases = [
    [null, 'BAD_REQUEST', null],
    [{ type: 'openDecks' }, 'BAD_REQUEST', null],
    [{ id: 'has space', type: 'openDecks' }, 'BAD_REQUEST', null],
    [{ id: 'a', type: 'nuke' }, 'BAD_REQUEST', 'a'],
    [{ id: 'a', type: 'captureDeck' }, 'UNKNOWN_DECK', 'a'],
    [{ id: 'a', type: 'deck', deck: 'C', cmd: 'play' }, 'UNKNOWN_DECK', 'a'],
    [{ id: 'a', type: 'deck', deck: 'A', cmd: 'explode' }, 'BAD_REQUEST', 'a'],
    [{ id: 'a', type: 'deck', deck: 'A', cmd: 'load', args: { videoId: 'short' } }, 'BAD_REQUEST', 'a'],
    [{ id: 'a', type: 'deck', deck: 'A', cmd: 'load', args: { videoId: '<script>x</s' } }, 'BAD_REQUEST', 'a'],
    [{ id: 'a', type: 'deck', deck: 'A', cmd: 'load', args: { videoId: 'dQw4w9WgXcQ', startSeconds: -1 } }, 'BAD_REQUEST', 'a'],
    [{ id: 'a', type: 'deck', deck: 'A', cmd: 'load', args: { videoId: 'dQw4w9WgXcQ', timeoutMs: 10 } }, 'BAD_REQUEST', 'a'],
    [{ id: 'a', type: 'deck', deck: 'A', cmd: 'seek', args: { seconds: NaN } }, 'BAD_REQUEST', 'a'],
    [{ id: 'a', type: 'deck', deck: 'A', cmd: 'rate', args: { rate: 8 } }, 'BAD_REQUEST', 'a'],
    [{ id: 'a', type: 'deck', deck: 'A', cmd: 'rate', args: { rate: 0.1 } }, 'BAD_REQUEST', 'a'],
  ];
  for (const [msg, code, id] of cases) {
    const r = P.parsePageRequest(msg);
    assert.equal(r.ok, false, JSON.stringify(msg));
    assert.equal(r.error.code, code, JSON.stringify(msg));
    assert.equal(r.id, id, JSON.stringify(msg));
  }
});

test('timeouts: capture waits for the user, loads may wait through ads, the rest is short', () => {
  assert.equal(P.timeoutFor({ type: 'captureDeck' }), 180000);
  assert.ok(P.timeoutFor({ type: 'deck', cmd: 'load', args: { timeoutMs: 20000 } }) > 20000 + P.LIMITS.loadTimeoutMaxMs - 1);
  assert.equal(P.timeoutFor({ type: 'deck', cmd: 'play', args: {} }), 8000);
});

test('responses and capture error classification', () => {
  assert.deepEqual(P.response('a', { x: 1 }), { type: 'response', id: 'a', ok: true, result: { x: 1 } });
  assert.deepEqual(P.response('a'), { type: 'response', id: 'a', ok: true, result: null });
  assert.deepEqual(P.errorResponse('a', 'TIMEOUT', 'slow'), { type: 'response', id: 'a', ok: false, error: { code: 'TIMEOUT', message: 'slow' } });
  assert.equal(
    P.classifyCaptureError(new Error('Extension has not been invoked for the current page (see activeTab permission). Chrome pages cannot be captured.')),
    'NEEDS_GESTURE',
  );
  assert.equal(P.classifyCaptureError(new Error('Cannot capture a tab with an active stream.')), 'ALREADY_CAPTURED');
  assert.equal(P.classifyCaptureError(new Error('Invalid tab')), 'CAPTURE_FAILED');
  assert.equal(P.classifyCaptureError(undefined), 'CAPTURE_FAILED');
});

test('url helpers', () => {
  assert.equal(P.isYtmUrl('https://music.youtube.com/watch?v=abc'), true);
  assert.equal(P.isYtmUrl('https://music.youtube.com'), true);
  assert.equal(P.isYtmUrl('https://music.youtube.com.evil.test/'), false);
  assert.equal(P.isYtmUrl('https://www.youtube.com/'), false);
  assert.equal(P.isYtmUrl(undefined), false);
  assert.equal(P.isLocalPageUrl('http://localhost:4870/'), true);
  assert.equal(P.isLocalPageUrl('http://127.0.0.1/'), true);
  assert.equal(P.isLocalPageUrl('http://localhost.evil.test/'), false);
  assert.equal(P.isLocalPageUrl('https://localhost/'), false);
});

test('registry: set, lookup, move between decks, remove', () => {
  const r = createRegistry();
  assert.deepEqual(r.missing(), ['A', 'B']);
  r.set('A', 10, { windowId: 1, now: 5 });
  r.set('B', 11, { windowId: 1, now: 6 });
  assert.equal(r.deckOfTab(11), 'B');
  assert.deepEqual(r.get('A'), { tabId: 10, windowId: 1, openedAt: 5, invokedAt: 0 });
  r.markInvoked('A', 99);
  r.set('A', 10, { now: 1000 }); // same tab again keeps openedAt/invokedAt
  assert.deepEqual(r.get('A'), { tabId: 10, windowId: 1, openedAt: 5, invokedAt: 99 });
  r.set('A', 11); // a tab can hold one deck only
  assert.equal(r.get('B'), null);
  assert.equal(r.deckOfTab(11), 'A');
  assert.equal(r.removeTab(11), 'A');
  assert.equal(r.removeTab(11), null);
  assert.throws(() => r.set('C', 1));
  assert.throws(() => r.set('A', -1));
});

test('registry: survives a JSON round trip (chrome.storage.session) and drops junk', () => {
  const r = createRegistry();
  r.set('A', 3, { windowId: 2, now: 1 });
  r.markInvoked('A', 50);
  const back = createRegistry(JSON.parse(JSON.stringify(r.toJSON())));
  assert.deepEqual(back.get('A'), r.get('A'));
  assert.equal(back.get('B'), null);
  const junk = createRegistry({ decks: { A: { tabId: 'x' }, B: { tabId: 4, invokedAt: 'never' } } });
  assert.equal(junk.get('A'), null);
  assert.deepEqual(junk.get('B'), { tabId: 4, windowId: null, openedAt: 0, invokedAt: 0 });
  const dup = createRegistry({ decks: { A: { tabId: 4 }, B: { tabId: 4 } } });
  assert.equal(dup.get('B'), null);
  assert.equal(createRegistry('nonsense').get('A'), null);
});

test('registry: a tab can reclaim its deck only when the slot is free or its tab is gone', () => {
  const r = createRegistry();
  assert.equal(r.canAdopt('A', 5, () => true), true);
  r.set('A', 5);
  assert.equal(r.canAdopt('A', 6, () => true), false, 'slot taken by a live tab');
  assert.equal(r.canAdopt('A', 6, () => false), true, 'slot held by a dead tab');
  assert.equal(r.canAdopt('B', 5, () => true), false, 'tab already holds a deck');
  assert.equal(r.canAdopt('Z', 6, () => true), false);
});

test('pending table: ids, take, expiry and removeWhere', () => {
  const t = createPendingTable();
  const a = t.add({ deck: 'A' }, 100, 0);
  const b = t.add({ deck: 'B' }, 500, 0);
  const c = t.add({ deck: 'A' }, 1000, 0);
  assert.notEqual(a, b);
  assert.equal(t.size, 3);
  assert.deepEqual(t.expire(100).map((x) => x.id), [a]);
  assert.equal(t.take(a), null);
  assert.equal(t.take(b).deck, 'B');
  assert.deepEqual(t.removeWhere((x) => x.deck === 'A').map((x) => x.id), [c]);
  assert.equal(t.size, 0);
});

test('pending table: ids differ between instances (a late answer from before a service-worker restart never matches)', () => {
  const before = createPendingTable();
  const after = createPendingTable();
  const old = before.add({ deck: 'A' }, 1000, 0);
  const fresh = after.add({ deck: 'B' }, 1000, 0);
  assert.notEqual(old, fresh);
  assert.equal(after.take(old), null);
  assert.equal(after.take(fresh).deck, 'B');
});

test('localPageOrigin: scheme, host and port of a local SONARA page', () => {
  assert.equal(P.localPageOrigin('http://localhost:4870/app?x=1'), 'http://localhost:4870');
  assert.equal(P.localPageOrigin('http://127.0.0.1/'), 'http://127.0.0.1');
  assert.equal(P.localPageOrigin('http://localhost:3000'), 'http://localhost:3000');
  assert.equal(P.localPageOrigin('http://localhost.evil.test/'), null);
  assert.equal(P.localPageOrigin('https://localhost/'), null);
  assert.equal(P.localPageOrigin(undefined), null);
});
