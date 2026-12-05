import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTrack, detectTempo, meterFromAccents, DRIFT_MS, computeFeatures, computeBarEnergy } from '../src/analysis/index.js';
import { addHat, addKick, beatTrack } from './analysis-synth.js';

const SR = 22050;
const barDistance = (a, b, bar) => { const d = Math.abs(a - b) % bar; return Math.min(d, bar - d); };

for (const bpm of [90, 120, 140, 174]) {
  test(`click track at ${bpm} BPM: 3/4 is detected as 3, 4/4 as 4 (with the downbeat)`, () => {
    const offset = 0.3;
    const three = detectTempo(beatTrack(bpm, 60, SR, { offset, beatsPerBar: 3 }), SR);
    assert.equal(three.meter, 3);
    assert.ok(three.meterConfidence >= 0.5, `3/4 confidence ${three.meterConfidence}`);
    assert.ok(Math.abs(three.bpm - bpm) <= 1, `bpm ${three.bpm}`);
    assert.ok(barDistance(three.beatOffset, offset, 3 * three.beatInterval) <= 0.008, `3/4 beatOffset ${three.beatOffset}`);
    assert.ok(three.beatOffset < 3 * three.beatInterval);

    const four = detectTempo(beatTrack(bpm, 60, SR, { offset }), SR);
    assert.equal(four.meter, 4);
    assert.ok(four.meterConfidence >= 0.5, `4/4 confidence ${four.meterConfidence}`);
    assert.ok(Math.abs(four.beatOffset - offset) <= 0.008, `4/4 beatOffset ${four.beatOffset}`);
  });
}

test('a 3/4 downbeat on the second kick is found on the 3-beat bar grid', () => {
  const bpm = 120, beat = 0.5, expected = 0.2 + beat;
  const r = detectTempo(beatTrack(bpm, 50, SR, { offset: 0.2, beatsPerBar: 3, accentBeat: 1 }), SR);
  assert.equal(r.meter, 3);
  assert.ok(barDistance(r.beatOffset, expected, 3 * beat) <= 0.008, `beatOffset ${r.beatOffset}`);
});

test('four on the floor without accents stays 4/4 with an honest (low) meter confidence', () => {
  const r = detectTempo(beatTrack(128, 60, SR, { accent: false }), SR);
  assert.equal(r.meter, 4);
  assert.ok(r.meterConfidence < 0.3, `confidence ${r.meterConfidence}`);
});

test('downbeats[] are the bar starts of the constant grid', () => {
  for (const beatsPerBar of [3, 4]) {
    const r = detectTempo(beatTrack(125, 40, SR, { offset: 0.25, beatsPerBar }), SR);
    assert.equal(r.downbeats[0], Math.round(r.beatOffset * 1000) / 1000);
    const bar = r.meter * r.beatInterval;
    for (let i = 1; i < r.downbeats.length; i++) assert.ok(Math.abs(r.downbeats[i] - r.downbeats[i - 1] - bar) < 0.002);
    assert.ok(r.downbeats.at(-1) < 40 && r.downbeats.at(-1) + bar >= 40 - 1e-6);
  }
});

test('a steady grid is not flagged; a tempo ramp (120 -> 128 BPM) is flagged as drift', () => {
  const steady = detectTempo(beatTrack(124, 90, SR, { offset: 0.2 }), SR);
  assert.equal(steady.drift, false);
  assert.ok(steady.driftMs < DRIFT_MS / 2, `steady ${steady.driftMs} ms`);
  const buf = new Float32Array(90 * SR);
  let t = 0.2;
  for (let i = 0; t < 89.5; i++) {
    addKick(buf, SR, t, i % 4 === 0 ? 0.9 : 0.55);
    addHat(buf, SR, t + 0.2, 0.1);
    t += 60 / (120 + (8 * t) / 90);
  }
  const ramp = detectTempo(buf, SR);
  assert.equal(ramp.drift, true, `ramp ${ramp.driftMs} ms`);
  assert.ok(ramp.driftMs > DRIFT_MS);
});

test('meterFromAccents: periodic accents, flat and short sequences', () => {
  const seq = (n, period) => Array.from({ length: n }, (_, i) => (i % period === 0 ? 1 : 0.4));
  assert.equal(meterFromAccents(seq(64, 3)).meter, 3);
  assert.equal(meterFromAccents(seq(64, 4)).meter, 4);
  assert.equal(meterFromAccents(seq(64, 2)).meter, 4, 'accents on 1 and 3 are 4/4');
  assert.deepEqual(meterFromAccents(new Array(64).fill(1)), { meter: 4, confidence: 0, s3: 0, s4: 0 });
  assert.equal(meterFromAccents(seq(10, 3)).meter, 4, 'too short to tell: the 4/4 default');
});

test('3/4 tracks get 3-beat bars and 24-beat phrases; 4/4 keeps 32', () => {
  const three = analyzeTrack(beatTrack(120, 60, SR, { beatsPerBar: 3, offset: 0.3 }), SR);
  assert.deepEqual(three.meter.beats, 3);
  assert.equal(three.structure.phraseBeats, 24);
  const four = analyzeTrack(beatTrack(120, 60, SR, { offset: 0.3 }), SR);
  assert.equal(four.meter.beats, 4);
  assert.equal(four.structure.phraseBeats, 32);
  assert.equal(four.drift.detected, false);

  const x = beatTrack(120, 30, SR, { beatsPerBar: 3, offset: 0.3 });
  const f = computeFeatures(x, SR);
  const bars = computeBarEnergy(f, detectTempo(x, SR, { features: f }), 30);
  assert.equal(bars.beatsPerBar, 3);
  assert.ok(Math.abs(bars.barLen - 1.5) < 0.01);
});
