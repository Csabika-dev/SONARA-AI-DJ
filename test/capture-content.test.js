// Content scripts in vm contexts: page-bridge.js with the real captureBridge client, and deck-relay.js + the
// MAIN-world deck-agent.js driving a fake YouTube Music player.
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createCaptureBridge } from '../src/providers/captureBridge.js';
import { fakeWindow, portPair, loadScripts, trackedTimers as makeTimers, waitFor, tick } from './capture-fakes.js';

// Every script's timers are stopped after each test, even when an assertion fails mid-test.
const live = [];
function trackedTimers() {
  const t = makeTimers();
  live.push(t);
  return t;
}
afterEach(() => {
  for (const t of live.splice(0)) t.clearAll();
});

function fakeRuntime(url) {
  const ports = [];
  const runtime = {
    id: 'sonara-ext',
    lastError: undefined,
    connect({ name }) {
      if (!runtime.id) throw new Error('Extension context invalidated.');
      const pair = portPair(name, { url });
      ports.push(pair.a); // the "service worker" side
      return pair.b;
    },
  };
  return { runtime, ports };
}

// ------------------------------------------------------------------------------------------------ page bridge
function startPageBridge() {
  const win = fakeWindow('http://localhost:4870');
  const timers = trackedTimers();
  const { runtime, ports } = fakeRuntime('http://localhost:4870/');
  loadScripts(['lib/protocol.js', 'page-bridge.js'], { window: win, location: win.location, chrome: { runtime }, ...timers });
  return { win, timers, runtime, ports };
}

test('page bridge: announces ready, connects only after hello, and relays requests/responses/events', async () => {
  const { win, timers, ports } = startPageBridge();
  await tick(5);
  assert.ok(win.posted.some((p) => p.data.source === 'sonara-ext' && p.data.type === 'ready'), 'announces on load');
  assert.equal(ports.length, 0, 'no service-worker connection before the page says hello');

  const bridge = createCaptureBridge({ window: win });
  live.push({ clearAll: () => bridge.dispose() });
  assert.deepEqual(await bridge.detect({ timeoutMs: 500 }), { version: '1.0.0' });
  assert.equal(ports.length, 1);
  const sw = ports[0];
  assert.equal(sw.name, 'sonara-page');

  const got = [];
  sw.onMessage.addListener((m) => got.push(m));
  const p = bridge.openDecks();
  await waitFor(() => got.find((m) => m.type === 'openDecks'), 1000, 'openDecks at the service worker');
  const msg = got.find((m) => m.type === 'openDecks');
  assert.equal(msg.source, undefined, 'transport tag stripped');
  sw.postMessage({ type: 'response', id: msg.id, ok: true, result: { decks: { A: { open: true } } } });
  assert.deepEqual(await p, { decks: { A: { open: true } } });

  const states = [];
  bridge.on('deckState', (s) => states.push(s));
  sw.postMessage({ type: 'deckState', deck: 'B', position: 7, playing: true });
  await waitFor(() => states.length, 1000, 'deckState at the page');
  assert.equal(states[0].deck, 'B');

  // unknown message types from the page are not forwarded
  win.postMessage({ source: 'sonara-page', id: 'x1', type: 'evalSomething' }, '*');
  await tick(20);
  assert.equal(got.filter((m) => m.type === 'evalSomething').length, 0);

  bridge.dispose();
  timers.clearAll();
});

test('page bridge: service-worker restart fails in-flight requests, reconnects and re-announces', async () => {
  const { win, timers, ports, runtime } = startPageBridge();
  const bridge = createCaptureBridge({ window: win });
  live.push({ clearAll: () => bridge.dispose() });
  await bridge.detect({ timeoutMs: 500 });
  await waitFor(() => ports.length === 1, 1000, 'connected after hello');
  const got = [];
  ports[0].onMessage.addListener((m) => got.push(m));
  const ready = [];
  bridge.on('ready', (e) => ready.push(e));
  const p = bridge.captureDeck('A');
  await waitFor(() => got.find((m) => m.type === 'captureDeck'), 1000, 'captureDeck forwarded');
  ports[0].disconnect();
  await assert.rejects(p, (e) => e.code === 'EXTENSION_RESTARTED');
  await waitFor(() => ports.length === 2, 2000, 'reconnected');
  await waitFor(() => ready.some((r) => r.reconnected), 1000, 'ready(reconnected)');

  // extension removed / reloaded: page gets "gone"
  const disc = [];
  bridge.on('disconnected', (e) => disc.push(e));
  runtime.id = undefined;
  ports[1].disconnect();
  await waitFor(() => disc.length, 1000, 'disconnected');
  assert.equal(bridge.available, false);
  bridge.dispose();
  timers.clearAll();
});

