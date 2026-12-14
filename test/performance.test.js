// The performance planner (src/engine/performance.js), the beat looper (src/audio/looper.js) and the aligned start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planTransition, STYLES } from '../src/engine/transitions.js';
import { planPerformance, assessPair, flashOf, MOVES } from '../src/engine/performance.js';
import { hasLowClash } from '../src/engine/fxAutomation.js';
import { createLooperCore } from '../src/audio/looper.js';
import { alignedStart, rebaseEvents } from '../src/providers/common.js';
import { journeyFromMood, setMoment, targetAt } from '../src/engine/journey.js';
import { createTasteModel } from '../src/engine/taste.js';
import { splitPlan, gainAt, gainLane } from '../extension-ytm/src/performer/planSplit.js';

const structure = (o = {}) => ({ beatOffset: 0.4, introEnd: 15.638, outroStart: 190.876, drops: [], breakdowns: [], phraseBeats: 32, ...o });
const track = (id, { s, ...o } = {}) => ({
  id, duration: 210, bpm: 126, key: '8A', energy: 0.6, estimated: false, structure: structure(s), ...o,
});
const ALL = { tempo: true, eq: true, fx: true, loops: true, reverb: true };

/** A varied set of pairs: tempos, keys, energies, short and long outros, with and without intro / drop. */
function* pairs(n) {
  for (let i = 0; i < n; i++) {
    const a = track(`a${i}`, { bpm: 122 + (i % 9), energy: 0.4 + (i % 5) / 10, duration: 196 + (i % 5) * 6 });
    const b = track(`b${i}`, {
      bpm: i % 7 === 0 ? 174 : 124 + (i % 5), key: ['8A', '9A', '2B'][i % 3], energy: 0.35 + (i % 4) / 6,
      s: { introEnd: i % 4 ? 15.638 : 0.4, drops: i % 5 ? [] : [30.876] },
    });
    yield { a, b, i, options: { capabilities: { ...ALL, loops: i % 10 !== 0 }, intensity: (i % 11) / 10 } };
  }
}

test('every performance is a valid, safe transition plan', () => {
  for (const { a, b, i, options } of pairs(500)) {
    const p = planPerformance(a, b, { ...options, seed: i });
    const at = `pair ${i}: ${p?.reason}`;
    assert.ok(p, `pair ${i} has a plan`);
    assert.ok(STYLES.includes(p.style), at);
    assert.ok(p.events.every((e) => Number.isFinite(e.t) && e.t >= 0 && Number.isFinite(e.value)), at);
    assert.ok(p.events.every((e, k, all) => k === 0 || e.t >= all[k - 1].t), `${at}: in order`);
    assert.equal(p.events.filter((e) => e.param === 'play').length, 1, at);
    assert.equal(p.events.at(-1).param, 'stop', `${at}: the outgoing deck is stopped last`);
    assert.equal(hasLowClash(p.events), false, `${at}: one bass line at a time`);
    assert.ok(p.outStart >= a.structure.introEnd - 1e-3 && p.inCue >= 0, at);
    const final = (deck, param, neutral) => p.events.filter((e) => e.deck === deck && e.param === param).at(-1)?.value ?? neutral;
    for (const [param, neutral] of [['gain', 1], ['eqLow', 0], ['eqMid', 0], ['eqHigh', 0], ['hpf', 20], ['lpf', 20000]]) {
      assert.equal(final('in', param, neutral), neutral, `${at}: the new track ends up untouched (${param})`);
    }
    assert.equal(final('master', 'bassPunch', 0), 0, at);
    if (!options.capabilities.loops) assert.ok(!p.events.some((e) => e.param === 'loop'), `${at}: no looper, no loops`);
    // The current track may only run out under a loop (or once it is silent).
    const silentAt = p.events.filter((e) => e.deck === 'out' && e.param === 'gain' && e.value === 0).at(-1).t;
    if (!p.hold) assert.ok(p.outStart + silentAt <= a.duration + 1e-3, `${at}: nothing left to play`);
    for (const e of p.events) if (e.param === 'loop') assert.ok(e.value >= 0 && e.value <= 11.5, at);
  }
});

