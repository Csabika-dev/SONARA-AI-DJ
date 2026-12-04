import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYtmPerformer } from '../extension-ytm/src/performer/performer.js';
import { createHostGuard, HOST_BLOCKED_STATUS } from '../extension-ytm/src/performer/hostPlayer.js';
import { CMD } from '../extension-ytm/src/shared/protocol.js';
import { planTransition } from '../src/engine/transitions.js';
import { DJSession } from '../src/engine/session.js';

// ---- fakes ----------------------------------------------------------------------------------------------------

function fakeClock(start = 1_000_000) {
  let t = start;
  let seq = 0;
  const timers = new Map();
  const clock = {
    now: () => t,
    setTimeout(fn, ms = 0) {
      const id = ++seq;
      timers.set(id, { at: t + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    setInterval(fn, ms) {
      const id = ++seq;
      timers.set(id, { at: t + ms, fn, every: Math.max(1, ms) });
      return id;
    },
    clearInterval: (id) => timers.delete(id),
    at(epochMs, fn) {
      return clock.setTimeout(fn, epochMs - t);
    },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let next = null;
        for (const [id, x] of timers) if (x.at <= end && (!next || x.at < next[1].at)) next = [id, x];
        if (!next) break;
        const [id, x] = next;
        t = Math.max(t, x.at);
        if (x.every) x.at += x.every;
        else timers.delete(id);
        x.fn();
      }
      t = end;
    },
  };
  return clock;
}

const flush = async (n = 4) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};

/** Simulated DeckController: decks advance with the fake clock, commands mutate their state. */
function simDecks(clock, { durations = {} } = {}) {
  const listeners = new Map();
  const calls = [];
  const blank = () => ({ videoId: null, pos: 0, dur: 0, playing: false, rate: 1, baseRate: 1, epochMs: clock.now(), nofx: false, ad: false, buffering: false, endedSent: false });
  const d = { A: blank(), B: blank() };
  const advance = (deck) => {
    const s = d[deck];
    const t = clock.now();
    if (s.playing) s.pos = Math.min(s.dur || Infinity, s.pos + ((t - s.epochMs) / 1000) * s.rate);
    s.epochMs = t;
  };
  const api = {
    calls,
    d,
    reloads: [],
    failLoad: new Map(),
    embedSwitch: false,
    handlers: {},
    async send(deck, type, payload = {}, opts) {
      calls.push({ deck, type, payload, at: clock.now(), opts });
      if (api.handlers[type]) return api.handlers[type](deck, payload);
      const s = d[deck];
      advance(deck);
      switch (type) {
        case CMD.LOAD: {
          const f = api.failLoad.get(payload.videoId);
          if (f) {
            if (f.once) api.failLoad.delete(payload.videoId);
            throw Object.assign(new Error(f.message || 'fail'), { code: f.code });
          }
          Object.assign(s, { videoId: payload.videoId, pos: payload.cue, dur: durations[payload.videoId] ?? 200, playing: false, rate: payload.rate, baseRate: payload.rate, endedSent: false });
          return { duration: s.dur, pos: s.pos };
        }
        case CMD.PLAY: {
          const go = () => {
            advance(deck);
            if (Number.isFinite(payload.pos)) s.pos = payload.pos;
            s.playing = true;
            s.epochMs = clock.now();
          };
          if (Number.isFinite(payload.atEpochMs) && payload.atEpochMs > clock.now()) clock.at(payload.atEpochMs, go);
          else go();
          return {};
        }
        case CMD.PAUSE:
        case CMD.STOP:
          s.playing = false;
          return {};
        case CMD.RATE:
          s.rate = payload.rate;
          s.baseRate = payload.glide ? payload.glide.to : payload.rate;
          return {};
        case CMD.AUTOMATE:
          for (const a of payload.actions || []) {
            if (a.action === 'stop') clock.at(a.atEpochMs, () => {
              advance(deck);
              s.playing = false;
            });
          }
          return { scheduled: (payload.events || []).length };
        case CMD.BEATSYNC_NUDGE:
          if (Number.isFinite(payload.seekBy)) s.pos += payload.seekBy;
          if (Number.isFinite(payload.rate)) s.rate = payload.rate;
          if (payload.rate === null) s.rate = s.baseRate;
          return {};
        default:
          return {};
      }
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event).delete(fn);
    },
    emit(event, deck, payload = {}) {
      for (const fn of [...(listeners.get(event) || [])]) fn(deck, payload);
    },
    state(deck) {
      advance(deck);
      return { ...d[deck] };
    },
    position(deck) {
      advance(deck);
      return d[deck].pos;
    },
    async reload(deck, { nofx } = {}) {
      api.reloads.push({ deck, nofx });
      Object.assign(d[deck], blank(), { nofx: Boolean(nofx) });
    },
    noteEmbedError: () => api.embedSwitch,
    noteLoadOk() {},
    /** Heartbeats + natural ends, as the deck agents would report them. */
    tick() {
      for (const deck of ['A', 'B']) {
        advance(deck);
        const s = d[deck];
        if (s.playing && s.dur > 0 && s.pos >= s.dur - 0.3 && !s.endedSent) {
          s.endedSent = true;
          s.playing = false;
          api.emit('ended', deck, {});
        }
        api.emit('heartbeat', deck, { epochMs: clock.now() });
      }
    },
  };
  return api;
}

