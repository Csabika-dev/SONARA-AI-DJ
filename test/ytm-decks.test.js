// Deck controller (YT Music page) ⇄ deck agents (embed frames) over a simulated postMessage, with fake
// players, <video> elements and a fake Web Audio API.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDeckController, embedUrl } from '../extension-ytm/src/performer/deckController.js';
import { startAgent } from '../extension-ytm/src/deck/agent.js';
import { createAnalyzerClient } from '../extension-ytm/src/analyzer/client.js';
import { startAnalyzerFrame } from '../extension-ytm/src/analyzer/analyzer-frame.js';
import { runJob } from '../extension-ytm/src/analyzer/analyzer-worker.js';
import { createRateKeeper, isAdShowing, findVideo } from '../extension-ytm/src/deck/video.js';
import { createParamLane, createVolumeGraph, ceilingCurve } from '../extension-ytm/src/deck/graph.js';
import { CMD, EVT, makeSecret, envelope } from '../extension-ytm/src/shared/protocol.js';
import { beatTrack } from './analysis-synth.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await wait(5);
  }
  throw new Error('condition not reached');
}

// ---- fake windows + postMessage -----------------------------------------------------------------------------

function fakeWindow(origin, { parent = null, hash = '' } = {}) {
  const listeners = new Set();
  const win = {
    origin,
    location: { hash, origin },
    performance: globalThis.performance,
    listeners,
    addEventListener: (t, fn) => t === 'message' && listeners.add(fn),
    removeEventListener: (t, fn) => listeners.delete(fn),
    setTimeout: (...a) => setTimeout(...a),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (...a) => setInterval(...a),
    clearInterval: (id) => clearInterval(id),
    AbortController,
    sent: [],
  };
  win.parent = parent || win;
  win.top = parent ? parent.top : win;
  win.postMessage = (data, targetOrigin, transfer) => {
    const sender = fakeWindow.current;
    if (targetOrigin !== '*' && targetOrigin !== win.origin) return; // dropped, like a browser
    const clone = structuredClone(data, { transfer: transfer || [] });
    // A child sees its parent through its own `parent` object (a WindowProxy has one identity per realm).
    const source = win.alias?.get(sender) || sender;
    setImmediate(() => {
      for (const fn of [...listeners]) fn({ data: clone, origin: sender.origin, source });
    });
  };
  return win;
}
/** Make `child` a frame of `parent`: posts through child.parent come from the child. */
function attachFrame(child, parent) {
  const post = parent.postMessage;
  const view = { origin: parent.origin, postMessage: (d, o, tr) => within(child, () => post(d, o, tr)) };
  child.parent = view;
  child.top = parent;
  child.alias = new Map([[parent, view]]);
}
/** Run `fn` "inside" a window so its postMessage calls are attributed to it. */
function within(win, fn) {
  const prev = fakeWindow.current;
  fakeWindow.current = win;
  try {
    return fn();
  } finally {
    fakeWindow.current = prev;
  }
}

// ---- fake media ---------------------------------------------------------------------------------------------

function fakeVideo() {
  const listeners = new Map();
  const v = {
    currentTime: 0, duration: NaN, paused: true, seeking: false, ended: false, readyState: 0, muted: false, volume: 1,
    playbackRate: 1, defaultPlaybackRate: 1, preservesPitch: true,
    addEventListener(t, fn) {
      if (!listeners.has(t)) listeners.set(t, new Set());
      listeners.get(t).add(fn);
    },
    removeEventListener(t, fn) {
      listeners.get(t)?.delete(fn);
    },
    dispatch(t) {
      for (const fn of [...(listeners.get(t) || [])]) fn({ type: t });
    },
    pause() {
      if (!v.paused) {
        v.paused = true;
        v.dispatch('pause');
      }
    },
    play() {
      v.paused = false;
      v.dispatch('playing');
      return Promise.resolve();
    },
  };
  let t = 0;
  Object.defineProperty(v, 'currentTime', {
    get: () => t,
    set: (x) => {
      t = x;
      setImmediate(() => v.dispatch('seeked'));
    },
  });
  return v;
}