test('the handover sits on the outgoing beat grid and the incoming energy lands on it', () => {
  for (const { a, b, i, options } of pairs(200)) {
    const p = planPerformance(a, b, { ...options, seed: i });
    const beats = (p.outStart + p.handover - a.structure.beatOffset) / (60 / a.bpm);
    assert.ok(Math.abs(beats - Math.round(beats)) < 0.01, `pair ${i}: on a beat (${beats})`);
    assert.equal(Math.round(beats) % 4, 0, `pair ${i}: on a downbeat`);
  }
  const a = track('a', { energy: 0.5 });
  const b = track('b', { energy: 0.9, s: { drops: [0.4 + 64 * (60 / 126)] } });
  for (let seed = 0; seed < 30; seed++) {
    const p = planPerformance(a, b, { capabilities: ALL, intensity: 0.8, seed });
    const play = p.events.find((e) => e.param === 'play').t;
    assert.ok(Math.abs(p.inCue + (p.handover - play) - b.structure.drops[0]) < 0.01, 'the drop lands on the handover');
  }
});

test('a set does not repeat itself', () => {
  const memory = [];
  const signatures = [];
  for (let i = 0; i < 40; i++) {
    const p = planPerformance(track(`a${i}`), track(`b${i}`), { capabilities: ALL, intensity: 0.6, memory: memory.slice(0, 6), seed: i });
    memory.unshift(p.moves);
    signatures.push(Object.values(p.moves).join('+'));
  }
  const repeats = signatures.filter((s, i) => signatures.slice(Math.max(0, i - 4), i).includes(s)).length;
  assert.ok(repeats <= 1, `${repeats} combinations came back within four transitions`);
  assert.ok(new Set(signatures).size >= 25, `${new Set(signatures).size} different combinations in 40 transitions`);
  for (const [slot, names] of Object.entries(MOVES)) {
    const used = new Set(memory.map((m) => m[slot]));
    assert.ok(used.size >= Math.min(3, names.length), `${slot}: ${[...used]}`);
  }
});

test('the same pair at the same point of a set is planned the same way', () => {
  const plan = () => planPerformance(track('a'), track('b'), { capabilities: ALL, intensity: 0.7, seed: 3 });
  assert.deepEqual(plan(), plan());
});

test('decisions follow the music', () => {
  const share = (test, a, b, intensity = 0.6) => {
    let n = 0;
    for (let seed = 0; seed < 300; seed++) n += test(planPerformance(a, b, { capabilities: ALL, intensity, seed }).moves) ? 1 : 0;
    return n / 300;
  };
  const bars = Math.floor(209 / (240 / 126));
  const mix = (repeat, tone) => ({ origin: 0.4, barLen: 240 / 126, low: Array(bars).fill(0.6), tone: Array(bars).fill(tone), repeat: Array(bars).fill(repeat), grooveIn: null, grooveOut: null });
  const looped = (m) => m.setup === 'outroLoop';
  assert.ok(share(looped, track('a', { mix: mix(0.9, 0.2) }), track('b')) > 2 * share(looped, track('a', { mix: mix(0.2, 0.9) }), track('b')),
    'a repetitive ending gets looped, a melodic one does not');
  const flashy = (m) => ['roll'].includes(m.tension) || m.entry === 'chops' || ['chops', 'stutter'].includes(m.exit);
  assert.equal(share(flashy, track('a'), track('b'), 0.2), 0, 'a calm set stays calm');
  assert.ok(share(flashy, track('a'), track('b'), 0.9) > 0.3, 'an intense one performs');
  assert.equal(assessPair(track('a', { energy: 0.4 }), track('b', { energy: 0.8 })).goal, 'up');
});

test('planTransition performs only when asked to, and keeps its recipes as the fallback', () => {
  const a = track('a'), b = track('b');
  const perform = { memory: [], seed: 1 };
  assert.equal(planTransition(a, b, { capabilities: ALL }).moves, undefined);
  assert.ok(planTransition(a, b, { capabilities: ALL, perform }).moves);
  assert.equal(planTransition(a, b, { capabilities: ALL, perform, style: 'filter' }).moves, undefined);
  assert.equal(planTransition(a, b, { capabilities: ALL, perform, quick: true }).moves, undefined);
  assert.equal(planTransition(a, b, { capabilities: {}, perform }).moves, undefined);
  assert.equal(planTransition(a, { ...b, estimated: true }, { capabilities: ALL, perform }).moves, undefined);
  assert.equal(planTransition({ ...a, meter: 3 }, b, { capabilities: ALL, perform }).moves, undefined);
});

