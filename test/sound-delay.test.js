// YouTube Music full mixing: the sound of a deck tab arrives later than the tab reports. src/audio/beatLag.js measures
// by how much, src/providers/soundDelay.js and the capture performer act on it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLagTracker, measureBeatLag } from '../src/audio/beatLag.js';
import { createCapturePerformer } from '../src/providers/capturePerformer.js';
import { beatPhaseError } from '../src/audio/dsp-curves.js';
import { createFakeClock, createFakeBridge, createCaptureEngine, flush, run } from './providers-capture-fakes.js';

const SR = 8000;
/** Kick drum at track time `p` for a beat grid, with a softer hat on the off-beat. */
function drums(p, beat, offset) {
  const since = (((p - offset) % beat) + beat) % beat;
  const off = (((p - offset - beat / 2) % beat) + beat) % beat;
  return 0.8 * Math.exp(-since * 25) * Math.sin(2 * Math.PI * 60 * since) + 0.1 * Math.exp(-off * 80) * Math.sin(2 * Math.PI * 2300 * off);
}

test('measureBeatLag finds how far the beats are behind the report, at any tempo and rate', () => {
  for (const [bpm, rate, lag] of [[126, 1, 0.08], [126, 1, 0.2], [174, 1, 0.12], [90, 1.04, 0.15], [124, 0.97, 0], [128, 1, -0.03]]) {
    const beat = 60 / bpm, position = 63.21, offset = 0.37;
    const samples = Float32Array.from({ length: 6 * SR }, (_, i) => drums(position + (i / SR - lag) * rate, beat, offset));
    const m = measureBeatLag(samples, { sampleRate: SR, position, rate, beatInterval: beat, beatOffset: offset });
    assert.ok(m.confidence > 0.5, `${bpm} BPM: confident (${m.confidence})`);
    assert.ok(Math.abs(m.lag - lag) < 0.012, `${bpm} BPM, ${lag} s: measured ${m.lag}`);
  }
});

test('measureBeatLag: silence, steady noise and too short recordings give nothing to act on', () => {
  const o = { sampleRate: SR, position: 10, beatInterval: 0.5, beatOffset: 0 };
  assert.equal(measureBeatLag(new Float32Array(6 * SR), o), null);
  assert.equal(measureBeatLag(new Float32Array(SR), o), null);
  let seed = 7;
  const noise = Float32Array.from({ length: 6 * SR }, () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; });
  const m = measureBeatLag(noise, o);
  const tracker = createLagTracker();
  tracker.add(m);
  assert.equal(tracker.value, null);
});

test('the tracker only believes measurements that agree', () => {
  const t = createLagTracker();
  const add = (lag, confidence = 0.6) => t.add({ lag, confidence });
  assert.equal(add(0.1), null, 'one is not enough');
  assert.ok(Math.abs(add(0.11) - 0.105) < 1e-9);
  assert.ok(Math.abs(add(0.28) - 0.105) < 1e-9, 'an outlier changes nothing');
  add(0.2, 0.1);
  assert.ok(Math.abs(t.value - 0.105) < 1e-9, 'unsure ones are ignored');
  add(0.02); add(0.17);
  assert.equal(t.value, null, 'no majority: no value');
  t.reset(0.09);
  assert.equal(t.expected, 0.09);
});

// --- the whole performer, with tabs that start late and sound late ------------------------------------------

const LAG = { A: 0.14, B: 0.07 };
const START_S = 0.25;
const BEATS = { A: { bpm: 120, offset: 0.2 }, B: { bpm: 120, offset: 0.35 } };
const song = (id, deck) => ({
  id, videoId: id, title: id, artist: 'X', duration: 240, bpm: BEATS[deck].bpm, estimated: false,
  structure: { beatOffset: BEATS[deck].offset, introEnd: 8, outroStart: 200, drops: [], breakdowns: [], phraseBeats: 32 },
});