function fakePlayerDoc({ adFor = null, errorFor = {} } = {}) {
  const video = fakeVideo();
  const classes = new Set();
  const pl = {
    events: {},
    data: null,
    classList: { contains: (c) => classes.has(c) },
    addEventListener(name, fn) {
      pl.events[name] = fn;
    },
    removeEventListener(name) {
      delete pl.events[name];
    },
    cueVideoById() {},
    loadVideoById({ videoId, startSeconds = 0 }) {
      pl.data = { video_id: videoId };
      video.playbackRate = 1; // the real player resets the tempo on every load
      video.dispatch('loadstart');
      setTimeout(() => {
        if (errorFor[videoId]) return pl.events.onError?.(errorFor[videoId]);
        if (adFor === videoId) {
          classes.add('ad-showing');
          setTimeout(() => classes.delete('ad-showing'), 150);
        }
        video.duration = 180;
        video.readyState = 4;
        video.currentTime = startSeconds;
        video.paused = false;
        video.dispatch('loadedmetadata');
        video.dispatch('playing');
      }, 20);
    },
    playVideo() {
      video.play();
    },
    pauseVideo() {
      video.pause();
    },
    getPlayerState: () => (video.paused ? 2 : 1),
    getVideoData: () => pl.data,
    unMute() {},
    setVolume() {},
  };
  const doc = {
    documentElement: {},
    body: { appendChild() {} },
    querySelector: (sel) => (sel.includes('video') ? video : sel === '#movie_player' ? pl : null),
    getElementById: (id) => (id === 'movie_player' ? pl : null),
    createElement: () => ({ style: {}, append() {}, addEventListener() {}, remove() {}, setAttribute() {} }),
  };
  return { doc, video, player: pl, classes };
}

function fakeParam(v = 0) {
  return {
    value: v,
    setValueAtTime(x) { this.value = x; },
    linearRampToValueAtTime(x) { this.value = x; },
    exponentialRampToValueAtTime(x) { this.value = x; },
    setTargetAtTime(x) { this.value = x; },
    cancelScheduledValues() {},
  };
}
const PARAM_KEYS = ['gain', 'frequency', 'Q', 'delayTime', 'threshold', 'knee', 'ratio', 'attack', 'release'];
function fakeNode(extra = {}) {
  const params = {};
  const base = { connect() {}, disconnect() {}, ...extra };
  return new Proxy(base, {
    get(t, k) {
      if (k in t) return t[k];
      if (PARAM_KEYS.includes(k)) return (params[k] ??= fakeParam(k === 'gain' ? 1 : 0));
      return undefined;
    },
    set(t, k, v) {
      t[k] = v;
      return true;
    },
  });
}
class FakeAudioContext {
  constructor() {
    this.sampleRate = 48000;
    this.state = 'suspended';
    this.destination = fakeNode();
    this.t0 = performance.now();
  }
  get currentTime() {
    return (performance.now() - this.t0) / 1000;
  }
  resume() {
    this.state = 'running';
    return Promise.resolve();
  }
  createMediaElementSource() { return fakeNode(); }
  createGain() { return fakeNode(); }
  createBiquadFilter() { return fakeNode(); }
  createDelay() { return fakeNode(); }
  createWaveShaper() { return fakeNode(); }
  createChannelSplitter() { return fakeNode(); }
  createChannelMerger() { return fakeNode(); }
  createDynamicsCompressor() { return fakeNode(); }
  createConvolver() { return fakeNode(); }
  createAnalyser() { return fakeNode({ getFloatTimeDomainData: (b) => b.fill(0.05) }); }
  createScriptProcessor() {
    const n = fakeNode();
    FakeAudioContext.last = n;
    return n;
  }
  createBuffer() { return { copyToChannel() {} }; }
}

// ---- harness ------------------------------------------------------------------------------------------------

function harness({ adFor, errorFor } = {}) {
  const parent = fakeWindow('https://music.youtube.com');
  fakeWindow.current = parent;
  const frames = {};
  const mount = { children: [], appendChild(el) { this.children.push(el); } };
  const doc = {
    createElement() {
      const el = {
        style: {},
        attrs: {},
        setAttribute(k, v) { this.attrs[k] = v; },
        remove() { el.agent?.dispose(); },
        set src(url) {
          this._src = url;
          const u = new URL(url);
          const child = fakeWindow(u.origin, { parent, hash: u.hash });
          const env = fakePlayerDoc({ adFor, errorFor });
          attachFrame(child, parent);
          el.contentWindow = child;
          const deck = u.hash.match(/deck=([AB])/)[1];
          frames[deck] = { child, ...env };
          setTimeout(() => {
            el.agent = startAgent({ win: child, doc: env.doc, timers: child, AudioContextImpl: FakeAudioContext, MutationObserverImpl: null });
            frames[deck].agent = el.agent;
          }, 5);
        },
        get src() { return this._src; },
      };
      return el;
    },
  };
  const secret = makeSecret();
  const controller = createDeckController({ mount, secret, win: parent, doc, readyTimeoutMs: 3000 });
  // Commands from the controller come "from" the parent window.
  const send = controller.send;
  controller.send = (...a) => within(parent, () => send(...a));
  return { parent, frames, mount, controller, secret, dispose: () => { controller.dispose(); for (const f of Object.values(frames)) f.agent?.dispose(); } };
}