test('plan B ends with the new track alone, whatever was going on', () => {
  for (const { a, b, i, options } of pairs(200)) {
    const { bailout, handover } = planPerformance(a, b, { ...options, seed: i });
    if (!bailout) continue;
    assert.ok(bailout.at < handover && bailout.events.every((e, k, all) => e.t >= (all[k - 1]?.t ?? bailout.at)));
    const last = (deck, param) => bailout.events.filter((e) => e.deck === deck && e.param === param).at(-1);
    assert.equal(last('in', 'gain').value, 1);
    assert.equal(last('in', 'eqLow').value, 0);
    assert.equal(last('out', 'gain').value, 0);
    assert.equal(hasLowClash(bailout.events), false);
  }
});

test('the YouTube Music extension can play every performance: nothing it lacks is used, nothing is lost', () => {
  const extension = { tempo: true, eq: true, fx: true }; // no looper, no reverb
  for (const { a, b, i, options } of pairs(300)) {
    const p = planPerformance(a, b, { ...options, capabilities: extension, seed: i });
    const at = `pair ${i}: ${p.reason}`;
    const split = splitPlan(p, { from: 'A', to: 'B', startEpochMs: 0 });
    const master = p.events.filter((e) => e.deck === 'master').length;
    assert.equal(split.A.length + split.B.length + split.actions.length, p.events.length + master, `${at}: an event was dropped`);
    assert.ok(gainAt(gainLane(split.A), split.stopEpochMs - 1) < 0.01, `${at}: the old track is silent before it stops`);
    assert.equal(gainAt(gainLane(split.B), split.stopEpochMs), 1, at);
  }
});

// --- looper -------------------------------------------------------------------------------------------------

function runLooper(input, loopAt, sampleRate = 1000) {
  const core = createLooperCore({ sampleRate, maxSeconds: 2, channels: 1 });
  const out = new Float32Array(input.length);
  for (let i = 0; i < input.length; i += 10) {
    const block = [new Float32Array(10)];
    core.process([input.subarray(i, i + 10)], block, Float32Array.from({ length: 10 }, (_, k) => loopAt(i + k)), 10);
    out.set(block[0], i);
  }
  return out;
}

test('looper: transparent when off, repeats what was heard when on, back on the beat afterwards', () => {
  const input = Float32Array.from({ length: 2000 }, (_, i) => Math.sin(i * 0.37) * 0.5);
  assert.deepEqual(runLooper(input, () => 0), input);
  const out = runLooper(input, (i) => (i >= 500 && i < 1200 ? 0.2 : 0));
  for (let i = 510; i < 1200; i++) {
    const heard = 300 + ((i - 500) % 200); // the 200 ms before the loop was switched on
    if ((i - 500) % 200 > 8) assert.ok(Math.abs(out[i] - input[heard]) < 1e-6, `sample ${i}`);
  }
  assert.deepEqual(out.slice(1210), input.slice(1210), 'slip mode: the track went on underneath');
});

test('looper: halving the length makes a roll; a loop outlives its source; too little heard = live', () => {
  const input = Float32Array.from({ length: 2000 }, (_, i) => (i < 600 ? Math.sin(i * 0.21) : 0));
  const out = runLooper(input, (i) => (i < 600 ? 0 : i < 1000 ? 0.2 : 0.1));
  for (let i = 1010; i < 1900; i++) if ((i - 1000) % 100 > 8) assert.ok(Math.abs(out[i] - out[i - 100]) < 1e-6, `sample ${i}`);
  assert.ok(Math.max(...out.slice(1500)) > 0.5, 'still sounding long after the source went silent');
  const early = runLooper(input, () => 1.5);
  assert.ok(Math.abs(early[100] - input[100]) < 1e-6);
});

// --- starting on the beat -----------------------------------------------------------------------------------

test('alignedStart puts beat 0 on the outgoing grid, or whole beats later when it is too late', () => {
  const plan = { outStart: 100, beat: 0.5 };
  assert.ok(Math.abs(alignedStart(plan, { now: 10, position: 99.7, lead: 0.05 }) - 10.3) < 1e-9);
  assert.ok(Math.abs(alignedStart(plan, { now: 10, position: 99.7, rate: 2, lead: 0.05 }) - 10.15) < 1e-9, 'deck runs at double speed');
  const late = alignedStart(plan, { now: 10, position: 100.2, lead: 0.05 });
  assert.ok(Math.abs(late - 10.3) < 1e-9, 'one beat later');
  assert.equal(alignedStart(plan, { now: 10, position: 50, lead: 0.05 }), 10.05, 'not about this moment: at once');
  assert.equal(alignedStart({ outStart: 100 }, { now: 10, position: 99.7, lead: 0.05 }), 10.05, 'no beat known: at once');
  assert.deepEqual(rebaseEvents([{ t: 4, value: 1 }, { t: 6, value: 2 }], 10, 15), [{ t: 0, value: 1 }, { t: 1, value: 2 }]);
});

