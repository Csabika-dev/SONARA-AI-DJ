import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTrack, computeFeatures, detectStructure, detectTempo } from '../src/analysis/index.js';
import { structuredTrack } from './analysis-synth.js';

const SR = 22050;
const BPM = 128;
const BAR = (4 * 60) / BPM; // 1.875 s
const TOL = 2 * BAR;        // "within a couple of bars"

// Quiet 30 s intro, loud body, 20 s breakdown at 90 s, loud again, quiet 20 s outro from 170 s.
const track = structuredTrack(SR, { bpm: BPM, intro: 30, body1: 60, breakdown: 20, body2: 60, outro: 20 });
const r = analyzeTrack(track.buf, SR);
const s = r.structure;

test('structured track: tempo and grid', () => {
  assert.ok(Math.abs(r.bpm - BPM) <= 0.5, `bpm ${r.bpm}`);
  assert.equal(s.phraseBeats, 32);
});

test('structured track: intro end and outro start', () => {
  assert.ok(Math.abs(s.introEnd - track.intro) <= TOL, `introEnd ${s.introEnd}`);
  assert.ok(Math.abs(s.outroStart - track.outroStart) <= TOL, `outroStart ${s.outroStart}`);
});

test('structured track: one breakdown and the drop after it', () => {
  assert.equal(s.breakdowns.length, 1, JSON.stringify(s.breakdowns));
  const [bd] = s.breakdowns;
  assert.ok(Math.abs(bd.start - track.bdStart) <= TOL, `breakdown start ${bd.start}`);
  assert.ok(Math.abs(bd.end - track.bdEnd) <= TOL, `breakdown end ${bd.end}`);
  assert.equal(s.drops.length, 1, JSON.stringify(s.drops));
  assert.ok(Math.abs(s.drops[0] - track.bdEnd) <= TOL, `drop ${s.drops[0]}`);
  // the drop sits on the bar grid
  const bars = (s.drops[0] - r.beatOffset) / BAR;
  assert.ok(Math.abs(bars - Math.round(bars)) < 0.02, `drop not on a bar line (${bars} bars)`);
});

test('structured track: sections cover the track with plausible energy', () => {
  assert.ok(s.sections.length >= 4);
  assert.equal(s.sections[0].start, 0);
  assert.ok(Math.abs(s.sections.at(-1).end - r.duration) < 0.01);
  for (let i = 1; i < s.sections.length; i++) assert.equal(s.sections[i].start, s.sections[i - 1].end);
  const at = (t) => s.sections.find((x) => t >= x.start && t < x.end).energy;
  assert.ok(at(60) > at(10) + 0.5, 'body louder than intro');
  assert.ok(at(60) > at(100), 'body louder than breakdown');
  assert.ok(at(140) > at(180) + 0.5, 'body louder than outro');
});

test('structured track: waveform overview follows the arrangement', () => {
  assert.equal(r.waveform.length, 200);
  const idx = (t) => Math.floor((t / r.duration) * 200);
  assert.ok(r.waveform[idx(60)] > 3 * r.waveform[idx(10)]);
  assert.ok(Math.max(...r.waveform) === 1);
});

test('structured track: drop survives small beat-grid shifts when the breakdown ends mid-bar', () => {
  // bdEnd (110 s) is not on the 1.875 s bar grid, so one bar is part breakdown, part body. The drop must not
  // depend on which side of a bar line a single kick's frames land (a ~10 ms grid shift used to lose it).
  const f = computeFeatures(track.buf, SR);
  const t = detectTempo(track.buf, SR, { features: f });
  for (const d of [-0.015, -0.008, 0, 0.008, 0.015]) {
    const st = detectStructure(track.buf, SR, { features: f, tempo: { ...t, beatOffset: t.beatOffset + d } });
    assert.equal(st.drops.length, 1, `shift ${d}: ${JSON.stringify(st)}`);
    assert.ok(Math.abs(st.drops[0] - track.bdEnd) <= TOL, `shift ${d}: drop ${st.drops[0]}`);
  }
});