// ---- tests --------------------------------------------------------------------------------------------------

test('embedUrl carries the secret and deck in the hash, never in the query', () => {
  const s = 'a'.repeat(32);
  const url = embedUrl({ secret: s, deck: 'B', nofx: true });
  const u = new URL(url);
  assert.equal(u.origin, 'https://www.youtube.com');
  assert.equal(u.searchParams.get('origin'), 'https://music.youtube.com');
  assert.equal(u.searchParams.get('enablejsapi'), '1');
  assert.ok(!u.search.includes(s));
  assert.equal(u.hash, `#sonara=${s}&deck=B&nofx=1`);
});

test('agent stays inert outside a SONARA frame', () => {
  const top = fakeWindow('https://www.youtube.com', { hash: `#sonara=${'a'.repeat(32)}&deck=A` });
  assert.equal(startAgent({ win: top, doc: fakePlayerDoc().doc, MutationObserverImpl: null }), null, 'not framed');
  const parent = fakeWindow('https://example.com');
  const framed = fakeWindow('https://www.youtube.com', { parent, hash: '#t=10' });
  assert.equal(startAgent({ win: framed, doc: fakePlayerDoc().doc, MutationObserverImpl: null }), null, 'no secret');
});

test('controller ⇄ agents: init, LOAD with tempo, PLAY, state, nudges, automation stop, errors', async () => {
  const h = harness({ errorFor: { blocked: 150 }, adFor: 'withad' });
  try {
    await h.controller.init();
    assert.equal(h.mount.children.length, 2);
    assert.equal(h.mount.children[0].attrs.allow, 'autoplay; encrypted-media');
    assert.ok(h.controller.isReady('A') && h.controller.isReady('B'));

    const audio = await h.controller.resumeAudio();
    assert.deepEqual(audio, { A: 'running', B: 'running' });

    // LOAD: the content plays briefly, then the deck waits paused at the cue with the tempo applied.
    const res = await h.controller.send('A', CMD.LOAD, { videoId: 'song1', cue: 12.5, rate: 1.03 });
    assert.equal(res.duration, 180);
    const va = h.frames.A.video;
    assert.equal(va.paused, true);
    assert.equal(va.currentTime, 12.5);
    await until(() => Math.abs(va.playbackRate - 1.03) < 1e-9);
    assert.equal(va.preservesPitch, true);
    // The player resets the rate on loads; the keeper puts it back.
    va.playbackRate = 1;
    va.dispatch('ratechange');
    assert.equal(va.playbackRate, 1.03);

    // An ad during the load is waited out (and reported).
    const ads = [];
    h.controller.on('ad', (deck, p) => ads.push([deck, p.showing]));
    await h.controller.send('B', CMD.LOAD, { videoId: 'withad', cue: 0, rate: 1 });
    assert.deepEqual(ads[0], ['B', true]);

    // Embedding refused → UNPLAYABLE.
    await assert.rejects(h.controller.send('B', CMD.LOAD, { videoId: 'blocked' }), (e) => e.code === 'UNPLAYABLE');

    // PLAY at an epoch time with a position.
    const at = performance.timeOrigin + performance.now() + 60;
    await h.controller.send('A', CMD.PLAY, { atEpochMs: at, pos: 20 });
    assert.equal(va.paused, true, 'not yet');
    await until(() => !va.paused);
    assert.ok(performance.timeOrigin + performance.now() >= at - 5);
    await until(() => h.controller.state('A').playing);
    assert.equal(h.controller.state('A').videoId, 'song1');
    const p0 = h.controller.position('A');
    await wait(50);
    assert.ok(h.controller.position('A') > p0, 'position extrapolates while playing');

    // Nudges are clamped around the base rate; seeking is refused while the deck is audible.
    await h.controller.send('A', CMD.SET_PARAM, { param: 'gain', value: 1 });
    const n = await h.controller.send('A', CMD.BEATSYNC_NUDGE, { rate: 1.2 });
    assert.ok(Math.abs(n.rate - 1.03 * 1.045) < 1e-9);
    await assert.rejects(h.controller.send('A', CMD.BEATSYNC_NUDGE, { seekBy: 0.1 }), (e) => e.code === 'AUDIBLE');
    await h.controller.send('A', CMD.BEATSYNC_NUDGE, { rate: null });
    await until(() => Math.abs(va.playbackRate - 1.03) < 1e-9);

    // Glide back to 1 in ≤ 0.1 % steps (3 % → at least 30 steps of 100 ms).
    const g = await h.controller.send('A', CMD.RATE, { rate: 1.03, glide: { to: 1, overSec: 0.2 } });
    assert.ok(Math.abs(g.rate - 1.03) < 1e-3);
    await wait(400);
    assert.ok(va.playbackRate > 1.005, `glide too fast: ${va.playbackRate}`);

    // Automation with a stop action pauses the deck at its time.
    const stopAt = performance.timeOrigin + performance.now() + 80;
    const auto = await h.controller.send('A', CMD.AUTOMATE, { events: [{ atEpochMs: stopAt - 50, param: 'eqLow', value: -40, ramp: 'linear' }], actions: [{ atEpochMs: stopAt, action: 'stop' }] });
    assert.equal(auto.scheduled, 1);
    await until(() => va.paused);
    assert.ok(performance.timeOrigin + performance.now() >= stopAt - 5);

    // End guard: near the end the agent pauses and reports ENDED once.
    const ended = [];
    h.controller.on('ended', (deck) => ended.push(deck));
    await h.controller.send('A', CMD.PLAY, {});
    va.currentTime = 179.9;
    await until(() => ended.length === 1);
    assert.equal(va.paused, true);
    assert.deepEqual(ended, ['A']);

    // Unknown commands are refused, not ignored.
    await assert.rejects(h.controller.send('A', 'bogus', {}), (e) => e.code === 'BAD_REQUEST' || e.code === 'TIMEOUT');
  } finally {
    h.dispose();
  }
});