const analysed = (id, bpm, key, extra = {}) => ({
  id, videoId: id, title: `Song ${id}`, artist: `Artist ${id}`, bpm, key, energy: 0.7, danceability: 0.8, genres: ['house'], duration: 200, estimated: false,
  structure: { beatOffset: 0.12, introEnd: 16, outroStart: 168, drops: [48], breakdowns: [], phraseBeats: 32 },
  ...extra,
});
const caps = { tempo: true, eq: true, fx: true };

function setup(opts) {
  const clock = fakeClock();
  const decks = simDecks(clock, opts);
  const logs = [];
  const perf = createYtmPerformer({ decks, now: clock.now, timers: clock, log: (level, message) => logs.push({ level, message }) });
  return { clock, decks, perf, logs };
}

// ---- tests ----------------------------------------------------------------------------------------------------

test('load: LOAD command, echo beat, errors become UNPLAYABLE', async () => {
  const { decks, perf } = setup();
  const t = analysed('v1', 125, '8A');
  await perf.load('A', t, { cue: 3, rate: 1.02 });
  const load = decks.calls.find((c) => c.type === CMD.LOAD);
  assert.deepEqual(load.payload, { videoId: 'v1', cue: 3, rate: 1.02 });
  const echo = decks.calls.find((c) => c.type === CMD.AUTOMATE);
  assert.ok(Math.abs(echo.payload.echoBeat - 60 / 125) < 1e-9);
  assert.equal(perf.track('A'), t);
  assert.equal(perf.duration('A'), 200);

  decks.failLoad.set('bad', { code: 'UNPLAYABLE', message: 'the owner does not allow embedding' });
  await assert.rejects(perf.load('B', analysed('bad', 120, '1A')), (e) => e.code === 'UNPLAYABLE' && /embedding/.test(e.message));
  decks.failLoad.set('slow', { code: 'TIMEOUT', message: 'x' });
  await assert.rejects(perf.load('B', analysed('slow', 120, '1A')), (e) => e.code === 'UNPLAYABLE' && /did not load in time/.test(e.message));
  await assert.rejects(perf.load('B', {}), (e) => e.code === 'UNPLAYABLE');
  assert.throws(() => perf.play('C'));
});

