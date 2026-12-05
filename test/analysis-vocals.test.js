import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectVocalRegions, vocalCoverage, instrumentalWindows } from '../src/analysis/vocals.js';
import { computeFeatures } from '../src/analysis/features.js';
import { addHat, addNotes, rng } from './analysis-synth.js';

const SR = 22050;

/** Frame-wise F1 (10 ms grid) of detected regions against the reference. */
function f1(found, truth, duration) {
  let tp = 0, fp = 0, fn = 0;
  const inside = (list, t) => list.some((r) => t >= r.start && t < r.end);
  for (let t = 0; t < duration; t += 0.01) {
    const a = inside(found, t), b = inside(truth, t);
    if (a && b) tp++; else if (a) fp++; else if (b) fn++;
  }
  return tp ? (2 * tp) / (2 * tp + fp + fn) : 0;
}

/**
 * A synthetic "vocal stem": sung phrases as harmonic tone bursts with a melody (one note per ~0.4 s, short gaps
 * between "words"), plus what separation leaves behind: quiet hat bleed and a very quiet harmonic hum.
 */
function vocalStem(seconds, phrases, sr = SR, { bleed = true } = {}) {
  const buf = new Float32Array(Math.round(seconds * sr));
  const r = rng(21);
  for (const p of phrases) {
    for (let t = p.start; t < p.end - 0.05; t += 0.4) {
      const len = Math.min(0.36, p.end - t);
      addNotes(buf, sr, t, len, [57 + Math.floor(r() * 12)], 0.12);
    }
  }
  if (bleed) {
    const hr = rng(4);
    for (let t = 0.1; t < seconds; t += 0.25) addHat(buf, sr, t, 0.01, hr);
    addNotes(buf, sr, 0, seconds, [33], 0.0006); // separation residue of the bass, ~-60 dB
  }
  return buf;
}

const PHRASES = [
  { start: 8, end: 16 }, { start: 17.5, end: 24 }, { start: 40, end: 52.5 }, { start: 70, end: 74 },
];

test('tone-burst "vocals" are found with F1 >= 0.85 against the known regions', () => {
  const duration = 90;
  const found = detectVocalRegions(vocalStem(duration, PHRASES), SR);
  const score = f1(found, PHRASES, duration);
  if (process.env.SONARA_VERBOSE) console.log('vocal F1', score.toFixed(3));
  assert.ok(score >= 0.85, `F1 ${score.toFixed(3)} ${JSON.stringify(found)}`);
  assert.ok(found.length >= 3 && found.length <= 6, `${found.length} regions`);
  for (const r of found) {
    assert.ok(r.end > r.start && r.confidence > 0 && r.confidence <= 1, JSON.stringify(r));
  }
  for (let i = 1; i < found.length; i++) assert.ok(found[i].start >= found[i - 1].end, 'sorted and disjoint');
});

test('the F1 also holds at 44.1 kHz and with precomputed features', () => {
  const duration = 60, phrases = PHRASES.slice(0, 3);
  const at44 = detectVocalRegions(vocalStem(duration, phrases, 44100), 44100);
  assert.ok(f1(at44, phrases, duration) >= 0.85, JSON.stringify(at44));
  const x = vocalStem(duration, phrases);
  const pre = detectVocalRegions(x, SR, { features: computeFeatures(x, SR, { vocal: true }) });
  assert.deepEqual(pre, detectVocalRegions(x, SR));
});

test('pauses between words are bridged; separation residue alone yields nothing', () => {
  const words = [{ start: 5, end: 5.6 }, { start: 5.9, end: 6.6 }, { start: 6.9, end: 8 }];
  const found = detectVocalRegions(vocalStem(20, words), SR);
  assert.equal(found.length, 1, JSON.stringify(found));
  assert.ok(Math.abs(found[0].start - 5) < 0.25 && Math.abs(found[0].end - 8) < 0.3, JSON.stringify(found));
  assert.deepEqual(detectVocalRegions(vocalStem(30, []), SR), []);
  assert.deepEqual(detectVocalRegions(new Float32Array(SR * 10), SR), []);
});

test('noise bursts (not harmonic) are not vocals', () => {
  const buf = new Float32Array(SR * 20);
  const r = rng(9);
  for (let i = 5 * SR; i < 10 * SR; i++) buf[i] = 0.2 * (r() * 2 - 1);
  assert.deepEqual(detectVocalRegions(buf, SR), []);
});

test('rejects a bad sample rate; very short input gives no regions', () => {
  assert.throws(() => detectVocalRegions(new Float32Array(10), 0), TypeError);
  assert.deepEqual(detectVocalRegions(new Float32Array(100), SR), []);
});

test('vocalCoverage and instrumentalWindows', () => {
  const regions = [{ start: 10, end: 20 }, { start: 30, end: 32 }];
  assert.equal(vocalCoverage(regions, 10, 20), 1);
  assert.equal(vocalCoverage(regions, 0, 40), 0.3);
  assert.equal(vocalCoverage([], 0, 10), 0);
  assert.deepEqual(instrumentalWindows(regions, 40), [{ start: 0, end: 10 }, { start: 20, end: 30 }, { start: 32, end: 40 }]);
  assert.deepEqual(instrumentalWindows(regions, 40, 9), [{ start: 0, end: 10 }, { start: 20, end: 30 }]);
});