function studio() {
  const clock = createFakeClock(1000);
  const bridge = createFakeBridge(clock);
  const engine = createCaptureEngine(clock, { sampleRate: SR });
  // What each tab plays, sampled every 5 ms; the sound is LAG behind it.
  const trace = { A: [], B: [] };
  const t0 = clock.now();
  const sample = () => { for (const d of ['A', 'B']) trace[d].push(bridge.position(d)); };
  sample();
  clock.setInterval(sample, 5);
  const heard = (deck, seconds) => {
    const k = Math.min(trace[deck].length - 1.001, Math.max(0, (((seconds - LAG[deck]) * 1000) - t0) / 5)), i = Math.floor(k);
    return trace[deck][i] + (trace[deck][i + 1] - trace[deck][i]) * (k - i);
  };
  const play = bridge.play;
  bridge.play = (deck) => new Promise((resolve, reject) => clock.setTimeout(() => play(deck).then(resolve, reject), START_S * 1000));
  for (const deck of ['A', 'B']) {
    engine.decks[deck].record = ({ seconds }) => new Promise((resolve) => {
      const startTime = clock.now() / 1000;
      clock.setTimeout(() => {
        const x = Float32Array.from({ length: Math.round(seconds * SR) }, (_, i) => drums(heard(deck, startTime + i / SR), 60 / BEATS[deck].bpm, BEATS[deck].offset));
        resolve(Object.assign(x, { sampleRate: SR, startTime }));
      }, seconds * 1000 + 20);
    });
  }
  const performer = createCapturePerformer({ bridge, engine, timers: clock, log() {} });
  return { clock, bridge, engine, performer, heard };
}

const plan = (outStart, inDeck) => ({
  style: 'bassSwap', outStart, inCue: BEATS[inDeck].offset + 8, inRate: 1, duration: 16, beat: 0.5, settle: null,
  events: [
    { t: 0, deck: 'in', param: 'play' }, { t: 0, deck: 'in', param: 'gain', value: 0, ramp: 'set' }, { t: 4, deck: 'in', param: 'gain', value: 1, ramp: 'linear' },
    { t: 12, deck: 'out', param: 'eqLow', value: -40, ramp: 'set' }, { t: 16, deck: 'out', param: 'gain', value: 0, ramp: 'linear' }, { t: 16, deck: 'out', param: 'stop' },
  ],
});

test('capture performer: cuts land on the beat that is heard, and the next tab is started early enough', async () => {
  const { clock, bridge, engine, performer, heard } = studio();
  const seconds = () => clock.now() / 1000;
  await performer.load('A', song('aaaaaaaaaaa', 'A'), { cue: 0 });
  performer.play('A');
  await flush(5);
  await run(clock, 60_000, 50); // time to listen to the deck
  let from = 'A', to = 'B';
  const results = [];
  for (let mix = 0; mix < 3; mix++) {
    await performer.load(to, song(to === 'A' ? 'aaaaaaaaaaa' : 'bbbbbbbbbbb', to), { cue: plan(0, to).inCue });
    const { offset } = BEATS[from];
    const outStart = offset + 0.5 * Math.ceil((bridge.position(from) - offset + performer.capabilities.lead) / 0.5);
    while (bridge.position(from) < outStart - performer.capabilities.lead) await run(clock, 50, 50);
    const low = engine.decks[from].params.eqLow;
    low.calls.length = 0;
    const done = performer.runTransition(plan(outStart, to), { from, to });
    await flush(5);
    const swapAt = low.calls.find((c) => c[0] === 'set' && c[1] === -40)[2];
    while (seconds() < swapAt - 10) await run(clock, 50, 50); // two seconds into the mix
    const early = beatPhaseError(heard(from, seconds()), BEATS[from], heard(to, seconds()), BEATS[to]);
    while (seconds() < swapAt) await run(clock, 50, 50);
    await run(clock, 300, 50);
    const beats = (heard(from, swapAt) - offset) / 0.5;
    const locked = beatPhaseError(heard(from, swapAt), BEATS[from], heard(to, swapAt), BEATS[to]);
    results.push({ swap: Math.abs(beats - Math.round(beats)) * 500, early: Math.abs(early) * 500, locked: Math.abs(locked) * 500 }); // ms
    await run(clock, 6000, 50);
    await done;
    await run(clock, 40_000, 50);
    [from, to] = [to, from];
  }
  for (const [i, r] of results.entries()) {
    assert.ok(r.swap < 20, `mix ${i + 1}: the swap is ${r.swap.toFixed(0)} ms off the heard beat`);
    assert.ok(r.locked < 25, `mix ${i + 1}: the beats are ${r.locked.toFixed(0)} ms apart at the swap`);
  }
  for (const r of results.slice(1)) assert.ok(r.early < 45, `once it knows the tabs, the beats fit from the start (${r.early.toFixed(0)} ms)`);
  performer.dispose();
});
