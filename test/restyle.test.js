import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { arrangement, asPlayed, bassNote, createGroove, fitRestyle, grooveKit, onDrumGrid, toTrackTime } from '../src/engine/restyle.js';
import { planTransition } from '../src/engine/transitions.js';
import { DJSession, RESTYLE_UNSUPPORTED } from '../src/engine/session.js';
import { createDrumMachine } from '../src/audio/drumMachine.js';
import { renderVoice } from '../src/audio/synthVoice.js';
import { createBeatLayer } from '../src/providers/beatLayer.js';
import * as profiles from '../src/audio/profiles.js';
import { createController } from '../web/controller.js';
import { FakeNode, FakeParam } from './audio-fakes.js';

const song = (o = {}) => ({
  id: 'a', title: 'A', duration: 200, bpm: 100, key: '8A', meter: 4, energy: 0.6, estimated: false, genres: ['pop'],
  structure: { beatOffset: 0.4, beatInterval: 0.6, introEnd: 19.6, outroStart: 172.4, drops: [60.4], breakdowns: [{ start: 100, end: 119.6 }], phraseBeats: 32 },
  ...o,
});
const near = (a, b, e = 1e-3) => assert.ok(Math.abs(a - b) < e, `${a} ≈ ${b}`);

describe('restyle: how a song becomes techno', () => {
  test('every tempo lands in the range with the smallest stretch', () => {
    for (let bpm = 60; bpm <= 200; bpm += 3.7) {
      const fit = fitRestyle(song({ bpm }), 'techno');
      assert.ok(fit.ok && fit.bpm >= 126.9 && fit.bpm <= 134.1, `${bpm} → ${fit.bpm}`);
      assert.ok(fit.rate > 0.69 && fit.rate < 1.43, `${bpm} × ${fit.rate}`);
    }
    assert.equal(fitRestyle(song({ bpm: 130 }), 'techno').rate, 1);
    assert.equal(fitRestyle(song({ bpm: 66 }), 'techno').fold, 2);
  });

  test('no drums without a beat grid, in 3/4 or on a band that wanders', () => {
    assert.equal(fitRestyle(song({ meter: 3 }), 'techno').reason, 'meter');
    assert.ok(fitRestyle(song({ meter: 3, meterConfidence: 0.3 }), 'techno').ok, 'only a guess');
    assert.equal(fitRestyle(song({ driftMs: 116 }), 'techno').reason, 'loose');
    assert.ok(fitRestyle(song({ driftMs: 37 }), 'techno').ok);
    assert.equal(fitRestyle(song({ estimated: true }), 'techno').reason, 'analysis');
    assert.equal(fitRestyle(song({ structure: null }), 'techno').reason, 'analysis');
    const odd = song({ meter: 3 });
    assert.equal(asPlayed(odd, fitRestyle(odd, 'techno')), odd);
  });

  test('played time and back: a planned mix falls on the same beats of both songs', () => {
    const a = song(), b = song({ id: 'b', bpm: 70, structure: { ...song().structure, beatInterval: 60 / 70, beatOffset: 0.2 } });
    const fa = fitRestyle(a, 'techno'), fb = fitRestyle(b, 'techno');
    const played = planTransition(asPlayed(a, fa), asPlayed(b, fb), { capabilities: { tempo: true, eq: true, fx: true }, intensity: 0.6 });
    const plan = toTrackTime(played, fa.rate, fb.rate);
    const beatsA = (plan.outStart - 0.4) / 0.6;
    near(beatsA, Math.round(beatsA), 0.02);
    const gb = onDrumGrid(b, fb);
    const beatsB = (plan.inCue - 0.2) * gb.bpm / 60;
    near(beatsB, Math.round(beatsB), 0.02);
    near(gb.bpm * plan.inRate, a.bpm * fa.rate, 0.2); // beat-matched, though one is sped up and the other slowed down
    assert.ok(fa.rate > 1 && fb.rate < 1);
    assert.equal(plan.settle.rate, fb.rate);
    assert.equal(toTrackTime(played, 1, 1), played);
  });

  test('the bass plays the root of the key, in the range of a club system', () => {
    near(bassNote('8A'), 55, 0.05);   // A minor
    near(bassNote('8B'), 65.406, 0.05); // C major
    for (let n = 1; n <= 12; n++) for (const m of ['A', 'B']) assert.ok(bassNote(`${n}${m}`) >= 41 && bassNote(`${n}${m}`) < 82);
    assert.equal(bassNote(null), null);
    assert.equal(grooveKit(song({ key: null })).bass, undefined);
  });
});