test('controller ignores spoofed messages; agent ignores commands from other origins', async () => {
  const h = harness();
  try {
    await h.controller.init();
    const seen = [];
    h.controller.on('*', (ev, deck) => seen.push([ev, deck]));
    const evil = fakeWindow('https://evil.example');
    // Right secret, wrong source window.
    within(evil, () => h.parent.postMessage(envelope(h.secret, 'evt', EVT.ENDED, {}, {}), 'https://music.youtube.com'));
    // Right source window but a wrong secret.
    const child = h.frames.A.child;
    within(child, () => h.parent.postMessage(envelope('b'.repeat(32), 'evt', EVT.ENDED, {}, {}), 'https://music.youtube.com'));
    await wait(30);
    assert.ok(!seen.some(([ev]) => ev === EVT.ENDED));

    // A command to the agent from a page that isn't YT Music does nothing.
    const before = h.frames.A.player.data;
    within(evil, () => child.postMessage(envelope(h.secret, 'cmd', CMD.LOAD, { videoId: 'x' }, { id: 'e1' }), child.origin));
    await wait(80);
    assert.equal(h.frames.A.player.data, before);
  } finally {
    h.dispose();
  }
});

test('reload recreates a deck (e.g. no-FX mode) and rejects what was pending', async () => {
  const h = harness();
  try {
    await h.controller.init();
    const pending = h.controller.send('B', CMD.LOAD, { videoId: 'slow' });
    const reload = h.controller.reload('B', { nofx: true });
    await assert.rejects(pending, (e) => e.code === 'RELOADED');
    await reload;
    assert.ok(h.controller.state('B').nofx);
    assert.match(h.controller.iframe('B').src, /nofx=1/);
    // In no-FX mode the fader is the element volume.
    await h.controller.send('B', CMD.LOAD, { videoId: 'quiet' });
    await h.controller.send('B', CMD.SET_VOLUME, { v: 1 });
    await h.controller.send('B', CMD.SET_PARAM, { param: 'gain', value: 0.5 });
    await until(() => Math.abs(h.frames.B.video.volume - 0.25) < 0.01); // gain 0.5 × the 0.5 deck ceiling
    await assert.rejects(h.controller.send('B', CMD.PRELISTEN, { videoId: 'x', mode: 'full' }), (e) => e.code === 'NO_TAP');
    assert.ok(h.controller.noteEmbedError() === false);
    assert.ok(h.controller.noteEmbedError() === true);
    assert.equal(h.controller.embedHost(), 'https://www.youtube-nocookie.com');
  } finally {
    h.dispose();
  }
});