test('load: two embed configuration errors switch the deck to youtube-nocookie and retry', async () => {
  const { decks, perf } = setup();
  decks.embedSwitch = true;
  decks.failLoad.set('cfg', { code: 'EMBED_CONFIG', once: true });
  perf.setSound({ volume: 0.5, eq: { bass: 3, mid: 0, treble: 0 } });
  await perf.load('A', analysed('cfg', 124, '8A'));
  assert.deepEqual(decks.reloads, [{ deck: 'A', nofx: false }]);
  assert.equal(decks.calls.filter((c) => c.type === CMD.LOAD).length, 2);
  // Sound settings are re-applied to the fresh frame.
  assert.ok(decks.calls.filter((c) => c.type === CMD.SET_SOUND && c.deck === 'A').length >= 2);
});

test('play opens the fader, starts the deck and runs the silent-graph check once', async () => {
  const { clock, decks, perf } = setup();
  await perf.load('A', analysed('v1', 124, '8A'));
  perf.play('A');
  await flush();
  const types = decks.calls.filter((c) => c.deck === 'A').map((c) => c.type);
  assert.ok(types.includes(CMD.SET_PARAM) && types.includes(CMD.PLAY));
  const sp = decks.calls.find((c) => c.type === CMD.SET_PARAM);
  assert.deepEqual(sp.payload, { param: 'gain', value: 1, overSec: 0.03 });
  assert.ok(perf.isPlaying('A'));
  clock.advance(1600);
  await flush();
  assert.equal(decks.calls.filter((c) => c.type === CMD.SILENT_CHECK).length, 1);
  perf.play('A');
  clock.advance(2000);
  assert.equal(decks.calls.filter((c) => c.type === CMD.SILENT_CHECK).length, 1);
  perf.pause();
  assert.ok(!perf.isPlaying('A'));
  assert.ok(decks.calls.some((c) => c.type === CMD.PAUSE && c.deck === 'A'));
  perf.resume();
  assert.ok(perf.isPlaying('A'));
  perf.stop();
  assert.ok(!perf.isPlaying('A'));
  assert.equal(perf.track('A'), null);
});

async function liveOn(perf, decks, clock, deck, track, pos) {
  await perf.load(deck, track);
  perf.play(deck);
  await flush();
  decks.d[deck].pos = pos;
  decks.d[deck].epochMs = clock.now();
}