describe('restyle: the drum part', () => {
  const played = asPlayed(song(), fitRestyle(song(), 'techno'));

  test('covers the song; quiet parts get a break and a drop', () => {
    const runs = arrangement(played);
    assert.equal(runs[0].from, 0);
    runs.reduce((end, r) => { assert.equal(r.from, end); return r.from + r.bars; }, 0);
    const i = runs.findIndex((r) => r.role === 'breakdown');
    assert.deepEqual(runs.slice(i, i + 3).map((r) => r.role), ['breakdown', 'build', 'drop']);
  });

  test('four kicks a bar in the main part, the bass never on a kick, no breaks during a mix', () => {
    const groove = createGroove(played);
    const quiet = groove.runs.find((r) => r.role === 'breakdown').from;
    for (const bar of [groove.bar(2), groove.bar(quiet, { steady: true }), groove.bar(5000)]) {
      const kicks = bar.hits.filter((h) => h.voice === 'kick').map((h) => h.step);
      for (const s of [0, 4, 8, 12]) assert.ok(kicks.includes(s));
      const bass = bar.hits.filter((h) => h.voice === 'bass');
      assert.ok(bass.length >= 4 && bass.every((h) => h.step % 4 !== 0));
    }
    assert.equal(groove.bar(quiet).hits.filter((h) => h.voice === 'kick').length, 0);
    assert.deepEqual(groove.bar(7), createGroove(played).bar(7), 'the same every time');
  });

  test('every voice it uses has a sound', () => {
    const kit = grooveKit(played), groove = createGroove(played, { intensity: 1 });
    const used = new Set();
    for (let b = 0; b < 100; b++) for (const h of groove.bar(b).hits) used.add(h.voice);
    for (const v of used) {
      assert.ok(kit[v], v);
      const x = renderVoice(kit[v], 8000, { length: 1 });
      let peak = 0;
      for (const s of x) { assert.ok(Number.isFinite(s)); peak = Math.max(peak, Math.abs(s)); }
      assert.ok(peak > 0.05 && peak < 1.3, `${v}: ${peak}`);
    }
  });
});

// --- the machine on a clock -------------------------------------------------------------------------------

function studio() {
  const hits = [];
  const ctx = {
    currentTime: 10, sampleRate: 8000,
    createBuffer: (c, length) => ({ length, copyToChannel() {} }),
    createBufferSource() {
      const n = new FakeNode('buffer');
      n.start = (at) => { n.at = at; hits.push(n); };
      n.stop = () => { hits.splice(hits.indexOf(n), 1); };
      return n;
    },
    createGain: () => new FakeNode('gain', { gain: 1 }),
  };
  const bus = { drums: new FakeNode('gain'), carve: [new FakeParam(20), new FakeParam(20)], level: new FakeParam(1), pump: new FakeParam(1) };
  return { ctx, bus, hits };
}
const kickOnly = { bar: () => ({ role: 'main', progress: 0, bars: 8, hits: [0, 4, 8, 12].map((step) => ({ step, offset: 0, voice: 'kick', velocity: 1 })) }) };
const part = { groove: kickOnly, kit: { kick: { duration: 0.1, layers: [{ osc: 'sine', freq: 50 }] } }, kitId: 'k', carve: 160, level: 0.5 };

