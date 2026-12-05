import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTrack, measureLoudness, FFT } from '../src/analysis/index.js';
import { noise, sine, beatTrack } from './analysis-synth.js';

const SR = 22050;

/** Assert the ARCHITECTURE.md §3 shape and that every number in it is finite. */
function assertValid(r, label) {
  const keys = ['bpm', 'bpmConfidence', 'beatInterval', 'beatOffset', 'danceability', 'duration', 'energy', 'key', 'loudness', 'structure', 'waveform',
    'meter', 'drift', 'sectionLabels', 'version'];
  assert.deepEqual(Object.keys(r).sort(), keys.sort(), label);
  assert.deepEqual(Object.keys(r.loudness).sort(), ['lufs', 'peakDb', 'rmsDb']);
  assert.deepEqual(Object.keys(r.structure).sort(), ['breakdowns', 'drops', 'introEnd', 'outroStart', 'phraseBeats', 'sections']);
  const walk = (v, path) => {
    if (typeof v === 'number') assert.ok(Number.isFinite(v), `${label}: ${path} = ${v}`);
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
  };
  walk(r, label);
  assert.equal(r.waveform.length, 200);
  for (const v of r.waveform) assert.ok(v >= 0 && v <= 1);
  for (const k of ['bpmConfidence', 'energy', 'danceability']) assert.ok(r[k] >= 0 && r[k] <= 1, `${label}: ${k}`);
  assert.ok(r.bpm >= 60 && r.bpm <= 200, `${label}: bpm ${r.bpm}`);
  assert.match(r.key.camelot, /^(1[0-2]|[1-9])[AB]$/);
  assert.ok(r.structure.introEnd <= r.structure.outroStart);
}

test('FFT matches a direct DFT', () => {
  const n = 64, re = new Float64Array(n), im = new Float64Array(n);
  for (let i = 0; i < n; i++) re[i] = Math.sin(i * 0.37) + 0.3 * Math.cos(i * 1.9);
  const x = Float64Array.from(re);
  new FFT(n).forward(re, im);
  for (const k of [0, 1, 5, 17, 31]) {
    let r = 0, m = 0;
    for (let i = 0; i < n; i++) { r += x[i] * Math.cos((2 * Math.PI * k * i) / n); m -= x[i] * Math.sin((2 * Math.PI * k * i) / n); }
    assert.ok(Math.abs(re[k] - r) < 1e-9 && Math.abs(im[k] - m) < 1e-9, `bin ${k}`);
  }
});

test('silence does not throw and returns finite neutral values', () => {
  const r = analyzeTrack(new Float32Array(SR * 20), SR);
  assertValid(r, 'silence');
  assert.equal(r.bpmConfidence, 0);
  assert.equal(r.energy, 0);
  assert.equal(r.loudness.peakDb, -100);
  assert.equal(r.key.confidence, 0);
});

test('white noise does not throw, low beat confidence', () => {
  const r = analyzeTrack(noise(15, SR), SR);
  assertValid(r, 'noise');
  assert.ok(r.bpmConfidence < 0.3, `confidence ${r.bpmConfidence}`);
});

test('very short clips (< 10 s, < 1 s, empty) are handled', () => {
  assertValid(analyzeTrack(beatTrack(128, 6, SR), SR), '6 s beat');
  assertValid(analyzeTrack(noise(0.4, SR), SR), '0.4 s noise');
  assertValid(analyzeTrack(new Float32Array(10), SR), '10 samples');
  assertValid(analyzeTrack(new Float32Array(0), SR), 'empty');
  const six = analyzeTrack(beatTrack(128, 6, SR), SR);
  assert.ok(Math.abs(six.bpm - 128) <= 1, `6 s clip bpm ${six.bpm}`);
});

test('a steady tone has no beat', () => {
  const r = analyzeTrack(sine(440, 8, SR, 0.5), SR);
  assertValid(r, 'sine');
  assert.equal(r.bpmConfidence, 0);
});

test('NaN / Infinity samples and plain arrays are tolerated', () => {
  const buf = beatTrack(120, 8, SR);
  buf[100] = NaN; buf[200] = Infinity;
  assertValid(analyzeTrack(buf, SR), 'NaN');
  assertValid(analyzeTrack(Array.from(noise(2, SR)), SR), 'array');
  assert.throws(() => analyzeTrack(buf, 0), TypeError);
});

test('loudness of a known-amplitude sine', () => {
  for (const sr of [22050, 44100, 48000]) {
    const l = measureLoudness(sine(1000, 5, sr, 0.5), sr);
    assert.ok(Math.abs(l.rmsDb - -9.03) < 0.05, `rms ${l.rmsDb}`);
    assert.ok(Math.abs(l.peakDb - -6.02) < 0.05, `peak ${l.peakDb}`);
    // BS.1770: a 1 kHz sine reads its RMS level in LUFS (mono)
    assert.ok(Math.abs(l.lufs - -9.03) < 0.2, `lufs @${sr} ${l.lufs}`);
  }
  const quiet = measureLoudness(sine(1000, 5, SR, 0.05), SR);
  assert.ok(Math.abs(quiet.lufs - -29.03) < 0.2, `quiet lufs ${quiet.lufs}`);
});

test('energy orders quiet sparse < loud busy material', () => {
  const quiet = analyzeTrack(beatTrack(90, 20, SR).map((v) => v * 0.05), SR);
  const loud = analyzeTrack(beatTrack(130, 20, SR).map((v, i) => v + 0.1 * Math.sin(i)), SR);
  assert.ok(loud.energy > quiet.energy + 0.2, `${quiet.energy} vs ${loud.energy}`);
  assert.ok(loud.danceability > 0.6);
});

test('onProgress reports increasing fractions from 0 to 1', () => {
  const seen = [];
  analyzeTrack(beatTrack(128, 10, SR), SR, { onProgress: (p) => seen.push(p) });
  assert.equal(seen[0], 0);
  assert.equal(seen.at(-1), 1);
  for (let i = 1; i < seen.length; i++) assert.ok(seen[i] >= seen[i - 1]);
});