test('runTransition: on-time blend — both decks automated at the phrase, in deck pre-rolled, settle glide after', async () => {
  const { clock, decks, perf } = setup();
  const a = analysed('a', 124, '8A');
  const b = analysed('b', 126, '8A');
  await liveOn(perf, decks, clock, 'A', a, 0);
  const plan = planTransition(a, b, { style: 'blend', capabilities: caps });
  await perf.load('B', b, { cue: plan.inCue, rate: plan.inRate });
  decks.d.A.pos = plan.outStart - 2; // the session called 2 s early
  decks.calls.length = 0;
  const t = clock.now();
  let resolved = false;
  const done = perf.runTransition(plan, { from: 'A', to: 'B' }).then(() => (resolved = true));
  await flush();
  const t0 = t + 2000;
  const autoA = decks.calls.find((c) => c.type === CMD.AUTOMATE && c.deck === 'A');
  const autoB = decks.calls.find((c) => c.type === CMD.AUTOMATE && c.deck === 'B');
  const playB = decks.calls.find((c) => c.type === CMD.PLAY && c.deck === 'B');
  const rateB = decks.calls.find((c) => c.type === CMD.RATE && c.deck === 'B');
  assert.ok(autoA && autoB && playB && rateB);
  assert.equal(rateB.payload.rate, plan.inRate);
  assert.ok(Math.abs(autoA.payload.startEpochMs - t0) < 1);
  assert.equal(autoA.payload.actions.length, 1);
  assert.equal(autoA.payload.actions[0].action, 'stop');
  // In deck: fader closed at the pre-roll start, then the plan.
  assert.deepEqual(autoB.payload.events[0], { atEpochMs: playB.payload.atEpochMs, param: 'gain', value: 0, ramp: 'set' });
  // inCue 0.12 s is too little silent pre-roll for the phase lock: B is cued one bar later (still on a
  // downbeat), which gives ~2 s of pre-roll from the start of the track.
  const cue = 0.12 + 4 * (60 / 126);
  const preStart = Math.max(t + 150, t0 - (cue / plan.inRate) * 1000);
  assert.ok(Math.abs(playB.payload.atEpochMs - preStart) < 1);
  assert.ok(Math.abs(playB.payload.pos - Math.max(0, cue + ((preStart - t0) / 1000) * plan.inRate)) < 1e-6);
  assert.ok(t0 - playB.payload.atEpochMs >= 1500, 'at least 1.5 s of silent pre-roll');
  // Echo delays follow each deck's real-time beat.
  assert.ok(Math.abs(autoA.payload.echoBeat - 60 / 124) < 1e-9);
  assert.ok(Math.abs(autoB.payload.echoBeat - (60 / 126) / plan.inRate) < 1e-9);
  assert.ok(perf.isTransitioning());
  assert.ok(perf.transitionInfo().synced);
  // Run through the transition with heartbeats.
  const end = autoA.payload.actions[0].atEpochMs;
  while (clock.now() < end + 200) {
    clock.advance(100);
    decks.tick();
  }
  await done;
  assert.ok(resolved);
  assert.ok(!perf.isTransitioning());
  assert.ok(!perf.isPlaying('A'));
  assert.ok(perf.isPlaying('B'));
  assert.ok(decks.calls.some((c) => c.type === CMD.STOP && c.deck === 'A'));
  const glide = decks.calls.find((c) => c.type === CMD.RATE && c.deck === 'B' && c.payload.glide);
  assert.ok(glide, 'settle glide');
  assert.equal(glide.payload.glide.to, 1);
  assert.equal(glide.payload.rate, plan.inRate);
  assert.ok(decks.calls.some((c) => c.type === CMD.CANCEL_AUTOMATION && c.deck === 'B'));
});

test('runTransition: slightly late keeps the phrase (catch-up); very late moves to the next bar line', async () => {
  const a = analysed('a', 124, '8A');
  const b = analysed('b', 124, '8A');
  const plan = planTransition(a, b, { style: 'blend', capabilities: caps });
  {
    const { clock, decks, perf } = setup();
    await liveOn(perf, decks, clock, 'A', a, plan.outStart + 0.2);
    await perf.load('B', b, { cue: plan.inCue });
    const t = clock.now();
    perf.runTransition(plan, { from: 'A', to: 'B' }).catch(() => {});
    await flush();
    const autoA = decks.calls.find((c) => c.type === CMD.AUTOMATE && c.deck === 'A' && c.payload.events.length);
    assert.ok(Math.abs(autoA.payload.startEpochMs - (t - 200)) < 1, 'plan t = 0 stays on the phrase, in the past');
    const playB = decks.calls.find((c) => c.type === CMD.PLAY && c.deck === 'B' && c.payload.atEpochMs);
    // The in deck starts as soon as possible, already at the position it would have reached.
    assert.ok(Math.abs(playB.payload.atEpochMs - (t + 150)) < 1);
    assert.ok(Math.abs(playB.payload.pos - (plan.inCue + 0.35)) < 0.01);
  }
  {
    const { clock, decks, perf, logs } = setup();
    await liveOn(perf, decks, clock, 'A', a, plan.outStart + 1.0);
    await perf.load('B', b, { cue: plan.inCue });
    const t = clock.now();
    perf.runTransition(plan, { from: 'A', to: 'B' }).catch(() => {});
    await flush();
    const autoA = decks.calls.find((c) => c.type === CMD.AUTOMATE && c.deck === 'A' && c.payload.events.length);
    const bar = 4 * (60 / 124);
    assert.ok(Math.abs(autoA.payload.startEpochMs - (t + (bar - 1.0) * 1000)) < 1, 'next bar line');
    assert.ok(logs.some((l) => /next bar line/.test(l.message)));
  }
});