describe('drum machine', () => {
  test('stays on the beat of a song whose position is reported with jitter', () => {
    const { ctx, bus, hits } = studio();
    const machine = createDrumMachine({ context: ctx, openBus: () => bus });
    machine.setPart(part);
    const start = 9.83, bpm = 128;
    for (let i = 0; i < 600; i++) {
      const jitter = Math.sin(i * 12.9898) * 0.012; // ±12 ms
      machine.follow({ beat: ((ctx.currentTime - start + jitter) * bpm) / 60, bpm });
      ctx.currentTime += 0.05;
    }
    assert.ok(hits.length > 55);
    for (const h of hits.slice(4)) {
      const beat = ((h.at - start) * bpm) / 60;
      assert.ok(Math.abs(beat - Math.round(beat)) * 60 / bpm < 0.006, `kick ${((beat - Math.round(beat)) * 60000) / bpm} ms off`);
    }
    for (let i = 1; i < hits.length; i++) near(hits[i].at - hits[i - 1].at, 60 / bpm, 0.004);
    assert.equal(bus.carve[0].value, 160, 'the song lost its low end');
  });

  test('runs on when the next song takes over, and lets the songs back when it rests', () => {
    const { ctx, bus, hits } = studio();
    const machine = createDrumMachine({ context: ctx, openBus: () => bus });
    machine.setPart(part);
    const run = (n, beatAt) => { for (let i = 0; i < n; i++) { machine.follow({ beat: beatAt(ctx.currentTime), bpm: 120 }); ctx.currentTime += 0.05; } };
    run(100, (t) => t * 2);
    run(100, (t) => t * 2 - 8.04); // other bar numbers, 20 ms apart
    for (let i = 1; i < hits.length; i++) near(hits[i].at - hits[i - 1].at, 0.5, 0.011);
    const before = hits.length;
    machine.rest(1);
    assert.equal(machine.playing, false);
    assert.ok(hits.length < before, 'hits that were not heard yet are taken back');
    assert.deepEqual([bus.carve[0].calls.at(-1)[1], bus.pump.calls.at(-1)[1], bus.level.calls.at(-1)[1]], [20, 1, 1]);
  });

  test('a jump in the song: it stops and comes back in', () => {
    const { ctx, bus, hits } = studio();
    const machine = createDrumMachine({ context: ctx, openBus: () => bus });
    machine.setPart(part);
    for (let i = 0; i < 200; i++) { machine.follow({ beat: ctx.currentTime * 2 + (i > 100 ? 0.5 : 0), bpm: 120 }); ctx.currentTime += 0.05; }
    const late = hits.at(-1).at * 2 + 0.5;
    near(late, Math.round(late), 0.02);
  });
});

test('beat layer: no drums until the beat was heard; silent while the song is', () => {
  const { ctx, bus } = studio();
  let tick = null, known = false, playing = true, clash = false;
  const heard = [];
  const layer = createBeatLayer({
    engine: { context: ctx, songBus: () => bus }, rate: () => 1.27, isMixing: () => false, isClashing: () => clash, isPlaying: () => playing,
    sound: { heard: () => ctx.currentTime * 1.27, known: () => known, level: () => 0.1, listen: (d, s) => heard.push(s) },
    timers: { setInterval: (fn) => { tick = fn; return 1; }, clearInterval: () => { tick = null; } },
  });
  const s = song();
  const run = (n) => { for (let i = 0; i < n; i++) { tick(); ctx.currentTime += 0.05; } };
  layer.start('A', s, { style: 'techno', fit: fitRestyle(s, 'techno'), intensity: 0.5 });
  run(40);
  assert.equal(layer.playing, false);
  assert.ok(heard.length > 0, 'it listens for the beat');
  known = true;
  run(10);
  assert.equal(layer.playing, true);
  playing = false;
  run(1);
  assert.equal(layer.playing, false);
  playing = true;
  run(2);
  clash = true;
  run(1);
  assert.equal(layer.playing, false, 'a mix of two tempos');
  clash = false;
  run(2);
  known = false;
  run(200);
  assert.equal(layer.playing, true, 'a hard to hear passage');
  run(600);
  assert.equal(layer.playing, false, 'lost it for good');
  layer.stop();
  assert.equal(tick, null);
});

// --- the DJ -----------------------------------------------------------------------------------------------

const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };

async function dj({ restyle = true, change = () => ({}) } = {}) {
  const tracks = Array.from({ length: 8 }, (_, i) => song({ id: `t${i}`, title: `T${i}`, artist: `X${i}`, bpm: 96 + i, ...change(i) }));
  const loads = [], styled = [], transitions = [];
  const decks = { A: 0, B: 0 };
  const performer = {
    capabilities: { tempo: true, eq: true, fx: true, restyle },
    load: async (deck, track, o) => { loads.push({ deck, track, ...o }); decks[deck] = o.cue; },
    play() {}, stop() {}, pause() {}, resume() {}, automate() {}, onError() {}, onEnded() {},
    position: (d) => decks[d], duration: () => 200, isPlaying: () => true,
    runTransition: async (plan) => { transitions.push(plan); },
    restyle: (deck, o) => styled.push({ deck, ...o }), drumming: () => true,
  };
  const clock = { t: 1e6, now() { return this.t; } };
  const catalog = { id: 'local', capabilities: { tempo: true, eq: true, fx: true }, discover: async () => tracks, prepare: async (t) => t };
  const session = new DJSession({ catalog, performer, clock, rng: () => 0.5, log() {} });
  await session.start({ moodId: 'techno' });
  await flush();
  return { session, loads, styled, transitions, decks };
}

