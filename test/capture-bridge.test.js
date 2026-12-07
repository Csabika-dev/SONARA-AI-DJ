import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  createCaptureBridge,
  tabAudioConstraints,
  PAGE_SOURCE,
  EXT_SOURCE,
  CaptureError,
} from '../src/providers/captureBridge.js';
import { fakeWindow, fakeExtension, NO_REPLY, tick, waitFor } from './capture-fakes.js';

const require = createRequire(import.meta.url);
const protocol = require('../extension/lib/protocol.js');

function fakeTrack() {
  const listeners = {};
  return {
    stopped: false,
    stop() {
      this.stopped = true;
    },
    addEventListener(type, fn) {
      (listeners[type] ||= []).push(fn);
    },
    fire(type) {
      for (const fn of listeners[type] || []) fn();
    },
  };
}

function fakeNavigator({ failTimes = 0 } = {}) {
  const calls = [];
  let fails = failTimes;
  return {
    calls,
    mediaDevices: {
      async getUserMedia(constraints) {
        calls.push(constraints);
        if (fails > 0) {
          fails--;
          throw Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' });
        }
        const track = fakeTrack();
        return { track, getTracks: () => [track], getAudioTracks: () => [track] };
      },
    },
  };
}

test('source tags match the extension protocol', () => {
  assert.equal(PAGE_SOURCE, protocol.SOURCE.PAGE);
  assert.equal(EXT_SOURCE, protocol.SOURCE.EXT);
});

test('detect: resolves with the version when the extension answers hello', async () => {
  const win = fakeWindow();
  const ext = fakeExtension(win, {}, { version: '9.9.9' });
  const bridge = createCaptureBridge({ window: win });
  const readyEvents = [];
  bridge.on('ready', (e) => readyEvents.push(e));
  assert.deepEqual(await bridge.detect({ timeoutMs: 500 }), { version: '9.9.9' });
  assert.equal(bridge.available, true);
  assert.equal(bridge.version, '9.9.9');
  assert.equal(readyEvents.length, 1);
  assert.ok(ext.received.some((m) => m.type === 'hello'));
  // hello is posted to the page's own origin, not '*'
  assert.ok(win.posted.filter((p) => p.data.source === PAGE_SOURCE).every((p) => p.targetOrigin === 'http://localhost:4870'));
  bridge.dispose();
});

test('detect: resolves null after the timeout when no extension is installed', async () => {
  const win = fakeWindow();
  const bridge = createCaptureBridge({ window: win, timeouts: { handshake: 60 } });
  const t0 = Date.now();
  assert.equal(await bridge.detect(), null);
  assert.ok(Date.now() - t0 >= 55);
  assert.equal(bridge.available, false);
  await assert.rejects(bridge.openDecks(), (e) => e instanceof CaptureError && e.code === 'EXTENSION_NOT_FOUND');
  bridge.dispose();
});

test('detect: a late-loading content script is still found (hello is repeated)', async () => {
  const win = fakeWindow();
  const bridge = createCaptureBridge({ window: win });
  const p = bridge.detect({ timeoutMs: 1000 });
  await tick(300);
  fakeExtension(win);
  assert.deepEqual(await p, { version: '1.0.0' });
  bridge.dispose();
});

test('an unsolicited ready announce marks the extension available', async () => {
  const win = fakeWindow();
  const bridge = createCaptureBridge({ window: win });
  win.postMessage({ source: EXT_SOURCE, type: 'ready', version: '1.0.0' }, '*');
  await waitFor(() => bridge.available, 500, 'available');
  bridge.dispose();
});

test('requests are matched to responses by id, even out of order', async () => {
  const win = fakeWindow();
  const gates = {};
  fakeExtension(win, {
    status: async () => {
      await new Promise((r) => (gates.status = r));
      return { which: 'status' };
    },
    openDecks: () => ({ which: 'open' }),
  });
  const bridge = createCaptureBridge({ window: win });
  const s = bridge.status();
  const o = bridge.openDecks();
  assert.deepEqual(await o, { which: 'open' });
  await waitFor(() => gates.status, 500, 'status gate');
  gates.status();
  assert.deepEqual(await s, { which: 'status' });
  const ids = win.posted.filter((p) => p.data.source === PAGE_SOURCE && p.data.id).map((p) => p.data.id);
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  bridge.dispose();
});