test('runTransition: phase lock seeks the silent in deck, then nudges its rate', async () => {
  const { clock, decks, perf } = setup();
  const a = analysed('a', 120, '8A', { structure: { beatOffset: 0, introEnd: 16, outroStart: 168, drops: [], breakdowns: [], phraseBeats: 32 } });
  const b = analysed('b', 120, '8A', { structure: { beatOffset: 4, introEnd: 16, outroStart: 168, drops: [], breakdowns: [], phraseBeats: 32 } });
  const plan = planTransition(a, b, { style: 'blend', capabilities: caps });
  assert.equal(plan.inCue, 4);
  await liveOn(perf, decks, clock, 'A', a, plan.outStart - 4);
  await perf.load('B', b, { cue: plan.inCue, rate: plan.inRate });
  // The in deck will start 0.15 s (0.3 beats) late in the real world: emulate by shifting its PLAY position.
  decks.handlers[CMD.PLAY] = (deck, payload) => {
    delete decks.handlers[CMD.PLAY];
    const pos = payload.pos - 0.15;
    decks.handlers[CMD.PLAY] = null;
    return decks.send(deck, CMD.PLAY, { ...payload, pos });
  };
  const done = perf.runTransition(plan, { from: 'A', to: 'B' });
  await flush();
  decks.handlers = {};
  const seekAt = () => decks.calls.filter((c) => c.type === CMD.BEATSYNC_NUDGE && Number.isFinite(c.payload.seekBy));
  for (let i = 0; i < 30; i++) {
    clock.advance(100);
    decks.tick();
  }
  const seeks = seekAt();
  assert.ok(seeks.length >= 1, 'seek while silent');
  assert.ok(Math.abs(seeks[0].payload.seekBy - 0.15) < 0.02, `seekBy ${seeks[0].payload.seekBy}`);
  // After the seek the decks are in phase: error near zero.
  assert.ok(Math.abs(perf.transitionInfo().phaseError) < 0.02);
  // Drift the in deck while audible: rate nudges (never seeks) pull it back.
  for (let i = 0; i < 60; i++) {
    clock.advance(100);
    decks.d.B.pos += 0.001;
    decks.tick();
  }
  const nudges = decks.calls.filter((c) => c.type === CMD.BEATSYNC_NUDGE && Number.isFinite(c.payload.rate));
  assert.ok(nudges.length > 0);
  // At most ±4 % while the in deck is still quiet (beatSync.nudgeGains), ±0.5 % once it is at full level.
  for (const n of nudges) assert.ok(Math.abs(n.payload.rate / plan.inRate - 1) <= 0.04 + 1e-9);
  const endAt = clock.now() + plan.duration * 1000 + 1000;
  while (clock.now() < endAt) {
    clock.advance(200);
    decks.tick();
  }
  await done;
  assert.ok(decks.calls.some((c) => c.type === CMD.BEATSYNC_NUDGE && c.payload.rate === null), 'nudge released');
});

