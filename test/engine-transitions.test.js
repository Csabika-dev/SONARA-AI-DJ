import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  chooseStyle, planTransition, planInstantStart, describeTransition, phraseGrid, beatLength, snap, isAnalysed, STYLES,
} from '../src/engine/transitions.js';
import { planDropBuild, hasLowClash } from '../src/engine/fxAutomation.js';

const FULL = { tempo: true, eq: true, fx: true };
const VOLUME_ONLY = { tempo: false, eq: false, fx: false };

const structure = (o = {}) => ({ beatOffset: 0.4, introEnd: 30, outroStart: 300, drops: [90], breakdowns: [], phraseBeats: 32, ...o });
const track = (o = {}) => ({
  id: o.id || 'x', title: 'Track', artist: 'Artist', duration: 360, genres: ['techno'], bpm: 128, key: '8A', energy: 0.6,
  estimated: false, structure: structure(o.structure), ...o, ...(o.structure === null ? { structure: null } : {}),
});
const A = (o = {}) => track({ id: 'a', title: 'Alpha', ...o });
const B = (o = {}) => track({ id: 'b', title: 'Strobe', structure: structure({ beatOffset: 0.25, drops: [150] }), ...o });

// Plan times are rounded to the millisecond.
const isInteger = (x) => Math.abs(x - Math.round(x)) < 1e-3;

function assertPlanInvariants(plan) {
  const { events } = plan;
  for (let i = 1; i < events.length; i++) assert.ok(events[i].t >= events[i - 1].t, 'events sorted by t');
  const firstIn = events.find((e) => e.deck === 'in');
  assert.equal(firstIn.param, 'play', 'the in deck starts with play');
  const last = events.at(-1);
  assert.deepEqual([last.deck, last.param], ['out', 'stop'], 'plan ends with stop on out');
  assert.equal(events.filter((e) => e.param === 'play').length, 1);
  assert.equal(events.filter((e) => e.param === 'stop').length, 1);
  for (const e of events) {
    assert.ok(['out', 'in', 'master'].includes(e.deck));
    assert.ok(['set', 'linear', 'exp'].includes(e.ramp));
    if (e.param === 'gain') assert.ok(e.value >= 0 && e.value <= 1);
    if (/^eq/.test(e.param)) assert.ok(e.value >= -40 && e.value <= 6);
    if (e.param === 'hpf' || e.param === 'lpf') assert.ok(e.value >= 20 && e.value <= 20000);
    if (e.param === 'echo') assert.ok(e.value >= 0 && e.value <= 1);
    if (e.param === 'bassPunch') assert.ok(e.deck === 'master' && e.value >= 0 && e.value <= 3);
  }
  assert.ok(plan.duration >= 0 && plan.outStart >= 0 && plan.inCue >= 0);
  assert.equal(plan.settle.rate, 1);
  assert.ok(typeof plan.label === 'string' && plan.label && typeof plan.reason === 'string');
}

describe('grid helpers', () => {
  test('beat length, phrase grid and snapping', () => {
    assert.equal(beatLength(A()), 60 / 128);
    assert.equal(beatLength(A({ structure: structure({ beatInterval: 0.5 }) })), 0.5);
    assert.equal(beatLength({}), 0.5);
    const g = phraseGrid(A());
    assert.equal(g.phrase, 32 * 60 / 128);
    assert.equal(g.offset, 0.4);
    assert.equal(phraseGrid(A({ structure: structure({ phraseBeats: 16 }) })).phraseBeats, 16);
    assert.equal(phraseGrid(A({ structure: null })).phraseBeats, 32);
    assert.equal(snap(10.1, 0, 2.5), 10);
    assert.equal(snap(10.1, 0, 2.5, 'ceil'), 12.5);
    assert.equal(snap(11.4, 0, 2.5, 'round'), 12.5);
    assert.equal(isAnalysed(A({ estimated: true })), false);
  });
});