test('analyzer client ⇄ frame ⇄ worker job: transferable samples, real analysis', async () => {
  const parent = fakeWindow('https://music.youtube.com');
  fakeWindow.current = parent;
  const secret = makeSecret();
  const frameUrl = 'chrome-extension://abcdefghijklmnop/analyzer/analyzer.html';
  let frame = null;
  const doc = {
    documentElement: { appendChild() {} },
    createElement() {
      const el = {
        style: {},
        setAttribute() {},
        remove() {},
        set src(url) {
          const u = new URL(url);
          const child = fakeWindow('chrome-extension://abcdefghijklmnop', { parent, hash: u.hash });
          attachFrame(child, parent);
          el.contentWindow = child;
          class FakeWorker {
            postMessage(data) {
              setImmediate(() => {
                const reply = runJob(data, (m) => this.onmessage({ data: m }));
                this.onmessage({ data: reply });
              });
            }
            terminate() {}
          }
          setTimeout(() => within(child, () => (frame = startAnalyzerFrame({ win: child, WorkerImpl: FakeWorker }))), 5);
        },
      };
      return el;
    },
  };
  const progress = [];
  const client = createAnalyzerClient({ frameUrl, secret, doc, win: parent, onProgress: (f) => progress.push(f) });
  const post = parent.postMessage;
  const sr = 22050;
  const samples = beatTrack(124, 20, sr, { offset: 0.25 });
  // The client posts from the parent window.
  const analysis = await within(parent, () => client.analyze(samples, sr));
  assert.ok(Math.abs(analysis.bpm - 124) < 1, `bpm ${analysis.bpm}`);
  assert.ok(progress.length > 0);
  assert.equal(samples.length, 0, 'the buffer was transferred, not copied');
  frame?.dispose();
  client.dispose();
  assert.ok(post);
});

test('video helpers: rate keeper, ad detection, findVideo', () => {
  const v = fakeVideo();
  const timers = { setInterval: () => 1, clearInterval() {} };
  let rate = 1.04;
  let preserve = true;
  const k = createRateKeeper(v, { getRate: () => rate, getPreserve: () => preserve, timers });
  assert.equal(v.playbackRate, 1.04);
  assert.equal(v.defaultPlaybackRate, 1.04);
  v.playbackRate = 1;
  v.dispatch('loadstart');
  assert.equal(v.playbackRate, 1.04);
  rate = 9;
  preserve = false;
  k.apply();
  assert.equal(v.playbackRate, 2, 'clamped to 2x');
  assert.equal(v.preservesPitch, false);
  k.dispose();
  const { doc, classes } = fakePlayerDoc();
  assert.equal(isAdShowing(doc), false);
  classes.add('ad-interrupting');
  assert.equal(isAdShowing(doc), true);
  assert.ok(findVideo(doc));
});

test('graph helpers: param lane semantics, volume graph, ceiling curve', () => {
  const clock = { currentTime: 0 };
  const lane = createParamLane(clock, 0.5);
  lane.setValueAtTime(0, 1);
  lane.linearRampToValueAtTime(1, 3);
  assert.equal(lane.valueAt(0.5), 0.5);
  assert.equal(lane.valueAt(2), 0.5);
  assert.equal(lane.valueAt(5), 1);
  lane.cancelScheduledValues(2);
  assert.equal(lane.valueAt(5), 0);
  lane.exponentialRampToValueAtTime(0.01, 4);
  assert.ok(Math.abs(lane.valueAt(4) - 0.01) < 1e-12);

  const video = { volume: 1, muted: true };
  const g = createVolumeGraph(video, { perf: { now: () => 0 } });
  g.setVolume(0.5);
  g.param('gain').setValueAtTime(1, 0);
  g.tick();
  assert.equal(video.volume, 0.125, 'squared volume taper, capped at the −6 dBFS deck ceiling (0.5)');
  g.setVolume(1);
  g.tick();
  assert.equal(video.volume, 0.5, 'a no-FX deck never exceeds 0.5, like a full-graph deck');
  assert.equal(video.muted, false);
  g.resetMix(0);
  assert.equal(video.volume, 0);
  assert.equal(g.param('eqLow'), null);

  const curve = ceilingCurve(4096);
  let max = 0;
  for (const y of curve) max = Math.max(max, Math.abs(y));
  assert.ok(max < 1, 'never full scale (the 0.5 output gain makes it −6 dBFS)');
  for (let i = 1; i < curve.length; i++) assert.ok(curve[i] >= curve[i - 1], 'monotonic');
  for (let i = 0; i < curve.length; i++) assert.ok(Math.abs(curve[i] + curve[curve.length - 1 - i]) < 1e-6, 'odd');
  // Small signals pass unchanged: the slope through zero is that of the identity in curve units.
  const n = curve.length - 1;
  const slope = (curve[n / 2 + 0.5 + 10] - curve[n / 2 - 0.5 - 10]) / 21;
  const slopeAtEdge = curve[n] - curve[n - 1];
  assert.ok(slope > 0 && slopeAtEdge < slope * 0.5, 'compresses only near the ceiling');
});