test('runTransition: an ad on the incoming deck holds the mix (in deck shut, out deck restored), then finishes it', async () => {
  const { clock, decks, perf } = setup();
  const a = analysed('a', 124, '8A');
  const b = analysed('b', 124, '8A');
  const plan = planTransition(a, b, { style: 'blend', capabilities: caps });
  await liveOn(perf, decks, clock, 'A', a, plan.outStart);
  await perf.load('B', b, { cue: plan.inCue });
  let settled = null;
  const p = perf.runTransition(plan, { from: 'A', to: 'B' }).then(() => (settled = 'ok'), (e) => (settled = e));
  await flush();
  decks.calls.length = 0;
  decks.emit('ad', 'B', { showing: true });
  await flush();
  // Never rejected: DJSession would answer a rejection by playing B (the ad) at full fader.
  assert.equal(settled, null);
  assert.ok(decks.calls.some((c) => c.type === CMD.SET_PARAM && c.deck === 'B' && c.payload.param === 'gain' && c.payload.value === 0));
  assert.ok(decks.calls.some((c) => c.type === CMD.CANCEL_AUTOMATION && c.deck === 'A'));
  assert.ok(decks.calls.some((c) => c.type === CMD.SET_PARAM && c.deck === 'A' && c.payload.value === 1));
  // The plan's end passes while the ad plays: still holding.
  for (let i = 0; i < (plan.duration + 5) * 10; i++) clock.advance(100);
  await flush();
  assert.equal(settled, null);
  assert.ok(perf.isTransitioning());
  // Ad over: a short crossfade into B, then the mix completes.
  decks.calls.length = 0;
  decks.emit('ad', 'B', { showing: false });
  await flush();
  const fadeIn = decks.calls.find((c) => c.type === CMD.AUTOMATE && c.deck === 'B');
  assert.ok(fadeIn && fadeIn.payload.events.at(-1).value === 1);
  for (let i = 0; i < 50; i++) clock.advance(100);
  await p;
  assert.equal(settled, 'ok');
  assert.ok(!perf.isPlaying('A'));
  assert.ok(perf.isPlaying('B'));
});

test('runTransition: an ad on the outgoing deck cuts to the incoming deck', async () => {
  const { clock, decks, perf } = setup();
  const a = analysed('a', 124, '8A');
  const b = analysed('b', 124, '8A');
  const plan = planTransition(a, b, { style: 'blend', capabilities: caps });
  await liveOn(perf, decks, clock, 'A', a, plan.outStart);
  await perf.load('B', b, { cue: plan.inCue });
  const p = perf.runTransition(plan, { from: 'A', to: 'B' });
  await flush();
  decks.emit('ad', 'A', { showing: true });
  await p;
  assert.ok(decks.calls.some((c) => c.type === CMD.STOP && c.deck === 'A'));
  assert.ok(perf.isPlaying('B'));
});

test('runTransition: the outgoing track ending early completes the mix; errors on the in deck reject', async () => {
  const { clock, decks, perf } = setup();
  const a = analysed('a', 124, '8A');
  const b = analysed('b', 124, '8A');
  const plan = planTransition(a, b, { style: 'blend', capabilities: caps });
  await liveOn(perf, decks, clock, 'A', a, plan.outStart);
  await perf.load('B', b, { cue: plan.inCue });
  const p = perf.runTransition(plan, { from: 'A', to: 'B' });
  await flush();
  decks.emit('ended', 'A', {});
  await p;
  assert.ok(perf.isPlaying('B'));

  const s2 = setup();
  await liveOn(s2.perf, s2.decks, s2.clock, 'A', a, plan.outStart);
  await s2.perf.load('B', b, { cue: plan.inCue });
  const p2 = s2.perf.runTransition(plan, { from: 'A', to: 'B' });
  await flush();
  s2.decks.emit('error', 'B', { code: 150, message: 'the owner does not allow embedding' });
  await assert.rejects(p2, (e) => e.code === 'UNPLAYABLE');
  await assert.rejects(s2.perf.runTransition(plan, { from: 'A', to: 'A' }));
  await assert.rejects(s2.perf.runTransition(plan, { from: 'A', to: 'X' }));
});

test('errors, ads and stalls on decks reach onError; natural ends reach onEnded', async () => {
  const { clock, decks, perf } = setup();
  const errors = [];
  const ended = [];
  perf.onError((deck, err) => errors.push([deck, err.code]));
  perf.onEnded((deck) => ended.push(deck));
  await liveOn(perf, decks, clock, 'A', analysed('a', 124, '8A'), 10);
  await perf.load('B', analysed('b', 124, '8A'));
  decks.emit('error', 'B', { code: 101 });
  decks.emit('error', 'A', { code: 'MEDIA', message: 'decode' });
  decks.emit('ad', 'A', { showing: true });
  decks.emit('ad', 'B', { showing: true }); // idle deck: ignored
  decks.emit('state', 'A', { buffering: true });
  clock.advance(9000);
  decks.emit('state', 'A', { buffering: true });
  decks.emit('state', 'A', { buffering: true });
  decks.emit('ended', 'A', {});
  assert.deepEqual(errors, [['B', 'UNPLAYABLE'], ['A', 'MEDIA'], ['A', 'AD'], ['A', 'STALLED']]);
  assert.deepEqual(ended, ['A']);
});