// --- the whole night, and what the listener thinks of the mixes ---------------------------------------------


/** Plays a 2 h journey with one mix every 4 minutes → per mix { min, phase, flash }. */
function night(journey, seed, intensity = 0.5) {
  const out = [];
  let memory = [];
  for (let min = 4; min < journey.durationMin; min += 4) {
    const i = min + seed * 1000;
    const now = targetAt(journey, min).energy;
    const a = track(`a${i}`, { energy: now });
    const b = track(`b${i}`, { energy: targetAt(journey, min + 4).energy, bpm: 124 + (i % 4), key: ['8A', '9A', '2B'][i % 3] });
    const moment = setMoment(journey, min);
    const p = planPerformance(a, b, { capabilities: ALL, intensity, memory, moment, seed: i });
    memory = [p.moves, ...memory].slice(0, 6);
    out.push({ min, phase: moment.phase, flash: flashOf(p.moves) });
  }
  return out;
}
const mean = (list) => list.reduce((s, v) => s + v, 0) / list.length;

test('a whole night: smooth while it warms up, a breath before the peak, big moments at the peak', () => {
  const journey = journeyFromMood('techno', { durationMin: 120 });
  const all = Array.from({ length: 30 }, (_, seed) => night(journey, seed));
  const of = (phase) => all.flat().filter((m) => m.phase === phase).map((m) => m.flash);
  const first = all.map((n) => n[0].flash);
  assert.ok(of('peak').length > 30 && of('before').length > 30);
  assert.ok(Math.max(...of('before')) <= 0.5, 'nothing big right before the peak');
  assert.ok(mean(of('peak')) > 2 * mean(first), `peak ${mean(of('peak'))}, start ${mean(first)}`);
  assert.ok(mean(of('peak')) > 2 * mean(of('before')));
  for (const n of all) {
    assert.ok(n.some((m) => m.phase === 'peak' && m.flash >= 2), 'every peak gets a big moment');
    for (let i = 1; i < n.length; i++) assert.ok(!(n[i].flash >= 2 && n[i - 1].flash >= 2), 'never two in a row');
  }
});

test('setMoment: calm journeys stay calm, flat ones are steady, odd input is fine', () => {
  const peakOf = (mood) => {
    const j = journeyFromMood(mood, { durationMin: 60 });
    return Math.max(...Array.from({ length: 60 }, (_, m) => setMoment(j, m).level));
  };
  assert.ok(peakOf('chill') < peakOf('techno') - 0.1, `${peakOf('chill')} < ${peakOf('techno')}`);
  const flat = { durationMin: 60, segments: [{ from: 0, to: 1, energy: [0.6, 0.62], bpm: [120, 124], genres: ['house'] }] };
  assert.equal(setMoment(flat, 10).phase, 'steady');
  assert.equal(setMoment(null, 10), null);
  for (const m of [-5, 0, 59.9, 60, 500]) assert.ok(setMoment(flat, m).level >= 0 && setMoment(flat, m).level <= 1);
});

test('moves in mixes the listener liked come more often, disliked ones less, none disappears', () => {
  const taste = createTasteModel();
  const count = (liking) => {
    let n = 0;
    for (let i = 0; i < 400; i++) {
      const p = planPerformance(track(`a${i}`), track(`b${i}`, { key: '9A' }), { capabilities: ALL, intensity: 0.6, liking, seed: i });
      if (p.moves.entry === 'percussion') n++;
    }
    return n;
  };
  const before = count((s, m) => taste.moveWeight(s, m));
  for (let i = 0; i < 4; i++) taste.rateMix({ entry: 'percussion' }, true);
  const liked = count((s, m) => taste.moveWeight(s, m));
  for (let i = 0; i < 12; i++) taste.rateMix({ entry: 'percussion' }, false);
  const disliked = count((s, m) => taste.moveWeight(s, m));
  assert.ok(liked > before * 1.2 && disliked < before * 0.8 && disliked > 0, `${disliked} < ${before} < ${liked}`);
});