test('error responses reject with the extension error code', async () => {
  const win = fakeWindow();
  fakeExtension(win, {
    deck: () => {
      throw Object.assign(new Error('deck A is still loading'), { code: 'DECK_NOT_READY' });
    },
  });
  const bridge = createCaptureBridge({ window: win });
  await assert.rejects(bridge.play('A'), (e) => e.code === 'DECK_NOT_READY' && /still loading/.test(e.message));
  bridge.dispose();
});

test('deck commands carry deck, cmd and args', async () => {
  const win = fakeWindow();
  const ext = fakeExtension(win, { deck: (m) => ({ echo: m }) });
  const bridge = createCaptureBridge({ window: win });
  const r = await bridge.load('B', 'dQw4w9WgXcQ', { startSeconds: 12, autoplay: false });
  assert.equal(r.echo.deck, 'B');
  assert.equal(r.echo.cmd, 'load');
  assert.deepEqual(r.echo.args, { videoId: 'dQw4w9WgXcQ', startSeconds: 12, autoplay: false });
  await bridge.setRate('A', 1.04, { preservesPitch: false });
  const rateMsg = ext.received.find((m) => m.cmd === 'rate');
  assert.deepEqual(rateMsg.args, { rate: 1.04, preservesPitch: false });
  await assert.rejects(bridge.deck('C', 'play'), (e) => e.code === 'UNKNOWN_DECK');
  bridge.dispose();
});

test('a request times out and a late response is ignored', async () => {
  const win = fakeWindow();
  let late;
  fakeExtension(win, {
    status: (m) => {
      late = m.id;
      return NO_REPLY;
    },
  });
  const bridge = createCaptureBridge({ window: win, timeouts: { status: 40 } });
  await assert.rejects(bridge.status(), (e) => e.code === 'TIMEOUT');
  // late answer: must not throw or resolve anything
  win.postMessage({ source: EXT_SOURCE, type: 'response', id: late, ok: true, result: 1 }, '*');
  await tick(10);
  bridge.dispose();
});

test('messages from other windows or with other source tags are ignored', async () => {
  const win = fakeWindow();
  const bridge = createCaptureBridge({ window: win });
  const states = [];
  bridge.on('deckState', (s) => states.push(s));
  win.deliverFrom({}, { source: EXT_SOURCE, type: 'ready', version: 'evil' });
  win.deliverFrom({}, { source: EXT_SOURCE, type: 'deckState', deck: 'A', position: 1 });
  win.postMessage({ source: 'someone-else', type: 'deckState', deck: 'A', position: 1 }, '*');
  win.postMessage({ source: EXT_SOURCE, type: 'deckState', deck: 'Z', position: 1 }, '*');
  await tick(10);
  assert.equal(bridge.available, false);
  assert.equal(states.length, 0);
  bridge.dispose();
});

test('events: deckState is stored and position is extrapolated with the local clock', async () => {
  const win = fakeWindow();
  let clock = 1000;
  const bridge = createCaptureBridge({ window: win, now: () => clock });
  const seen = [];
  bridge.on('deckState', (s) => seen.push(s));
  win.postMessage({ source: EXT_SOURCE, type: 'deckState', deck: 'A', position: 10, duration: 200, playing: true, rate: 1.05, ad: false, ended: false }, '*');
  await waitFor(() => seen.length === 1, 500, 'deckState');
  assert.equal(seen[0].receivedAt, 1000);
  assert.equal(seen[0].source, undefined);
  clock = 3000;
  assert.ok(Math.abs(bridge.position('A') - 12.1) < 1e-9);
  assert.equal(bridge.isStale('A', 1500), true);
  // paused / ad → no extrapolation
  win.postMessage({ source: EXT_SOURCE, type: 'deckState', deck: 'A', position: 20, duration: 200, playing: false, rate: 1 }, '*');
  await waitFor(() => seen.length === 2, 500, 'second state');
  clock = 9000;
  assert.equal(bridge.position('A'), 20);
  // never past the duration
  win.postMessage({ source: EXT_SOURCE, type: 'deckState', deck: 'B', position: 199, duration: 200, playing: true, rate: 1 }, '*');
  await waitFor(() => seen.length === 3, 500, 'third state');
  clock = 20000;
  assert.equal(bridge.position('B'), 200);
  assert.equal(bridge.position('A', 9000), 20);
  bridge.dispose();
});