test('graph-silent: the deck reloads in no-FX mode, capabilities drop EQ/FX, the live track is recovered', async () => {
  const { clock, decks, perf } = setup();
  const errors = [];
  perf.onError((deck, err) => errors.push([deck, err.code]));
  assert.deepEqual(perf.capabilities, { tempo: true, eq: true, fx: true });
  await liveOn(perf, decks, clock, 'A', analysed('a', 124, '8A'), 10);
  decks.emit('graph-silent', 'A', {});
  await flush();
  assert.deepEqual(decks.reloads, [{ deck: 'A', nofx: true }]);
  assert.deepEqual(perf.capabilities, { tempo: true, eq: false, fx: false });
  assert.deepEqual(errors, [['A', 'GRAPH_SILENT']]);
  assert.ok(perf.deckInfo('A').nofx);
});

test('automate: track-time events become epoch events on the right deck', async () => {
  const { clock, decks, perf, logs } = setup();
  await liveOn(perf, decks, clock, 'A', analysed('a', 124, '8A'), 100);
  decks.d.A.rate = 1.02;
  decks.calls.length = 0;
  const t = clock.now();
  perf.automate('A', [
    { t: 0, deck: 'current', param: 'eqLow', value: 0, ramp: 'set' },
    { t: 7.5, deck: 'current', param: 'eqLow', value: -6, ramp: 'linear' },
    { t: 8, deck: 'master', param: 'bassPunch', value: 2, ramp: 'set' },
    { t: 8, deck: 'current', param: 'play', value: 0 },
  ], 110.2);
  const call = decks.calls.find((c) => c.type === CMD.AUTOMATE);
  const start = t + (10.2 / 1.02) * 1000;
  assert.ok(Math.abs(call.payload.startEpochMs - start) < 1e-6);
  assert.deepEqual(call.payload.events.map((e) => e.param), ['eqLow', 'eqLow', 'bassPunch']);
  assert.ok(Math.abs(call.payload.events[1].atEpochMs - (start + (7.5 / 1.02) * 1000)) < 1e-6);
  perf.automate('A', [{ t: 0, param: 'eqLow', value: 0 }], 50);
  assert.ok(logs.some((l) => /start time has passed/.test(l.message)));
  perf.automate('B', [{ t: 0, param: 'eqLow', value: 0 }], 0); // nothing loaded: ignored
  assert.equal(decks.calls.filter((c) => c.type === CMD.AUTOMATE).length, 1);
});

test('idleDeck / liveTimeLeft drive the pre-listener; sound goes to both decks', async () => {
  const { clock, decks, perf } = setup();
  assert.equal(perf.idleDeck(), null);
  assert.equal(perf.liveTimeLeft(), 0);
  await liveOn(perf, decks, clock, 'B', analysed('b', 124, '8A'), 50);
  assert.equal(perf.idleDeck(), 'A');
  assert.ok(Math.abs(perf.liveTimeLeft() - 150) < 0.01);
  decks.d.B.rate = 2;
  assert.ok(Math.abs(perf.liveTimeLeft() - 75) < 0.01);
  perf.setVolume(0.3);
  assert.deepEqual(decks.calls.filter((c) => c.type === CMD.SET_VOLUME).map((c) => [c.deck, c.payload.v]), [['A', 0.3], ['B', 0.3]]);
  perf.setSound({ volume: 0.6 });
  assert.equal(decks.calls.filter((c) => c.type === CMD.SET_SOUND).length, 2);
  const info = perf.deckInfo('B');
  assert.equal(info.live, true);
  assert.equal(info.videoId, 'b');
});

