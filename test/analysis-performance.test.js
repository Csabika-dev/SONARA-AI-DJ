import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTrack } from '../src/analysis/index.js';
import { structuredTrack } from './analysis-synth.js';

test('analyses a 6-minute track at 22050 Hz in well under 6 s', () => {
  const SR = 22050;
  const { buf } = structuredTrack(SR, { bpm: 126, intro: 30, body1: 150, breakdown: 30, body2: 120, outro: 30 });
  assert.equal(buf.length, 360 * SR);
  analyzeTrack(buf.subarray(0, SR * 10), SR); // warm up the JIT on a short slice
  const t0 = performance.now();
  const r = analyzeTrack(buf, SR);
  const ms = performance.now() - t0;
  console.log(`# 6-minute analysis at 22050 Hz: ${ms.toFixed(0)} ms`);
  assert.ok(ms < 6000, `took ${ms} ms`);
  assert.ok(Math.abs(r.bpm - 126) <= 0.5, `bpm ${r.bpm}`);
});
