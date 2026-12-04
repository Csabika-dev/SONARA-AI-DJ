import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  makeSecret, isSecret, envelope, response, validate, readHashParams, isAllowedOrigin, originOf, CMD, EVT, CMD_TYPES,
  EVT_TYPES, PROTOCOL, YTM_ORIGIN, EMBED_ORIGINS,
} from '../extension-ytm/src/shared/protocol.js';
import { epochNow, ctxTimeForEpoch, epochForCtxTime } from '../extension-ytm/src/shared/clock.js';

const SECRET = '0123456789abcdef0123456789abcdef';

test('makeSecret: 32 lower-case hex chars, different every time', () => {
  const a = makeSecret();
  const b = makeSecret();
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.notEqual(a, b);
  assert.ok(isSecret(a));
  const fixed = makeSecret({ getRandomValues: (arr) => arr.fill(255) });
  assert.equal(fixed, 'f'.repeat(32));
  assert.throws(() => makeSecret({}), /getRandomValues/);
});

test('envelope builds the shared shape, omitting absent id/deck', () => {
  const e = envelope(SECRET, 'cmd', CMD.LOAD, { videoId: 'x' }, { id: 'A1', deck: 'A' });
  assert.deepEqual(e, { sonara: PROTOCOL, secret: SECRET, kind: 'cmd', type: 'load', payload: { videoId: 'x' }, id: 'A1', deck: 'A' });
  const ev = envelope(SECRET, 'evt', EVT.HEARTBEAT, undefined);
  assert.equal(ev.payload, null);
  assert.ok(!('id' in ev) && !('deck' in ev));
});

test('response mirrors the request id/type and carries ok/result or error/code', () => {
  const req = envelope(SECRET, 'cmd', CMD.SEEK, { pos: 1 }, { id: 7, deck: 'B' });
  assert.deepEqual(response(SECRET, req, { ok: true, result: { pos: 1 } }).payload, { ok: true, result: { pos: 1 } });
  const bad = response(SECRET, req, { ok: false, error: 'nope', code: 'UNPLAYABLE' });
  assert.equal(bad.kind, 'res');
  assert.equal(bad.id, 7);
  assert.equal(bad.type, CMD.SEEK);
  assert.deepEqual(bad.payload, { ok: false, error: 'nope', code: 'UNPLAYABLE' });
  assert.ok(validate(bad, { secret: SECRET }));
});

test('validate accepts good envelopes and rejects everything else', () => {
  const good = envelope(SECRET, 'cmd', CMD.PLAY, {}, { id: 'A2', deck: 'A' });
  assert.equal(validate(good, { secret: SECRET, kinds: ['cmd'], types: CMD_TYPES }), good);
  const cases = [
    null, 'string', [], { ...good, sonara: 2 }, { ...good, secret: 'f'.repeat(32) }, { ...good, kind: 'evt' },
    { ...good, type: 'evil' }, { ...good, type: '' }, { ...good, id: { x: 1 } }, { ...good, deck: 'C' }, { ...good, payload: 'str' },
  ];
  for (const c of cases) assert.equal(validate(c, { secret: SECRET, kinds: ['cmd'], types: CMD_TYPES }), null, JSON.stringify(c));
  // A res without id or without ok is malformed.
  assert.equal(validate({ sonara: 1, secret: SECRET, kind: 'res', type: 'load', payload: { ok: true } }, { secret: SECRET }), null);
  assert.equal(validate({ sonara: 1, secret: SECRET, kind: 'res', id: 1, type: 'load', payload: {} }, { secret: SECRET }), null);
  // Without a known secret, any well-formed secret passes (first-contact hellos only).
  assert.ok(validate(envelope('a'.repeat(32), 'evt', 'bridge-hello', {}), {}));
  assert.equal(validate(envelope('short', 'evt', 'bridge-hello', {}), {}), null);
  // Types default to any string.
  assert.ok(validate(envelope(SECRET, 'evt', 'whatever', {}), { secret: SECRET }));
  assert.ok(EVT_TYPES.includes('heartbeat'));
});