test('hostPlayer guard keeps the YT Music player paused and muted while engaged', () => {
  const clock = fakeClock();
  const handlers = {};
  const video = {
    paused: false, muted: false,
    pause() {
      this.paused = true;
    },
    addEventListener: (t, fn) => (handlers[t] = fn),
    removeEventListener: (t) => delete handlers[t],
  };
  let pausedByApi = 0;
  const player = { pauseVideo: () => pausedByApi++, querySelector: () => video };
  const doc = { querySelector: (sel) => (sel.includes('#movie_player') ? player : video), getElementById: () => player };
  const status = [];
  const g = createHostGuard({ doc, timers: clock, onStatus: (s) => status.push(s) });
  g.engage();
  assert.ok(g.isEngaged());
  assert.ok(video.paused && video.muted);
  assert.ok(pausedByApi >= 1);
  video.paused = false;
  handlers.play();
  assert.ok(video.paused);
  assert.deepEqual(status, [HOST_BLOCKED_STATUS]);
  video.paused = false; // started without an event
  clock.advance(1000);
  assert.ok(video.paused);
  g.release();
  assert.ok(!g.isEngaged());
  assert.equal(video.muted, false);
  assert.ok(!handlers.play);
});

// ---- integration with the real DJSession ----------------------------------------------------------------------------

test('DJSession + YT Music performer: plays, prepares the next track on the idle deck and mixes into it', async () => {
  const clock = fakeClock();
  const durations = {};
  const tracks = [];
  for (let i = 0; i < 12; i++) {
    const id = `t${i}`;
    const t = analysed(id, 122 + (i % 5), ['8A', '9A', '8B', '7A'][i % 4], { duration: 150, artist: `Artist ${i}`, title: `Track ${i}`, structure: { beatOffset: 0.2, introEnd: 16, outroStart: 120, drops: [], breakdowns: [], phraseBeats: 32 } });
    durations[id] = 150;
    tracks.push(t);
  }
  const decks = simDecks(clock, { durations });
  const perf = createYtmPerformer({ decks, now: clock.now, timers: clock });
  const catalog = { id: 'youtube-music', capabilities: caps, discover: async () => tracks, prepare: async (t) => t };
  const logs = [];
  const session = new DJSession({ catalog, performer: perf, planner: null, clock: { now: clock.now }, rng: () => 0.5, log: (l) => logs.push(l) });
  await session.start({ moodId: 'house' });
  await flush();
  const first = session.getState().track;
  assert.ok(first, 'a track is playing');
  assert.ok(perf.isPlaying('A'));
  let transitions = 0;
  let lastId = first.title;
  for (let s = 0; s < 400 * 4; s++) {
    clock.advance(250);
    decks.tick();
    session.tick();
    await flush(2);
    const cur = session.getState().track;
    if (cur && cur.title !== lastId) {
      transitions++;
      lastId = cur.title;
    }
  }
  const errors = logs.filter((l) => l.level === 'error');
  assert.deepEqual(errors, []);
  assert.ok(transitions >= 2, `transitions ${transitions}`);
  // Both decks were used, each transition was a scheduled mix (automation on both decks) with tempo matching.
  const autos = decks.calls.filter((c) => c.type === CMD.AUTOMATE && c.payload.events?.length);
  assert.ok(new Set(autos.map((c) => c.deck)).size === 2);
  assert.ok(decks.calls.some((c) => c.type === CMD.RATE && c.payload.rate !== 1));
  assert.ok(decks.calls.some((c) => c.type === CMD.PLAY && Number.isFinite(c.payload.atEpochMs)));
  // Only one deck plays between transitions.
  assert.equal(['A', 'B'].filter((d) => perf.isPlaying(d)).length, perf.isTransitioning() ? 2 : 1);
  session.stop();
});