test('events: deckError, captureNeeded, deckInvoked, deckReady and decksClosed reach listeners', async () => {
  const win = fakeWindow();
  const bridge = createCaptureBridge({ window: win });
  const got = [];
  for (const e of ['deckError', 'captureNeeded', 'deckInvoked', 'deckReady', 'decksClosed']) bridge.on(e, (p) => got.push([e, p]));
  win.postMessage({ source: EXT_SOURCE, type: 'deckState', deck: 'B', position: 3, playing: true }, '*');
  win.postMessage({ source: EXT_SOURCE, type: 'deckError', deck: 'A', code: 'ad_started', message: 'ad', fatal: false }, '*');
  win.postMessage({ source: EXT_SOURCE, type: 'captureNeeded', deck: 'B', tabId: 7, message: 'click' }, '*');
  win.postMessage({ source: EXT_SOURCE, type: 'deckInvoked', deck: 'B' }, '*');
  win.postMessage({ source: EXT_SOURCE, type: 'deckReady', deck: 'A' }, '*');
  win.postMessage({ source: EXT_SOURCE, type: 'decksClosed', decks: ['B'], reason: 'closed' }, '*');
  await waitFor(() => got.length === 5, 500, 'events');
  assert.deepEqual(got[0], ['deckError', { deck: 'A', code: 'ad_started', message: 'ad', fatal: false }]);
  assert.deepEqual(got[1], ['captureNeeded', { deck: 'B', tabId: 7, message: 'click' }]);
  assert.deepEqual(got[4], ['decksClosed', { decks: ['B'], reason: 'closed' }]);
  assert.equal(bridge.getState('B'), null, 'state cleared when the deck closes');
  bridge.dispose();
});

test('gone: in-flight requests fail and a disconnected event fires', async () => {
  const win = fakeWindow();
  const ext = fakeExtension(win, { captureDeck: () => NO_REPLY });
  const bridge = createCaptureBridge({ window: win });
  const events = [];
  bridge.on('disconnected', (e) => events.push(e));
  const p = bridge.captureDeck('A');
  await waitFor(() => ext.received.some((m) => m.type === 'captureDeck'), 500, 'request');
  ext.push({ type: 'gone' });
  await assert.rejects(p, (e) => e.code === 'EXTENSION_UNAVAILABLE');
  assert.deepEqual(events, [{ reason: 'gone' }]);
  assert.equal(bridge.available, false);
  await assert.rejects(bridge.status(), (e) => e.code === 'EXTENSION_NOT_FOUND');
  bridge.dispose();
});

test('getDeckStream: waits for the stream id, then calls getUserMedia with tab-capture constraints', async () => {
  const win = fakeWindow();
  const nav = fakeNavigator();
  let release;
  const ext = fakeExtension(win, {
    captureDeck: (m) =>
      new Promise((r) => {
        release = () => r({ streamId: `sid-${m.deck}`, deck: m.deck, via: 'gesture' });
      }),
  });
  const bridge = createCaptureBridge({ window: win, navigator: nav });
  const p = bridge.getDeckStream('A');
  await waitFor(() => release, 500, 'captureDeck');
  assert.equal(nav.calls.length, 0, 'no getUserMedia before the id arrives');
  const req = ext.received.find((m) => m.type === 'captureDeck');
  assert.equal(req.deck, 'A');
  assert.equal(req.focus, true);
  release();
  const stream = await p;
  assert.deepEqual(nav.calls[0], { audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: 'sid-A' } } });
  assert.deepEqual(nav.calls[0], tabAudioConstraints('sid-A'));
  assert.equal(nav.calls[0].video, undefined, 'audio only');

  const ended = [];
  bridge.on('streamEnded', (e) => ended.push(e));
  stream.track.fire('ended');
  assert.deepEqual(ended, [{ deck: 'A' }]);
  bridge.dispose();
});