test('readHashParams parses #sonara=<secret>&deck=A&nofx=1', () => {
  assert.deepEqual(readHashParams(`#sonara=${SECRET}&deck=A`), { secret: SECRET, deck: 'A', nofx: false });
  assert.deepEqual(readHashParams(`#sonara=${SECRET}&deck=B&nofx=1`), { secret: SECRET, deck: 'B', nofx: true });
  assert.deepEqual(readHashParams(`#sonara=${SECRET}`), { secret: SECRET, deck: null, nofx: false });
  assert.equal(readHashParams('#deck=A'), null);
  assert.equal(readHashParams('#sonara=XYZ&deck=A'), null);
  assert.equal(readHashParams(`#sonara=${SECRET}&deck=C`), null);
  assert.equal(readHashParams(''), null);
  assert.equal(readHashParams(undefined), null);
});

test('origins: exact matches only', () => {
  assert.ok(isAllowedOrigin('https://www.youtube.com', EMBED_ORIGINS));
  assert.ok(isAllowedOrigin(YTM_ORIGIN, YTM_ORIGIN));
  assert.ok(!isAllowedOrigin('https://www.youtube.com.evil.com', EMBED_ORIGINS));
  assert.ok(!isAllowedOrigin('https://youtube.com', EMBED_ORIGINS));
  assert.ok(!isAllowedOrigin('', EMBED_ORIGINS));
  assert.ok(!isAllowedOrigin(null, EMBED_ORIGINS));
  assert.equal(originOf('chrome-extension://abc/analyzer/analyzer.html#x'), 'chrome-extension://abc');
  assert.equal(originOf('https://www.youtube.com/embed/x?y=1#z'), 'https://www.youtube.com');
  assert.equal(originOf('not a url'), null);
});

test('clock: epochNow uses timeOrigin + now()', () => {
  assert.equal(epochNow({ timeOrigin: 1000, now: () => 250.5 }), 1250.5);
  const t = epochNow();
  assert.ok(Math.abs(t - Date.now()) < 1000);
});

test('clock: ctxTimeForEpoch via getOutputTimestamp, fallback, and clamping', () => {
  const perf = { timeOrigin: 1_000_000, now: () => 5000 };
  // Context time 10 s was heard at performance time 4900 ms (epoch 1_004_900).
  const ctx = { currentTime: 10.2, getOutputTimestamp: () => ({ contextTime: 10, performanceTime: 4900 }) };
  assert.equal(ctxTimeForEpoch(ctx, 1_006_900, { perf }), 12); // 2 s after the timestamp
  assert.equal(ctxTimeForEpoch(ctx, 1_004_000, { perf }), 10.2); // past → clamped to currentTime
  assert.ok(Math.abs(ctxTimeForEpoch(ctx, 1_004_000, { perf, clamp: false }) - 9.1) < 1e-9);
  assert.ok(Math.abs(epochForCtxTime(ctx, 12, { perf }) - 1_006_900) < 1e-6);
  // Before the context starts, the timestamp is zero: fall back to currentTime + offset from now.
  const cold = { currentTime: 3, getOutputTimestamp: () => ({ contextTime: 0, performanceTime: 0 }) };
  assert.equal(ctxTimeForEpoch(cold, 1_005_000 + 1500, { perf }), 4.5);
  const plain = { currentTime: 1 };
  assert.equal(ctxTimeForEpoch(plain, 1_005_000 + 500, { perf }), 1.5);
  assert.ok(Math.abs(epochForCtxTime(plain, 2, { perf }) - 1_006_000) < 1e-6);
  const throwing = { currentTime: 2, getOutputTimestamp: () => { throw new Error('x'); } };
  assert.equal(ctxTimeForEpoch(throwing, 1_005_000, { perf }), 2);
});