// ------------------------------------------------------------------------------------------------ deck agent + relay
function fakeYouTubeMusic() {
  const listeners = {};
  const video = {
    paused: true,
    currentTime: 0,
    duration: NaN,
    playbackRate: 1,
    preservesPitch: true,
    readyState: 0,
    muted: false,
    addEventListener(t, f) {
      (listeners[t] ||= new Set()).add(f);
    },
    removeEventListener(t, f) {
      listeners[t]?.delete(f);
    },
    emit(t) {
      for (const f of listeners[t] || []) f();
    },
    play() {
      this.paused = false;
      player.state = 1;
      return Promise.resolve();
    },
    pause() {
      this.paused = true;
      player.state = 2;
    },
  };
  const classes = new Set();
  const player = {
    videoId: null,
    state: -1,
    volume: 40,
    muted: true,
    ytRate: 1,
    loads: [],
    response: null,
    unavailable: new Set(),
    classList: { contains: (c) => classes.has(c) },
    classes,
    querySelector: (sel) => (sel === 'video' ? video : null),
    getVideoData: () => ({ video_id: player.videoId, title: `Title ${player.videoId}`, author: 'Artist' }),
    getPlayerState: () => player.state,
    getCurrentTime: () => video.currentTime,
    getDuration: () => video.duration,
    loadVideoById({ videoId, startSeconds }) {
      player.loads.push({ videoId, startSeconds });
      setTimeout(() => {
        player.videoId = videoId;
        if (player.unavailable.has(videoId)) {
          player.state = -1;
          video.paused = true;
          player.response = { playabilityStatus: { status: 'UNPLAYABLE', reason: 'Video unavailable' }, videoDetails: { videoId } };
          return;
        }
        player.response = { playabilityStatus: { status: 'OK' }, videoDetails: { videoId } };
        video.currentTime = startSeconds;
        video.duration = 180;
        video.readyState = 4;
        video.playbackRate = 1; // YouTube resets the rate on new media
        video.paused = false;
        player.state = 1;
        video.emit('playing');
      }, 120);
    },
    playVideo() {
      video.play();
    },
    pauseVideo() {
      video.pause();
    },
    seekTo(s) {
      video.currentTime = s;
      setTimeout(() => video.emit('seeked'), 10);
    },
    isMuted: () => player.muted,
    unMute() {
      player.muted = false;
    },
    mute() {
      player.muted = true;
    },
    getVolume: () => player.volume,
    setVolume(v) {
      player.volume = v;
    },
    getAvailablePlaybackRates: () => [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2],
    setPlaybackRate(r) {
      player.ytRate = r;
    },
    getPlayerResponse: () => player.response,
  };
  const document = {
    title: 'YouTube Music',
    getElementById: (id) => (id === 'movie_player' ? player : null),
    querySelector: (sel) => (sel === 'video' ? video : null),
    dispatchEvent: () => true,
  };
  return { player, video, document };
}

function startDeckTab({ storedHint = null } = {}) {
  const win = fakeWindow('https://music.youtube.com');
  const timers = trackedTimers();
  const yt = fakeYouTubeMusic();
  const common = { window: win, location: win.location, document: yt.document, ...timers };
  // MAIN world: agent (no chrome.*)
  loadScripts(['lib/protocol.js', 'lib/deckMachine.js', 'deck-agent.js'], {
    ...common,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
    MouseEvent: class MouseEvent {
      constructor(type) {
        this.type = type;
      }
    },
  });
  // isolated world: relay
  const store = new Map(storedHint ? [['sonara.deck', storedHint]] : []);
  const sessionStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const { runtime, ports } = fakeRuntime('https://music.youtube.com/');
  loadScripts(['lib/protocol.js', 'deck-relay.js'], { ...common, chrome: { runtime }, sessionStorage });
  const sw = ports[0];
  const got = [];
  sw.onMessage.addListener((m) => got.push(m));
  let n = 0;
  const cmd = async (name, args, ms = 3000) => {
    const id = `s${++n}`;
    sw.postMessage({ type: 'cmd', id, cmd: name, args });
    return waitFor(() => got.find((m) => m.type === 'result' && m.id === id), ms, `result of ${name}`);
  };
  return { win, timers, yt, sw, got, cmd, store, runtime };
}