describe('session: techno style', () => {
  test('switching it on changes the playing song and prepares the next one at its new speed', async () => {
    const { session, loads, styled, transitions, decks } = await dj();
    assert.deepEqual(session.getState().restyle, { style: null, available: true, state: 'off', bpm: null });
    assert.equal(styled.length, 0, 'nothing is touched while it is off');
    const bpm = loads[0].track.bpm;
    await session.setRestyle('techno');
    await flush();
    near(styled[0].rate, 127 / bpm, 1e-4);
    assert.ok(styled[0].over > 0 && styled[0].fit.ok);
    const next = loads.at(-1);
    near(next.rate * next.track.bpm, 127, 0.1);
    assert.deepEqual(session.getState().restyle, { style: 'techno', available: true, state: 'on', bpm: 127 });

    decks.A = 199;
    session.tick();
    await flush();
    assert.equal(transitions.length, 1);
    near(transitions[0].settle.rate, 127 / next.track.bpm, 1e-4);
    const took = styled.at(-1);
    assert.equal(took.deck, 'B');
    assert.equal(took.over, null, 'it came in at the right speed');

    await session.setRestyle(null);
    await flush();
    assert.deepEqual([styled.at(-1).fit, styled.at(-1).rate], [null, 1]);
    assert.equal(loads.at(-1).track.bpm * loads.at(-1).rate <= 110, true, 'the next song is planned at its own speed again');
  });

  test('songs that cannot take the style are only picked when nothing else is left', async () => {
    const { session, loads } = await dj({ change: (i) => (i === 5 ? {} : { meter: 3, meterConfidence: 0.9 }) });
    await session.setRestyle('techno');
    await flush();
    assert.ok(loads.some((l) => l.track.id === 't5'));
    if (loads[0].track.id !== 't5') assert.equal(loads.at(-1).track.id, 't5');
  });

  test('refused where the player cannot do it, and for unknown styles', async () => {
    const { session } = await dj({ restyle: false });
    await assert.rejects(session.setRestyle('techno'), { message: RESTYLE_UNSUPPORTED });
    await assert.rejects(session.setRestyle('polka'), /Unknown style/);
    assert.equal(session.getState().restyle.available, false);
  });

  test('the command, and it stays on when the music source changes', async () => {
    const make = () => ({ calls: [], on() {}, off() {}, getState: () => ({}), setIntensity() {}, async setRestyle(s) { this.calls.push(s); } });
    const first = make(), second = make();
    const controller = createController({ session: first, profiles });
    assert.deepEqual(await controller.dispatch('setStyle', { style: 'techno' }), { ok: true, result: { style: 'techno' } });
    assert.equal((await controller.dispatch('setStyle', { style: 'polka' })).ok, false);
    controller.attachSession(second);
    assert.deepEqual([first.calls, second.calls], [['techno'], ['techno']]);
  });
});

test('beat layer: holds its beat while the song jumps back underneath a loop', () => {
  const { ctx, bus } = studio();
  let jump = 0;
  let tick = null;
  const layer = createBeatLayer({
    engine: { context: ctx, songBus: () => bus }, rate: () => 1, isMixing: () => false, isPlaying: () => true,
    sound: { heard: () => ctx.currentTime - jump, known: () => true, level: () => 0.1, listen() {} },
    timers: { setInterval: (fn) => { tick = fn; return 1; }, clearInterval: () => { tick = null; } },
  });
  const s = song({ structure: { ...song().structure, beatOffset: 0 } });
  let stopped = 0;
  const run = (n) => { for (let i = 0; i < n; i++) { tick(); if (!layer.playing) stopped++; ctx.currentTime += 0.05; } };
  layer.start('A', s, { style: 'techno', fit: { ok: true, rate: 1, fold: 1, bpm: 100 }, intensity: 0.5 });
  run(60);
  stopped = 0;
  layer.hold(true);
  jump = 50.37; // the song is somewhere else for a moment (a seek on its way)...
  run(30);
  jump = 48; // ...and lands 20 bars back, on the beat
  layer.hold(false);
  run(60);
  assert.equal(stopped, 0, 'the drums never stopped');
  jump = 48.3; // half a beat off
  run(30);
  assert.ok(stopped > 0, 'without the hold a song off the beat stops them');
});
