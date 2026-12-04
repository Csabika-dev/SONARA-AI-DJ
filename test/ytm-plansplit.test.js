import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planTransition } from '../src/engine/transitions.js';
import { splitPlan, lateStart, planLength, inAudibleAt, gainAt, gainLane } from '../extension-ytm/src/performer/planSplit.js';

const analysed = (id, bpm, key, extra = {}) => ({
  id, title: id, bpm, key, energy: 0.7, genres: ['house'], duration: 300, estimated: false,
  structure: { beatOffset: 0.12, introEnd: 30, outroStart: 260, drops: [62], breakdowns: [], phraseBeats: 32 },
  ...extra,
});
const A = analysed('a', 124, '8A');
const B = analysed('b', 126, '8A');
const caps = { tempo: true, eq: true, fx: true };

test('splitPlan maps out→from, in→to, master→both, with absolute epoch times', () => {
  const plan = planTransition(A, B, { style: 'cut', capabilities: caps, intensity: 0.8 });
  const t0 = 1_700_000_000_000;
  const s = splitPlan(plan, { from: 'B', to: 'A', startEpochMs: t0 });
  // cut: in play + gain 1, out gain 0, master bassPunch on both, out stop after one bar.
  assert.deepEqual(s.actions.map((a) => [a.deck, a.action]), [['A', 'play'], ['B', 'stop']]);
  assert.equal(s.actions[0].atEpochMs, t0);
  const bar = 4 * (60 / 124);
  assert.ok(Math.abs(s.stopEpochMs - (t0 + bar * 1000)) < 2);
  assert.ok(s.A.some((e) => e.param === 'gain' && e.value === 1));
  assert.ok(s.B.some((e) => e.param === 'gain' && e.value === 0));
  for (const deck of ['A', 'B']) {
    const punch = s[deck].filter((e) => e.param === 'bassPunch');
    assert.equal(punch.length, 2, `bassPunch goes to deck ${deck}`);
    assert.equal(punch[1].ramp, 'linear');
  }
  assert.equal(s.playEpochMs, t0);
});

test('splitPlan: blend events stay sorted and keep ramps; settle becomes an absolute glide on the in deck', () => {
  const plan = planTransition(A, B, { style: 'blend', capabilities: caps });
  assert.equal(plan.style, 'blend');
  const t0 = 1000;
  const s = splitPlan(plan, { from: 'A', to: 'B', startEpochMs: t0 });
  for (const deck of ['A', 'B']) {
    const times = s[deck].map((e) => e.atEpochMs);
    assert.deepEqual(times, [...times].sort((a, b) => a - b));
    for (const e of s[deck]) {
      assert.ok(['set', 'linear', 'exp'].includes(e.ramp));
      assert.ok(Number.isFinite(e.value));
      assert.ok(!('deck' in e));
    }
  }
  const nOut = plan.events.filter((e) => e.deck === 'out' && !['play', 'stop'].includes(e.param)).length;
  const nIn = plan.events.filter((e) => e.deck === 'in' && !['play', 'stop'].includes(e.param)).length;
  assert.equal(s.A.length, nOut);
  assert.equal(s.B.length, nIn);
  assert.ok(s.settle);
  assert.equal(s.settle.deck, 'B');
  assert.equal(s.settle.rate, 1);
  assert.equal(s.settle.atEpochMs, t0 + plan.settle.after * 1000);
  assert.equal(s.settle.overSec, plan.settle.over);
  assert.ok(plan.inRate !== 1, 'tempo-matched blend');
  assert.equal(planLength(plan) * 1000 + t0, s.stopEpochMs);
});

test('splitPlan adds the missing play/stop and skips unknown params and bad values', () => {
  const plan = {
    duration: 4,
    events: [
      { t: 0, deck: 'in', param: 'gain', value: 0 },
      { t: 2, deck: 'in', param: 'gain', value: 1, ramp: 'linear' },
      { t: 1, deck: 'out', param: 'warp', value: 3 },
      { t: 1, deck: 'out', param: 'eqLow', value: NaN },
      { t: NaN, deck: 'out', param: 'gain', value: 0 },
      null,
    ],
  };
  const s = splitPlan(plan, { from: 'A', to: 'B', startEpochMs: 0 });
  assert.deepEqual(s.actions, [{ atEpochMs: 0, deck: 'B', action: 'play' }, { atEpochMs: 4000, deck: 'A', action: 'stop' }]);
  assert.equal(s.A.length, 0);
  assert.equal(s.B.length, 2);
  assert.equal(s.settle, null);
  assert.throws(() => splitPlan(plan, { from: 'A', to: 'A', startEpochMs: 0 }));
});

test('gainAt follows Web Audio ramp semantics', () => {
  const lane = [
    { atEpochMs: 0, param: 'gain', value: 0, ramp: 'set' },
    { atEpochMs: 1000, param: 'gain', value: 1, ramp: 'linear' },
    { atEpochMs: 3000, param: 'gain', value: 1, ramp: 'set' },
    { atEpochMs: 4000, param: 'gain', value: 0.01, ramp: 'exp' },
  ];
  assert.equal(gainAt(lane, -5, 0.7), 0.7);
  assert.equal(gainAt(lane, 0, 0.7), 0);
  assert.equal(gainAt(lane, 500), 0.5);
  assert.equal(gainAt(lane, 2000), 1);
  assert.ok(Math.abs(gainAt(lane, 3500) - 0.1) < 1e-9);
  assert.equal(gainAt(lane, 9999), 0.01);
  assert.equal(gainLane([...lane, { atEpochMs: 1, param: 'eqLow', value: -40 }]).length, 4);
});

test('inAudibleAt: blend fades in from 0, cut is audible at once, echo out after one beat', () => {
  const blend = planTransition(A, B, { style: 'blend', capabilities: caps });
  const T4 = 8 * (60 / 124); // the in fader ramps 0 → 1 over a quarter of the 32-beat blend
  assert.ok(Math.abs(inAudibleAt(blend) - 0.05 * T4) < 0.011);
  assert.ok(Math.abs(inAudibleAt(blend, 0.2) - 0.2 * T4) < 0.011);
  assert.equal(inAudibleAt(planTransition(A, B, { style: 'cut', capabilities: caps })), 0);
  const echo = planTransition(A, B, { style: 'echoOut', capabilities: caps });
  assert.ok(Math.abs(inAudibleAt(echo) - 60 / 124) < 0.02);
});

test('lateStart: next bar line after the late tick, 0 when on time or when it would overrun the track', () => {
  const plan = planTransition(A, B, { style: 'blend', capabilities: caps });
  const bar = 4 * (60 / 124);
  assert.equal(lateStart(plan, A, 0), 0);
  assert.equal(lateStart(plan, A, -1), 0);
  const p = lateStart(plan, A, 0.6);
  assert.ok(Math.abs(0.6 + p - bar) < 1e-9, `postpone ${p}`);
  // Late by just under a bar (minus the lead): the next bar line after it.
  const p2 = lateStart(plan, A, bar - 0.05);
  assert.ok(Math.abs(bar - 0.05 + p2 - 2 * bar) < 1e-9);
  // Postponing past the end of a short track is pointless: start now.
  const short = { ...A, duration: plan.outStart + planLength(plan) + 0.5 };
  assert.equal(lateStart(plan, short, 0.6), 0);
});
