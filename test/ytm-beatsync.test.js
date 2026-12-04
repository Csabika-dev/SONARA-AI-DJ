import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  wrapHalf, beatPhase, phaseError, correction, needsHardAlign, seekForError, bpmToBeat, foldBeat, canSync, syncStep,
} from '../extension-ytm/src/performer/beatSync.js';

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);
const grid = (bpm, offset = 0) => ({ beatInterval: 60 / bpm, beatOffset: offset });

test('wrapHalf maps into [-0.5, 0.5)', () => {
  near(wrapHalf(0.3), 0.3);
  near(wrapHalf(0.7), -0.3);
  near(wrapHalf(-0.7), 0.3);
  near(wrapHalf(0.5), -0.5);
  near(wrapHalf(3.25), 0.25);
});

test('beatPhase counts from the beat offset', () => {
  const g = grid(120, 0.1); // 0.5 s beats from 0.1 s
  near(beatPhase(0.1, g), 0);
  near(beatPhase(0.35, g), 0.5);
  near(beatPhase(0.6, g), 0, 1e-12);
  near(beatPhase(0.0, g), 0.8);
  assert.equal(beatPhase(5, { beatInterval: 0 }), 0);
  assert.equal(beatPhase(NaN, g), 0);
});

test('phaseError: positive when the in deck is ahead, wrapped to half a beat', () => {
  const out = grid(128);
  const inn = grid(128, 0.2);
  const bi = 60 / 128;
  // Both exactly on a beat → 0.
  near(phaseError(10 * bi, out, 0.2 + 3 * bi, inn), 0, 1e-9);
  // In deck a quarter beat ahead.
  near(phaseError(10 * bi, out, 0.2 + 3.25 * bi, inn), 0.25, 1e-9);
  // Three quarters ahead = a quarter behind.
  near(phaseError(10 * bi, out, 0.2 + 3.75 * bi, inn), -0.25, 1e-9);
});

test('correction: dead-band, sign and ±0.5 % clamp around the base rate', () => {
  assert.equal(correction(0.005, 1.02), 1.02);
  assert.ok(correction(0.1, 1) < 1, 'ahead → slow down');
  assert.ok(correction(-0.1, 1) > 1, 'behind → speed up');
  near(correction(0.1, 1), 1 - 0.004);
  near(correction(0.5, 1.04), 1.04 * (1 - 0.005));
  near(correction(-0.5, 1.04), 1.04 * (1 + 0.005));
  assert.equal(correction(NaN, 1.01), 1.01);
  assert.equal(correction(0.2, 0), 1 * (1 - 0.005));
});

test('needsHardAlign and seekForError', () => {
  assert.ok(needsHardAlign(0.2));
  assert.ok(!needsHardAlign(0.1));
  assert.ok(needsHardAlign(0.05, { threshold: 0.04 }));
  near(seekForError(0.25, grid(120)), -0.125);
  near(seekForError(-0.1, grid(120)), 0.05);
  assert.equal(seekForError(0.2, null), 0);
});

test('bpmToBeat: measured tracks only (by default)', () => {
  assert.deepEqual(bpmToBeat({ bpm: 120, structure: { beatOffset: 0.3 } }), { beatInterval: 0.5, beatOffset: 0.3 });
  assert.deepEqual(bpmToBeat({ bpm: 120, structure: { beatOffset: 0.3, beatInterval: 0.49 } }), { beatInterval: 0.49, beatOffset: 0.3 });
  assert.equal(bpmToBeat({ bpm: 120, estimated: true }), null);
  assert.deepEqual(bpmToBeat({ bpm: 120, estimated: true }, { requireMeasured: false }), { beatInterval: 0.5, beatOffset: 0 });
  assert.equal(bpmToBeat({ bpm: 0 }), null);
  assert.equal(bpmToBeat(null), null);
});

test('foldBeat / canSync: half- and double-time tracks still lock', () => {
  const out = grid(128);
  const half = grid(64);
  const folded = foldBeat(half, 1, out);
  near(folded.beatInterval, 60 / 128, 1e-12);
  assert.ok(canSync(out, half, { inRate: 1 }));
  assert.ok(canSync(out, grid(126), { inRate: 128 / 126 }));
  assert.ok(canSync(out, grid(126), { inRate: 1 }), '1.6 % apart is inside the 2 % tolerance');
  assert.ok(!canSync(out, grid(124), { inRate: 1 }));
  assert.ok(!canSync(out, grid(120), { inRate: 1 }));
  assert.ok(!canSync(null, out));
});