describe('chooseStyle', () => {
  test('blend: tempos within reach, compatible keys, both analysed', () => {
    assert.equal(chooseStyle(A(), B({ bpm: 126, key: '9A' }), { capabilities: FULL }).style, 'blend');
  });

  test('bassSwap: tempos close but keys clash', () => {
    assert.equal(chooseStyle(A(), B({ bpm: 127, key: '2A' }), { capabilities: FULL }).style, 'bassSwap');
  });

  test('filter: tempos too far apart for stretching, similar energy', () => {
    const r = chooseStyle(A(), B({ bpm: 118 }), { capabilities: FULL });
    assert.equal(r.style, 'filter');
    assert.match(r.reason, /too far apart/);
    // Unanalysed tracks can't be beatmatched safely either.
    assert.equal(chooseStyle(A({ estimated: true }), B({ estimated: true }), { capabilities: FULL }).style, 'filter');
  });

  test('echoOut: big tempo jump, energy drop, or genre change', () => {
    assert.equal(chooseStyle(A(), B({ bpm: 90 }), { capabilities: FULL }).style, 'echoOut');
    assert.equal(chooseStyle(A({ energy: 0.8 }), B({ energy: 0.5 }), { capabilities: FULL }).style, 'echoOut');
    assert.equal(chooseStyle(A(), B(), { capabilities: FULL, energyDelta: -0.3 }).style, 'echoOut');
    assert.equal(chooseStyle(A(), B({ bpm: 120, genres: ['hip-hop'] }), { capabilities: FULL }).style, 'echoOut');
  });

  test('cut: high energy and B drops right at its start', () => {
    const b = B({ energy: 0.9, structure: structure({ beatOffset: 0.25, drops: [30.25] }) });
    assert.equal(chooseStyle(A({ energy: 0.85 }), b, { capabilities: FULL, intensity: 0.7 }).style, 'cut');
    assert.notEqual(chooseStyle(A({ energy: 0.85 }), b, { capabilities: FULL, intensity: 0.3 }).style, 'cut', 'not at low intensity');
    assert.notEqual(chooseStyle(A({ energy: 0.5 }), b, { capabilities: FULL, intensity: 0.7 }).style, 'cut', 'not at low energy');
  });

  test('crossfade whenever EQ is unavailable', () => {
    for (const b of [B(), B({ bpm: 90 }), B({ key: '2A' })]) {
      assert.equal(chooseStyle(A(), b, { capabilities: VOLUME_ONLY }).style, 'crossfade');
    }
    assert.equal(chooseStyle(A(), B(), {}).style, 'crossfade');
  });

  test('without tempo control only near-identical tempos blend', () => {
    assert.equal(chooseStyle(A(), B({ bpm: 125 }), { capabilities: { tempo: false, eq: true, fx: true } }).style, 'filter');
  });
});

