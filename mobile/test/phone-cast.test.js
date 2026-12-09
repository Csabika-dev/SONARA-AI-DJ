// "On this phone" casting: the order of the steps (stream → encoder → device → mute), and every way back.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { castMessageKey, createPhoneCast } from '../src/standalone/phoneCast.js';
import en from '../src/i18n/en.js';
import hu from '../src/i18n/hu.js';

function setup({ page = { ok: true }, castTo, openStream } = {}) {
  const log = [];
  const native = {
    isAvailable: () => true,
    startDiscovery: async () => { log.push('discover'); return [{ id: 'r1', name: 'Living Room TV' }]; },
    stopDiscovery: () => log.push('endDiscover'),
    openStream: openStream || (async () => { log.push('open'); return { url: 'http://192.168.1.9:40000/live.webm?t=x' }; }),
    castTo: castTo || (async (id, o) => { log.push(['castTo', id, o]); return { device: 'Living Room TV' }; }),
    push: (b) => { log.push(['push', b]); return 1; },
    stop: async () => { log.push('nativeStop'); },
  };
  const link = { request: async (type, args) => { log.push(['page', type, args]); return type === 'cast.start' ? page : { ok: true }; } };
  const cast = createPhoneCast({ native, link, getSubtitle: () => 'Sunset' });
  return { cast, log };
}

test('search lists devices; a tap opens the stream, starts the encoder, casts, then mutes the phone', async () => {
  const { cast, log } = setup();
  await cast.search();
  assert.equal(cast.getState().phase, 'searching');
  assert.deepEqual(cast.getState().devices, [{ id: 'r1', name: 'Living Room TV' }]);
  assert.equal(await cast.castTo({ id: 'r1', name: 'Living Room TV' }), true);
  const steps = log.map((l) => (Array.isArray(l) ? `${l[0]}:${l[1]}` : l));
  assert.deepEqual(steps, ['discover', 'open', 'page:cast.start', 'castTo:r1', 'page:cast.mute', 'endDiscover']);
  assert.deepEqual(log.find((l) => l[0] === 'castTo')[2], { url: 'http://192.168.1.9:40000/live.webm?t=x', title: 'SONARA', subtitle: 'Sunset' });
  assert.deepEqual(log.find((l) => l[1] === 'cast.mute')[2], { on: true });
  assert.equal(cast.getState().phase, 'casting');
  assert.equal(cast.getState().device, 'Living Room TV');
  cast.onChunk('AAAA');
  assert.deepEqual(log.at(-1), ['push', 'AAAA']);
});

test('Stop ends the encoder (the page unmutes) and the Cast session', async () => {
  const { cast, log } = setup();
  await cast.castTo({ id: 'r1', name: 'TV' });
  log.length = 0;
  await cast.stop();
  assert.equal(cast.getState().phase, 'idle');
  assert.deepEqual(log.map((l) => (Array.isArray(l) ? l[1] : l)), ['cast.stop', 'nativeStop']);
  cast.onChunk('BBBB');
  assert.ok(!log.some((l) => l[0] === 'push'), 'no bytes after stopping');
});

test('the page refusing (YouTube source) or no Wi-Fi tears down and reports the reason', async () => {
  const yt = setup({ page: { ok: false, reason: 'youtube' } });
  assert.equal(await yt.cast.castTo({ id: 'r1' }), false);
  assert.equal(yt.cast.getState().error, 'youtube');
  assert.ok(yt.log.includes('nativeStop'));
  const wifi = setup({ openStream: async () => { throw Object.assign(new Error('no wifi'), { code: 'ERR_CAST_NO_WIFI' }); } });
  await wifi.cast.castTo({ id: 'r1' });
  assert.equal(wifi.cast.getState().phase, 'idle');
  assert.equal(wifi.cast.getState().error, 'ERR_CAST_NO_WIFI');
});

test('the device ending the session, the set ending, or the page reloading stop the cast', async () => {
  for (const [end, code] of [
    [(c) => c.onNativeState({ state: 'idle', reason: 'ended' }), 'ended'],
    [(c) => c.setRunning(false), 'set-ended'],
    [(c) => c.onPageEnded('reload'), 'reload'],
  ]) {
    const { cast, log } = setup();
    await cast.castTo({ id: 'r1' });
    end(cast);
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(cast.getState().phase, 'idle', code);
    assert.equal(cast.getState().error, code);
    assert.ok(log.some((l) => l[1] === 'cast.stop'), `${code}: the phone unmutes`);
  }
});

test('stopping while connecting wins over a late success', async () => {
  let finish;
  const { cast } = setup({ castTo: () => new Promise((r) => { finish = r; }) });
  const pending = cast.castTo({ id: 'r1' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(cast.getState().phase, 'connecting');
  await cast.stop();
  finish({ device: 'TV' });
  assert.equal(await pending, false);
  assert.equal(cast.getState().phase, 'idle');
});

test('every cast message has English and Hungarian text; a user stop says nothing', () => {
  for (const code of ['youtube', 'not-running', 'no-engine', 'ERR_CAST_NO_WIFI', 'ERR_CAST_UNAVAILABLE', 'ERR_CAST_NO_DEVICE',
    'ERR_CAST_CONNECT', 'ERR_CAST_LOAD', 'ended', 'set-ended', 'error', 'whatever']) {
    const key = castMessageKey(code);
    assert.ok(en[key] && hu[key], `${code} → ${key}`);
  }
  assert.equal(castMessageKey(null), null);
  assert.equal(castMessageKey('reload'), null);
  assert.equal(castMessageKey('ERR_CAST_STOPPED'), null);
});