test('getDeckStream: stops the previous stream and retries once with a fresh id', async () => {
  const win = fakeWindow();
  const nav = fakeNavigator();
  let n = 0;
  fakeExtension(win, { captureDeck: () => ({ streamId: `sid-${++n}` }) });
  const bridge = createCaptureBridge({ window: win, navigator: nav });
  const first = await bridge.getDeckStream('B');
  const nav2Fail = fakeNavigator({ failTimes: 1 });
  nav.mediaDevices.getUserMedia = nav2Fail.mediaDevices.getUserMedia;
  const second = await bridge.getDeckStream('B');
  assert.equal(first.track.stopped, true, 'old capture stopped before re-capturing');
  assert.equal(second.track.stopped, false);
  assert.deepEqual(nav2Fail.calls.map((c) => c.audio.mandatory.chromeMediaSourceId), ['sid-2', 'sid-3']);
  // decksClosed stops the live stream
  win.postMessage({ source: EXT_SOURCE, type: 'decksClosed', decks: ['B'] }, '*');
  await waitFor(() => second.track.stopped, 500, 'stream stopped');
  bridge.dispose();
});

test('getDeckStream: fails with GET_USER_MEDIA_FAILED after the retries', async () => {
  const win = fakeWindow();
  const nav = fakeNavigator({ failTimes: 5 });
  fakeExtension(win, { captureDeck: () => ({ streamId: 'x' }) });
  const bridge = createCaptureBridge({ window: win, navigator: nav });
  await assert.rejects(bridge.getDeckStream('A', { retries: 1 }), (e) => e.code === 'GET_USER_MEDIA_FAILED' && e.cause?.name === 'NotFoundError');
  assert.equal(nav.calls.length, 2);
  await assert.rejects(createCaptureBridge({ window: win, navigator: {} }).getDeckStream('A'), (e) => e.code === 'NO_MEDIA_DEVICES');
  bridge.dispose();
});

test('dispose: removes the listener and rejects pending requests', async () => {
  const win = fakeWindow();
  fakeExtension(win, { status: () => NO_REPLY });
  const before = win.listenerCount;
  const bridge = createCaptureBridge({ window: win });
  assert.equal(win.listenerCount, before + 1);
  const p = bridge.status();
  await waitFor(() => bridge.available, 2000, 'available'); // the request is in flight (not timing-dependent)
  await tick(5);
  bridge.dispose();
  await assert.rejects(p, (e) => e.code === 'DISPOSED');
  assert.equal(win.listenerCount, before);
});

test('dispose during the handshake: the pending request is rejected as DISPOSED, never posted', async () => {
  const win = fakeWindow();
  const bridge = createCaptureBridge({ window: win, timeouts: { handshake: 40 } });
  const p = bridge.status();
  bridge.dispose();
  await assert.rejects(p, (e) => e.code === 'DISPOSED');
});

test('load: the page waits longer than the extension does for a load (timeoutMs + 125 s at the service worker)', async () => {
  const win = fakeWindow();
  fakeExtension(win, { deck: () => NO_REPLY });
  const delays = [];
  const timers = {
    setTimeout: (fn, ms) => {
      delays.push(ms);
      return setTimeout(fn, 1e6);
    },
    clearTimeout,
    setInterval,
    clearInterval,
  };
  const bridge = createCaptureBridge({ window: win, timers });
  await bridge.detect({ timeoutMs: 500 });
  delays.length = 0;
  bridge.load('A', 'dQw4w9WgXcQ', { timeoutMs: 60000 }).catch(() => {});
  bridge.load('B', 'dQw4w9WgXcQ').catch(() => {});
  await tick(5);
  const sw = (ms) => protocol.timeoutFor({ type: 'deck', cmd: 'load', args: { timeoutMs: ms } });
  assert.ok(delays[0] > sw(60000), `page ${delays[0]} ms > service worker ${sw(60000)} ms`);
  assert.ok(delays[1] > sw(20000) && delays[1] >= 150000, `default load: page ${delays[1]} ms`);
  bridge.dispose();
});