test('deck relay: says hello; an unassigned tab stays dormant (no reports, no title change)', async () => {
  const t = startDeckTab({ storedHint: 'A' });
  await waitFor(() => t.got.find((m) => m.type === 'hello'), 1000, 'hello');
  assert.equal(t.got.find((m) => m.type === 'hello').deckHint, undefined, 'no tab-supplied deck hint');
  assert.equal(t.store.has('sonara.deck'), false, 'leftover sessionStorage hint removed');
  await tick(250);
  assert.equal(t.got.filter((m) => m.type === 'state').length, 0);
  assert.equal(t.yt.document.title, 'YouTube Music');
  t.timers.clearAll();
});

test('deck agent: assigned deck reports state ~10/s, titles the tab, loads/plays/rates/pauses the player', async () => {
  const t = startDeckTab();
  await waitFor(() => t.got.find((m) => m.type === 'hello'), 1000, 'hello');
  t.sw.postMessage({ type: 'assign', deck: 'A' });
  await waitFor(() => t.got.find((m) => m.type === 'state'), 1000, 'first state');
  assert.equal(t.store.has('sonara.deck'), false, 'no deck hint in sessionStorage (the registry decides)');
  assert.match(t.yt.document.title, /^SONARA Deck A · YouTube Music$/);

  // load waits until the right video plays, and makes sure YouTube is audible at full volume
  const load = await t.cmd('load', { videoId: 'dQw4w9WgXcQ', startSeconds: 10 });
  assert.equal(load.ok, true, JSON.stringify(load.error));
  assert.equal(load.result.videoId, 'dQw4w9WgXcQ');
  assert.equal(load.result.deck, 'A');
  assert.ok(load.result.position >= 10);
  assert.equal(t.yt.player.muted, false);
  assert.equal(t.yt.player.volume, 100);

  // state reports at ~10 Hz
  const before = t.got.filter((m) => m.type === 'state').length;
  await tick(500);
  const after = t.got.filter((m) => m.type === 'state').length;
  assert.ok(after - before >= 3 && after - before <= 8, `~5 reports in 500 ms, got ${after - before}`);
  const last = t.got.filter((m) => m.type === 'state').at(-1).state;
  for (const k of ['deck', 'videoId', 'position', 'duration', 'playing', 'ad', 'rate']) assert.ok(k in last, k);
  assert.equal(last.playing, true);

  // rate 2× without pitch correction (pre-listen), re-applied when YouTube resets it
  const r = await t.cmd('rate', { rate: 2, preservesPitch: false });
  assert.equal(r.ok, true);
  assert.equal(t.yt.video.playbackRate, 2);
  assert.equal(t.yt.video.preservesPitch, false);
  assert.equal(t.yt.player.ytRate, 2, 'YouTube player told too when it supports the value');
  t.yt.video.playbackRate = 1;
  t.yt.video.emit('ratechange');
  await waitFor(() => t.yt.video.playbackRate === 2, 1000, 'rate re-applied');
  // fine nudges go to the element only
  await t.cmd('rate', { rate: 1.03 });
  assert.equal(t.yt.video.playbackRate, 1.03);
  assert.equal(t.yt.video.preservesPitch, true);

  const s = await t.cmd('seek', { seconds: 42 });
  assert.equal(s.ok, true);
  assert.equal(t.yt.video.currentTime, 42);

  const pz = await t.cmd('pause');
  assert.equal(pz.ok, true);
  assert.equal(t.yt.video.paused, true);
  await tick(250);
  assert.equal(t.yt.video.paused, true, 'an explicit pause is not auto-resumed');
  const pl = await t.cmd('play');
  assert.equal(pl.ok, true);
  assert.equal(t.yt.video.paused, false);

  const m = await t.cmd('mute', { muted: true });
  assert.equal(m.ok, true);
  assert.equal(t.yt.player.muted, true);
  t.timers.clearAll();
});

test('deck agent: ads are reported; the end of a track pauses instead of letting YouTube Music autoplay', async () => {
  const t = startDeckTab();
  t.sw.postMessage({ type: 'assign', deck: 'B' });
  const load = await t.cmd('load', { videoId: 'dQw4w9WgXcQ' });
  assert.equal(load.ok, true);

  t.yt.player.classes.add('ad-showing');
  const ad = await waitFor(() => t.got.find((m) => m.type === 'event' && m.code === 'ad_started'), 1000, 'ad_started');
  assert.equal(ad.fatal, false);
  await waitFor(() => t.got.filter((m) => m.type === 'state').at(-1).state.ad === true, 1000, 'state.ad');
  t.yt.player.classes.delete('ad-showing');
  await waitFor(() => t.got.find((m) => m.type === 'event' && m.code === 'ad_ended'), 1000, 'ad_ended');

  t.yt.video.currentTime = 179.9;
  await waitFor(() => t.yt.video.paused, 1000, 'paused at the end');
  await waitFor(() => t.got.filter((m) => m.type === 'state').at(-1).state.ended === true, 1000, 'state.ended');

  // YouTube Music switches to another video by itself → paused and reported
  t.yt.player.videoId = 'zzzzzzzzzzz';
  t.yt.video.currentTime = 0;
  t.yt.video.paused = false;
  await waitFor(() => t.got.find((m) => m.type === 'event' && m.code === 'unexpected_video'), 1000, 'unexpected_video');
  await waitFor(() => t.yt.video.paused, 1000, 'foreign video paused');
  t.timers.clearAll();
});