describe('planTransition', () => {
  const scenarios = {
    blend: [A(), B({ bpm: 126, key: '9A' })],
    bassSwap: [A(), B({ bpm: 127, key: '2A' })],
    filter: [A(), B({ bpm: 118 })],
    echoOut: [A(), B({ bpm: 90 })],
    cut: [A({ energy: 0.85 }), B({ energy: 0.9, structure: structure({ beatOffset: 0.25, drops: [30.25] }) })],
  };

  for (const [style, [a, b]] of Object.entries(scenarios)) {
    test(`${style}: chosen automatically, invariants hold, phrase-aligned, no bass clash`, () => {
      const plan = planTransition(a, b, { capabilities: FULL, intensity: 0.7 });
      assert.equal(plan.style, style);
      assertPlanInvariants(plan);
      assert.equal(hasLowClash(plan.events), false, 'bass lines never overlap');
      const { offset, phrase, beat } = phraseGrid(a);
      const landing = plan.outStart + (style === 'echoOut' ? beat : 0);
      assert.ok(isInteger((landing - offset) / phrase), `lands on a phrase boundary (${landing})`);
      assert.ok(plan.outStart + plan.events.at(-1).t <= a.duration, 'finishes before A ends');
      assert.ok(plan.outStart >= a.structure.introEnd - 1e-9, 'never mixes out during the intro');
    });
  }

  test('blend overlaps 32 beats, starts at the outro, swaps bass at the half-phrase', () => {
    const a = A();
    const plan = planTransition(a, B({ bpm: 126, key: '9A' }), { capabilities: FULL });
    const beat = 60 / 128;
    assert.ok(Math.abs(plan.duration - 32 * beat) < 0.01);
    assert.ok(Math.abs(plan.outStart - (0.4 + 20 * 32 * beat)) < 0.01, 'phrase boundary at the outro start');
    assert.equal(plan.inCue, 0.25, "B starts on its first downbeat");
    assert.ok(Math.abs(plan.inRate - 128 / 126) < 0.001, 'B tempo-matched to A');
    assert.ok(plan.settle.over > 0 && Math.abs(plan.settle.after - plan.duration) < 0.01);
    const swapIn = plan.events.find((e) => e.deck === 'in' && e.param === 'eqLow' && e.value === 0);
    assert.ok(Math.abs(swapIn.t - 17 * beat) < 0.01);
  });

  test('bassSwap is a hard swap on the downbeat with mids lowered on both', () => {
    const plan = planTransition(A(), B({ key: '2A', bpm: 127 }), { capabilities: FULL });
    const swapT = plan.events.find((e) => e.deck === 'out' && e.param === 'eqLow').t;
    assert.ok(plan.events.some((e) => e.deck === 'in' && e.param === 'eqLow' && e.value === 0 && e.t === swapT && e.ramp === 'set'));
    assert.ok(plan.events.some((e) => e.deck === 'out' && e.param === 'eqMid' && e.value < 0));
    assert.ok(plan.events.some((e) => e.deck === 'in' && e.param === 'eqMid' && e.value < 0));
    assert.ok(Math.abs(plan.duration - 16 * 60 / 128) < 0.01);
  });

  test('filter sweeps a high-pass out and lifts a low-pass in', () => {
    const plan = planTransition(A(), B({ bpm: 118 }), { capabilities: FULL });
    assert.ok(plan.events.some((e) => e.deck === 'out' && e.param === 'hpf' && e.value >= 1000 && e.ramp === 'exp'));
    assert.ok(plan.events.some((e) => e.deck === 'in' && e.param === 'lpf' && e.value === 20000 && e.ramp === 'exp'));
    assert.equal(plan.inRate, 1, 'too far to stretch: B keeps its own tempo');
  });

  test('echoOut and cut', () => {
    const echo = planTransition(A(), B({ bpm: 90 }), { capabilities: FULL });
    assert.ok(echo.events.some((e) => e.deck === 'out' && e.param === 'echo' && e.value > 0.5));
    assert.equal(echo.inRate, 1);
    const [a, b] = scenarios.cut;
    const cut = planTransition(a, b, { capabilities: FULL, intensity: 1 });
    assert.equal(cut.inCue, 30.25, 'straight into the drop');
    const punch = cut.events.find((e) => e.param === 'bassPunch');
    assert.equal(punch.value, 3);
    assert.equal(describeTransition(cut, b), 'Straight cut into Strobe');
  });

  test('crossfade is equal-power and 8–14 s when EQ is unavailable', () => {
    const a = A({ estimated: true, structure: null, duration: 240 });
    const plan = planTransition(a, B({ estimated: true, structure: null }), { capabilities: VOLUME_ONLY, style: 'blend' });
    assert.equal(plan.style, 'crossfade', 'requested style is overridden without EQ');
    assertPlanInvariants(plan);
    assert.ok(plan.duration >= 8 && plan.duration <= 14);
    assert.ok(plan.events.every((e) => ['gain', 'play', 'stop'].includes(e.param)), 'volume only');
    const gains = {};
    for (const e of plan.events.filter((x) => x.param === 'gain')) (gains[e.t] ||= {})[e.deck] = e.value;
    for (const [t, g] of Object.entries(gains)) {
      assert.ok(Math.abs(g.in ** 2 + g.out ** 2 - 1) < 0.01, `equal power at ${t}`);
    }
    assert.equal(plan.inRate, 1);
    assert.equal(plan.inCue, 0);
    assert.equal(plan.outStart, 240 - plan.duration - 8, 'no structure: duration − overlap − 8');
    assert.equal(describeTransition(plan, { title: 'Strobe' }), 'Crossfade into Strobe');
  });

  test('without structure: outStart = duration − overlap − 8', () => {
    const a = A({ structure: null });
    const plan = planTransition(a, B(), { capabilities: FULL, style: 'filter' });
    assert.ok(Math.abs(plan.outStart - (360 - plan.events.at(-1).t - 8)) < 0.01);
  });

  test('skip / recovery: next bar line after `earliest`, shorter overlap', () => {
    const a = A();
    const b = B({ bpm: 126, key: '9A' });
    const plan = planTransition(a, b, { capabilities: FULL, earliest: 100, quick: true });
    const { offset, beat } = phraseGrid(a);
    assert.ok(plan.outStart >= 100 && plan.outStart < 100 + 4 * beat);
    assert.ok(isInteger((plan.outStart - offset) / (4 * beat)), 'on a bar line');
    assert.ok(plan.duration < planTransition(a, b, { capabilities: FULL }).duration);
    assert.equal(hasLowClash(plan.events), false);
  });

  test('short tracks: transition still fits, falls back to a bar line', () => {
    const a = A({ duration: 50, structure: structure({ introEnd: 5, outroStart: 45 }) });
    const plan = planTransition(a, B({ bpm: 126, key: '9A' }), { capabilities: FULL });
    assert.ok(plan.outStart + plan.events.at(-1).t <= 50 + 1e-6);
    assert.ok(plan.outStart >= 5);
  });

  test('every requested style yields a valid plan with eq', () => {
    for (const style of STYLES) {
      const plan = planTransition(A(), B(), { capabilities: FULL, style });
      assert.equal(plan.style, style);
      assertPlanInvariants(plan);
      if (style !== 'crossfade') assert.equal(hasLowClash(plan.events), false, style);
    }
  });

  test('planInstantStart and describeTransition', () => {
    const p = planInstantStart({ title: 'X' }, { inCue: 1.5 });
    assertPlanInvariants(p);
    assert.equal(p.inCue, 1.5);
    assert.equal(describeTransition({ style: 'blend' }, { title: 'Strobe' }), 'Smooth blend into Strobe');
    assert.equal(describeTransition({ style: 'bassSwap' }, {}), 'Bass swap into the next track');
  });
});

