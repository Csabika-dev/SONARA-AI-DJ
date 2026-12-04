import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTrack, detectTempo } from '../src/analysis/index.js';
import { beatTrack } from './analysis-synth.js';

const SR = 22050;

/** Distance between two times on a circular bar grid (a downbeat one bar later is equally right). */
const barDistance = (a, b, bar) => { const d = Math.abs(a - b) % bar; return Math.min(d, bar - d); };

for (const bpm of [128, 174, 90, 140]) {
  test(`detects ${bpm} BPM within ±1 and the first downbeat within 8 ms`, () => {
    const offset = 0.3;
    const r = detectTempo(beatTrack(bpm, 60, SR, { offset }), SR);
    assert.ok(Math.abs(r.bpm - bpm) <= 1, `bpm ${r.bpm}`);
    assert.ok(r.confidence > 0.5, `confidence ${r.confidence}`);
    assert.ok(Math.abs(r.beatOffset - offset) <= 0.008, `beatOffset ${r.beatOffset}`);
    assert.ok(Math.abs(r.beatInterval - 60 / r.bpm) < 1e-9);
  });
}

test('tempo is refined to 0.1 BPM precision (122.5 and 100)', () => {
  for (const bpm of [122.5, 100]) {
    const r = detectTempo(beatTrack(bpm, 90, SR, { offset: 0.1 }), SR);
    assert.ok(Math.abs(r.bpm - bpm) <= 0.1, `${bpm} -> ${r.bpm}`);
  }
});

test('downbeat is found from the accented kick, not just any beat', () => {
  // First kick at 0.2 s, but the accented kick (bar start) is the third beat of the pattern.
  const bpm = 125, beat = 60 / bpm, expected = 0.2 + 2 * beat;
  const r = detectTempo(beatTrack(bpm, 40, SR, { offset: 0.2, accentBeat: 2 }), SR);
  assert.ok(barDistance(r.beatOffset, expected, 4 * beat) <= 0.008, `beatOffset ${r.beatOffset}`);
  assert.ok(r.beatOffset < 4 * beat, 'first downbeat lies within the first bar');
});

test('analyzeTrack at 44.1 kHz gives the same tempo and grid', () => {
  const r = analyzeTrack(beatTrack(128, 40, 44100, { offset: 0.25 }), 44100);
  assert.ok(Math.abs(r.bpm - 128) <= 0.5, `bpm ${r.bpm}`);
  assert.ok(Math.abs(r.beatOffset - 0.25) <= 0.008, `beatOffset ${r.beatOffset}`);
  assert.ok(r.danceability > 0.6, `danceability ${r.danceability}`);
});

test('beat grid has no systematic late bias (flux half-hop corrected) across sample rates and offsets', () => {
  // Before the fix every case was 13-18 ms late; the residual must stay small and not all one-sided-large.
  for (const sr of [22050, 24000]) {
    for (const [bpm, offset] of [[124, 0.05], [128, 0.41], [140, 0.77]]) {
      const r = detectTempo(beatTrack(bpm, 30, sr, { offset }), sr);
      const err = barDistance(r.beatOffset, offset, 4 * (60 / bpm));
      assert.ok(err <= 0.008, `${sr} Hz ${bpm} BPM offset ${offset}: beatOffset ${r.beatOffset}`);
    }
  }
});

test('no clear beat (noise) gives a finite BPM with low confidence', () => {
  const buf = new Float32Array(SR * 20);
  let s = 12345;
  for (let i = 0; i < buf.length; i++) { s = (s * 1103515245 + 12345) >>> 0; buf[i] = (s / 2 ** 32 - 0.5) * 0.5; }
  const r = detectTempo(buf, SR);
  assert.ok(Number.isFinite(r.bpm) && r.bpm >= 78 && r.bpm <= 175, `bpm ${r.bpm}`);
  assert.ok(r.confidence < 0.3, `confidence ${r.confidence}`);
});