test('syncStep: seeks while silent, nudges while audible', () => {
  const out = grid(128);
  const inn = grid(128, 0.1);
  const bi = 60 / 128;
  const silent = syncStep({ outPos: 20 * bi, inPos: 0.1 + 5.3 * bi, outBeat: out, inBeat: inn, inGain: 0 });
  assert.equal(silent.action, 'seek');
  near(silent.err, 0.3, 1e-9);
  near(silent.seekBy, -0.3 * bi, 1e-9);
  const loud = syncStep({ outPos: 20 * bi, inPos: 0.1 + 5.3 * bi, outBeat: out, inBeat: inn, inGain: 0.8, inRate: 1.01 });
  assert.equal(loud.action, 'rate');
  assert.ok(loud.rate < 1.01);
  const locked = syncStep({ outPos: 20 * bi, inPos: 0.1 + 5 * bi, outBeat: out, inBeat: inn, inGain: 0.8, inRate: 1.01 });
  assert.equal(locked.rate, 1.01);
});

test('closed loop: pre-roll seek then rate nudges hold the lock within 10 ms', () => {
  // Out deck: 126 BPM at rate 1. In deck: 124 BPM stretched to 126 (rate 126/124), started 0.18 beats late.
  const out = grid(126, 0.05);
  const inn = grid(124, 0.22);
  const inRate = 126 / 124;
  let outPos = 100;
  let inPos = 0.22 + (0.18 * 60) / 124; // phase error −0.18 beats → behind
  let rate = inRate;
  const dt = 0.05;
  let seeks = 0;
  const errs = [];
  const state = {};
  for (let t = 0; t < 40; t += dt) {
    const gain = t < 3 ? 0 : Math.min(1, (t - 3) / 10);
    // The in deck runs 0.1 % fast of the requested rate (a browser time-stretch imperfection).
    outPos += dt;
    inPos += dt * rate * 1.001;
    const step = syncStep({ outPos, inPos, outBeat: out, inBeat: inn, inRate, inGain: gain, opts: gain < 0.05 ? { threshold: 0.04 } : {}, state, dt });
    if (step.action === 'seek') {
      inPos += step.seekBy;
      seeks++;
    } else if (step.action === 'rate') rate = step.rate;
    if (t > 10) errs.push(Math.abs(step.err) * (60 / 126));
  }
  assert.ok(seeks >= 1 && seeks <= 3, `seeks ${seeks}`);
  assert.ok(Math.max(...errs) < 0.01, `max error ${Math.max(...errs)} s`);
  assert.ok(Math.abs(rate / inRate - 1) <= 0.005 + 1e-9);
});

test('nudgeGains: more authority while the in deck is quiet; seeks allowed up to SEEK_MAX_GAIN', async () => {
  const { nudgeGains, SEEK_MAX_GAIN, syncStep: step } = await import('../extension-ytm/src/performer/beatSync.js');
  assert.deepEqual(nudgeGains(0.1), { kP: 0.12, maxNudge: 0.04 });
  assert.deepEqual(nudgeGains(0.5), { kP: 0.08, maxNudge: 0.02 });
  assert.deepEqual(nudgeGains(1), { kP: 0.04, maxNudge: 0.005 });
  const beat = { beatInterval: 0.5, beatOffset: 0 };
  // Half a beat off at low gain: a seek (quiet enough), at 0.2 gain a strong rate nudge, at full gain ±0.5 %.
  assert.equal(step({ outPos: 10, inPos: 10.2, outBeat: beat, inBeat: beat, inGain: SEEK_MAX_GAIN - 0.01, opts: { threshold: 0.2 } }).action, 'seek');
  const quiet = step({ outPos: 10, inPos: 10.2, outBeat: beat, inBeat: beat, inGain: 0.2 });
  assert.equal(quiet.action, 'rate');
  assert.ok(quiet.rate < 0.97, `quiet nudge ${quiet.rate}`);
  const loud = step({ outPos: 10, inPos: 10.2, outBeat: beat, inBeat: beat, inGain: 1 });
  assert.ok(Math.abs(loud.rate - 0.995) < 1e-9, `loud nudge ${loud.rate}`);
});

test('syncStep anti-windup: a 0.15-beat start error under the blend ramp converges without a held overshoot', () => {
  // Seeks blocked (the review's scenario: gain ≥ 0.05 and error < 0.2), blend gain 0 → 1 over 3.75 s.
  const beat = grid(128, 0);
  let outPos = 50;
  let inPos = 50 + 0.15 * (60 / 128);
  let rate = 1;
  const dt = 0.05;
  const state = {};
  const late = [];
  for (let t = 0; t < 25; t += dt) {
    const gain = Math.min(1, 0.06 + t / 3.75);
    outPos += dt;
    inPos += dt * rate;
    const step = syncStep({ outPos, inPos, outBeat: beat, inBeat: beat, inGain: gain, opts: { threshold: 0.2 }, state, dt });
    assert.notEqual(step.action, 'seek');
    if (step.action === 'rate') rate = step.rate;
    assert.ok(Math.abs(state.integral) <= 0.1 + 1e-12, `integral ${state.integral}`);
    if (t > 12) late.push(step.err);
  }
  // No opposite-sign offset held for seconds while a wound-up integral unwinds.
  assert.ok(Math.max(...late.map(Math.abs)) < 0.03, `late error ${Math.max(...late.map(Math.abs))}`);
});