describe('fxAutomation', () => {
  const beat = 60 / 128;

  test('drop build: 4 bars before the drop, thin lows, restore with a decaying bass punch', () => {
    const t = A({ structure: structure({ drops: [90] }) });
    const build = planDropBuild(t, 10, { intensity: 0.7 });
    assert.ok(Math.abs(build.at - (90 - 16 * beat)) < 0.01);
    assert.equal(build.drop, 90);
    const ev = build.events;
    assert.ok(ev.some((e) => e.param === 'eqLow' && e.value === -6 && e.ramp === 'linear'));
    assert.ok(ev.some((e) => e.param === 'hpf' && e.value === 120));
    const len = 90 - build.at;
    assert.ok(ev.some((e) => e.param === 'eqLow' && e.value === 0 && Math.abs(e.t - len) < 0.01), 'restored on the drop');
    const punch = ev.filter((e) => e.param === 'bassPunch');
    assert.ok(punch[0].value >= 1.5 && punch[0].value <= 3 && punch[0].deck === 'master');
    assert.equal(punch[1].value, 0);
    assert.ok(Math.abs(punch[1].t - punch[0].t - 4 * beat) < 0.01, 'decays over one bar');
    for (const e of ev.filter((x) => x.param !== 'bassPunch')) assert.equal(e.deck, 'current');
    for (let i = 1; i < ev.length; i++) assert.ok(ev[i].t >= ev[i - 1].t);
  });

  test('drop build is selective', () => {
    assert.equal(planDropBuild(A({ structure: structure({ drops: [] }) }), 0, { intensity: 1 }), null, 'no drops');
    assert.equal(planDropBuild(A(), 10, { intensity: 0.3 }), null, 'low intensity');
    assert.equal(planDropBuild(A({ estimated: true }), 10, { intensity: 1 }), null, 'estimated');
    assert.equal(planDropBuild(A({ structure: null }), 10, { intensity: 1 }), null, 'no structure');
    assert.equal(planDropBuild(A(), 86, { intensity: 1 }), null, 'drop less than 6 s ahead');
    assert.equal(planDropBuild(A({ structure: structure({ drops: [320] }) }), 10, { intensity: 1 }), null, 'drop in the outro');
    // Close drop: start on the next bar line rather than in the past.
    const close = planDropBuild(A(), 85, { intensity: 1 }) ?? planDropBuild(A(), 83, { intensity: 1 });
    assert.ok(close.at >= 83);
    assert.ok(planDropBuild(A(), 10, { intensity: 1 }).events.find((e) => e.param === 'bassPunch').value === 3);
    assert.ok(planDropBuild(A(), 10, { intensity: 0.4 }).events.find((e) => e.param === 'bassPunch').value === 1.5);
  });

  test('hasLowClash detects two bass lines at once', () => {
    const clash = [
      { t: 0, deck: 'in', param: 'play', value: 1, ramp: 'set' },
      { t: 0, deck: 'in', param: 'gain', value: 1, ramp: 'set' },
      { t: 4, deck: 'out', param: 'stop', value: 0, ramp: 'set' },
    ];
    assert.equal(hasLowClash(clash), true);
    const ramped = [
      { t: 0, deck: 'in', param: 'play', value: 1, ramp: 'set' },
      { t: 0, deck: 'in', param: 'eqLow', value: -40, ramp: 'set' },
      { t: 4, deck: 'in', param: 'eqLow', value: 0, ramp: 'linear' }, // crosses −10 dB at t = 3
      { t: 0, deck: 'out', param: 'eqLow', value: 0, ramp: 'set' },
      { t: 3.5, deck: 'out', param: 'eqLow', value: -40, ramp: 'linear' }, // still above −10 dB until t ≈ 2.6
      { t: 8, deck: 'out', param: 'stop', value: 0, ramp: 'set' },
    ];
    assert.equal(hasLowClash(ramped), false);
    ramped[4] = { ...ramped[4], t: 16 }; // out now above −10 dB until t = 4 → overlaps with in from t = 3
    assert.equal(hasLowClash(ramped), true);
    assert.equal(hasLowClash([]), false);
    assert.equal(hasLowClash(planDropBuild(A(), 10, { intensity: 1 }).events), false, 'single deck');
  });
});