test('deck agent: an unavailable video rejects the load with UNAVAILABLE; bad commands are refused', async () => {
  const t = startDeckTab();
  t.sw.postMessage({ type: 'assign', deck: 'A' });
  t.yt.player.unavailable.add('xxxxxxxxxxx');
  const res = await t.cmd('load', { videoId: 'xxxxxxxxxxx' });
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'UNAVAILABLE');
  assert.match(res.error.message, /Video unavailable/);
  assert.ok(t.got.find((m) => m.type === 'event' && m.code === 'unavailable' && m.fatal === true));
  const bad = await t.cmd('rate', { rate: 50 });
  assert.equal(bad.error.code, 'BAD_REQUEST');
  const bad2 = await t.cmd('load', { videoId: 'nope' });
  assert.equal(bad2.error.code, 'BAD_REQUEST');
  t.timers.clearAll();
});

test('deck agent: a newer load supersedes a pending one', async () => {
  const t = startDeckTab();
  t.sw.postMessage({ type: 'assign', deck: 'A' });
  await waitFor(() => t.got.find((m) => m.type === 'state'), 1000, 'assigned');
  t.sw.postMessage({ type: 'cmd', id: 'first', cmd: 'load', args: { videoId: 'aaaaaaaaaaa' } });
  await tick(20);
  const second = await t.cmd('load', { videoId: 'bbbbbbbbbbb' });
  const first = t.got.find((m) => m.type === 'result' && m.id === 'first');
  assert.equal(first.error.code, 'SUPERSEDED');
  assert.equal(second.ok, true);
  assert.equal(second.result.videoId, 'bbbbbbbbbbb');
  t.timers.clearAll();
});

test('deck agent: unassign stops reports and restores the title', async () => {
  const t = startDeckTab();
  t.sw.postMessage({ type: 'assign', deck: 'B' });
  await waitFor(() => t.yt.document.title.startsWith('SONARA Deck B'), 1000, 'title');
  t.sw.postMessage({ type: 'unassign' });
  await tick(50);
  const n = t.got.filter((m) => m.type === 'state').length;
  await tick(300);
  assert.equal(t.got.filter((m) => m.type === 'state').length, n);
  assert.equal(t.yt.document.title, 'YouTube Music');
  assert.equal(t.store.has('sonara.deck'), false);
  t.timers.clearAll();
});

test('deck relay: after an extension reload the orphaned deck pauses and keeps its "SONARA Deck" title', async () => {
  const t = startDeckTab();
  t.sw.postMessage({ type: 'assign', deck: 'A' });
  const load = await t.cmd('load', { videoId: 'dQw4w9WgXcQ' });
  assert.equal(load.ok, true);
  assert.equal(t.yt.video.paused, false);
  // extension reloaded: the port drops and reconnecting throws "Extension context invalidated"
  t.runtime.id = undefined;
  t.sw.disconnect();
  await waitFor(() => t.yt.video.paused, 2000, 'orphaned deck paused');
  assert.match(t.yt.document.title, /^SONARA Deck A · /, 'title kept so the new extension instance finds the tab');
  const n = t.got.filter((m) => m.type === 'state').length;
  await tick(300);
  assert.equal(t.got.filter((m) => m.type === 'state').length, n, 'no more reports');
  assert.equal(t.yt.video.paused, true, 'not resumed by the machine');
  t.timers.clearAll();
});

test('deck agent: play at the end of a track fails with ENDED, not AUTOPLAY_BLOCKED', async () => {
  const t = startDeckTab();
  t.sw.postMessage({ type: 'assign', deck: 'B' });
  const load = await t.cmd('load', { videoId: 'dQw4w9WgXcQ' });
  assert.equal(load.ok, true);
  t.yt.video.currentTime = 179.9;
  await waitFor(() => t.yt.video.paused, 1000, 'paused at the end');
  const pl = await t.cmd('play');
  assert.equal(pl.ok, false);
  assert.equal(pl.error.code, 'ENDED');
  t.timers.clearAll();
});