test('load: when the page gives up on a load it asks the deck to stay paused', async () => {
  const win = fakeWindow();
  const ext = fakeExtension(win, { deck: (m) => (m.cmd === 'load' ? NO_REPLY : { ok: true }) });
  const bridge = createCaptureBridge({ window: win });
  await assert.rejects(bridge.deck('A', 'load', { videoId: 'dQw4w9WgXcQ' }, { timeoutMs: 30 }), (e) => e.code === 'TIMEOUT');
  await waitFor(() => ext.received.find((m) => m.type === 'deck' && m.cmd === 'pause' && m.deck === 'A'), 500, 'pause after timeout');
  bridge.dispose();
});

test('getDeckStream: concurrent calls for one deck share a single capture (no leaked stream)', async () => {
  const win = fakeWindow();
  const nav = fakeNavigator();
  let n = 0;
  const ext = fakeExtension(win, { captureDeck: () => ({ streamId: `sid-${++n}` }) });
  const bridge = createCaptureBridge({ window: win, navigator: nav });
  const [a, b] = await Promise.all([bridge.getDeckStream('A'), bridge.getDeckStream('A')]);
  assert.equal(a, b);
  assert.equal(ext.received.filter((m) => m.type === 'captureDeck').length, 1);
  assert.equal(nav.calls.length, 1);
  assert.equal(a.track.stopped, false);
  bridge.dispose();
  assert.equal(a.track.stopped, true);
});

test('deckError navigated_away stops that deck\'s capture and emits streamEnded', async () => {
  const win = fakeWindow();
  const nav = fakeNavigator();
  fakeExtension(win, { captureDeck: () => ({ streamId: 'sid' }) });
  const bridge = createCaptureBridge({ window: win, navigator: nav });
  const stream = await bridge.getDeckStream('B');
  const ended = [];
  const errors = [];
  bridge.on('streamEnded', (e) => ended.push(e));
  bridge.on('deckError', (e) => errors.push(e));
  win.postMessage({ source: EXT_SOURCE, type: 'deckError', deck: 'B', code: 'navigated_away', message: 'left', fatal: true }, '*');
  await waitFor(() => errors.length, 500, 'deckError');
  assert.equal(stream.track.stopped, true);
  assert.deepEqual(ended, [{ deck: 'B', reason: 'navigated_away' }]);
  assert.equal(errors[0].code, 'navigated_away');
  // other deck errors leave the stream alone
  const s2 = await bridge.getDeckStream('A');
  win.postMessage({ source: EXT_SOURCE, type: 'deckError', deck: 'A', code: 'ad_started', message: 'ad', fatal: false }, '*');
  await waitFor(() => errors.length === 2, 500, 'second deckError');
  assert.equal(s2.track.stopped, false);
  bridge.dispose();
});
test('reloadExtension: resolves { ok: true } when the extension accepts', async () => {
  const win = fakeWindow();
  const ext = fakeExtension(win, { reloadExtension: () => ({ reloading: true }) });
  const bridge = createCaptureBridge({ window: win });
  assert.deepEqual(await bridge.reloadExtension(), { ok: true });
  assert.ok(ext.received.some((m) => m.type === 'reloadExtension'));
  bridge.dispose();
});

test('reloadExtension: resolves { ok: false } (never throws) when missing, refused, silent or disposed', async () => {
  // no extension
  const none = createCaptureBridge({ window: fakeWindow(), timeouts: { handshake: 40 } });
  assert.deepEqual(await none.reloadExtension(), { ok: false });
  none.dispose();
  // not paired
  const w1 = fakeWindow();
  fakeExtension(w1, {
    reloadExtension: () => {
      throw Object.assign(new Error('belongs to another page'), { code: 'NOT_PAIRED' });
    },
  });
  const refused = createCaptureBridge({ window: w1 });
  assert.deepEqual(await refused.reloadExtension(), { ok: false });
  refused.dispose();
  // no answer
  const w2 = fakeWindow();
  fakeExtension(w2, { reloadExtension: () => NO_REPLY });
  const silent = createCaptureBridge({ window: w2, timeouts: { reloadExtension: 50 } });
  assert.deepEqual(await silent.reloadExtension(), { ok: false });
  silent.dispose();
  // disposed bridge
  const w3 = fakeWindow();
  fakeExtension(w3, { reloadExtension: () => ({}) });
  const gone = createCaptureBridge({ window: w3 });
  gone.dispose();
  assert.deepEqual(await gone.reloadExtension(), { ok: false });
});
