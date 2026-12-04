import { test } from 'node:test';
import assert from 'node:assert/strict';
import { peakDb, rmsDb, clippedRatio, createSafetyMonitor } from '../src/audio/safety.js';

const near = (a, b, eps = 1e-3) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

function sine(amp, n = 4800, period = 48) {
  return Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * i) / period));
}

test('peakDb / rmsDb math', () => {
  near(peakDb(Float32Array.of(0, 0.5, -1, 0.25)), 0);
  near(peakDb(Float32Array.of(0.5, -0.1)), -6.0206);
  near(rmsDb(Float32Array.of(0.5, -0.5, 0.5, -0.5)), -6.0206);
  near(rmsDb(sine(1)), -3.0103, 1e-2);
  near(peakDb(sine(1)) - rmsDb(sine(1)), 3.0103, 1e-2); // sine crest factor
  assert.equal(peakDb(new Float32Array(8)), -120);
  assert.equal(rmsDb(new Float32Array(0)), -120);
});

test('clippedRatio counts samples at or above threshold', () => {
  assert.equal(clippedRatio(Float32Array.of(1, -1, 0.5, 0.999)), 0.75);
  assert.equal(clippedRatio(Float32Array.of(0.9, -0.9), 0.95), 0);
  assert.equal(clippedRatio(Float32Array.of(0.9, -0.96), 0.95), 0.5);
  assert.equal(clippedRatio(new Float32Array(0)), 0);
});

const CLEAN = { peak: -6, rms: -18, clippedRatio: 0, dt: 0.1 };
const CLIPPING = { peak: 0, rms: -10, clippedRatio: 0.02, dt: 0.1 };
const SQUASHED = { peak: -3, rms: -4.5, clippedRatio: 0, dt: 0.1 }; // crest 1.5 dB

test('clean signal never trims', () => {
  const m = createSafetyMonitor();
  for (let i = 0; i < 100; i++) {
    const r = m.update(CLEAN);
    assert.deepEqual(r, { trimDb: 0, clipping: false, distortion: false });
  }
});

test('sustained clipping trims in 1 dB steps, a single blip does not', () => {
  const m = createSafetyMonitor();
  const blip = m.update(CLIPPING);
  assert.equal(blip.clipping, true);
  assert.equal(blip.trimDb, 0);
  m.update(CLEAN);
  const trims = [];
  for (let i = 0; i < 12; i++) trims.push(m.update(CLIPPING).trimDb);
  assert.ok(trims.every((t, i) => i === 0 || t <= trims[i - 1]), 'monotonic down');
  assert.ok(trims.every((t) => Number.isInteger(t)), '1 dB steps');
  assert.ok(trims.at(-1) <= -3);
});

test('peak above the ceiling counts as clipping', () => {
  const m = createSafetyMonitor({ ceilingDb: -3 });
  assert.equal(m.update({ peak: -1, rms: -14, clippedRatio: 0, dt: 0.1 }).clipping, true);
  assert.equal(m.update({ peak: -3.2, rms: -14, clippedRatio: 0, dt: 0.1 }).clipping, false);
});

test('setCeiling changes the ceiling in place and keeps the current trim', () => {
  const m = createSafetyMonitor({ ceilingDb: -1 });
  for (let i = 0; i < 30; i++) m.update({ peak: 0, rms: -10, clippedRatio: 0.01, dt: 0.1 });
  const trimmed = m.trimDb;
  assert.ok(trimmed <= -8, `trim ${trimmed}`);
  m.setCeiling(-3);
  assert.equal(m.ceilingDb, -3);
  assert.equal(m.trimDb, trimmed, 'no jump back to 0 dB on a ceiling change');
  // Clean signal: still only the slow 0.5 dB / 5 s recovery.
  const r = m.update({ peak: -6, rms: -18, clippedRatio: 0, dt: 0.1 });
  assert.equal(r.trimDb, trimmed);
  assert.equal(m.update({ peak: -2, rms: -14, clippedRatio: 0, dt: 0.1 }).clipping, true, 'new ceiling applies');
  m.setCeiling(NaN);
  assert.equal(m.ceilingDb, -3);
});

test('initial trim option is clamped to [-12, 0]', () => {
  assert.equal(createSafetyMonitor({ trimDb: -5 }).trimDb, -5);
  assert.equal(createSafetyMonitor({ trimDb: -40 }).trimDb, -12);
  assert.equal(createSafetyMonitor({ trimDb: 3 }).trimDb, 0);
  assert.equal(createSafetyMonitor({ trimDb: NaN }).trimDb, 0);
});

test('distortion is detected from a collapsed crest factor (loud signals only)', () => {
  const m = createSafetyMonitor();
  let r;
  for (let i = 0; i < 10; i++) r = m.update(SQUASHED);
  assert.equal(r.distortion, true);
  assert.equal(r.clipping, false);
  assert.ok(r.trimDb < 0);
  const quiet = createSafetyMonitor().update({ peak: -40, rms: -41, clippedRatio: 0, dt: 0.1 });
  assert.equal(quiet.distortion, false);
  const sineCrest = createSafetyMonitor().update({ peak: -3, rms: -6.01, clippedRatio: 0, dt: 0.1 });
  assert.equal(sineCrest.distortion, false);
});

test('trim floor is −12 dB', () => {
  const m = createSafetyMonitor();
  let r;
  for (let i = 0; i < 1000; i++) r = m.update(CLIPPING);
  assert.equal(r.trimDb, -12);
  assert.equal(m.trimDb, -12);
});

test('recovery is slow: +0.5 dB per 5 s of clean signal, back to 0', () => {
  const m = createSafetyMonitor();
  for (let i = 0; i < 9; i++) m.update(CLIPPING); // 0.9 s → −3 dB
  assert.equal(m.trimDb, -3);
  let r;
  for (let i = 0; i < 49; i++) r = m.update(CLEAN); // 4.9 s
  assert.equal(r.trimDb, -3);
  r = m.update(CLEAN); // 5.0 s
  assert.equal(r.trimDb, -2.5);
  for (let i = 0; i < 50; i++) r = m.update(CLEAN);
  assert.equal(r.trimDb, -2);
  for (let i = 0; i < 2000; i++) r = m.update(CLEAN);
  assert.equal(r.trimDb, 0, 'never goes above 0');
});

test('trouble resets the recovery timer', () => {
  const m = createSafetyMonitor();
  for (let i = 0; i < 3; i++) m.update(CLIPPING);
  assert.equal(m.trimDb, -1);
  for (let i = 0; i < 40; i++) m.update(CLEAN); // 4 s
  m.update(CLIPPING);
  for (let i = 0; i < 40; i++) m.update(CLEAN); // another 4 s: clean run restarted
  assert.equal(m.trimDb, -1);
  m.reset();
  assert.equal(m.trimDb, 0);
});
