import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTrack, labelSections, SECTION_LABELS } from '../src/analysis/index.js';
import { structuredTrack } from './analysis-synth.js';

const SR = 22050;

/** Bar data (as computeBarEnergy returns it) for a profile of [bars, dB] runs; 2 s bars from 0. */
function barsOf(profile, barLen = 2) {
  const E = [];
  for (const [n, db] of profile) for (let i = 0; i < n; i++) E.push(typeof db === 'function' ? db(i) : db);
  return { E: Float64Array.from(E), L: Float64Array.from(E), origin: 0, barLen, beatsPerBar: 4, nBars: E.length, gridded: true };
}

const labels = (list) => list.map((s) => s.label);

test('EDM profile: intro, body, breakdown with a rising build, drop, outro', () => {
  // 16 intro bars, 32 body, 8 breakdown + 4 rising bars, 44 drop, 16 outro (2 s bars).
  const bars = barsOf([[16, -30], [32, -12], [8, -28], [4, (i) => -26 + 4 * i], [44, -11], [16, -30]]);
  const structure = {
    introEnd: 32, outroStart: 208, drops: [120], breakdowns: [{ start: 96, end: 120 }], phraseBeats: 32,
    sections: [{ start: 0, end: 32, energy: 0.1 }, { start: 32, end: 96, energy: 0.9 }, { start: 96, end: 120, energy: 0.2 }, { start: 120, end: 208, energy: 0.95 }, { start: 208, end: 240, energy: 0.1 }],
  };
  const out = labelSections(structure, { duration: 240, bars });
  assert.deepEqual(labels(out), ['intro', 'verse', 'breakdown', 'build', 'drop', 'outro']);
  const build = out.find((s) => s.label === 'build');
  assert.equal(build.end, 120);
  assert.ok(build.start >= 110 && build.start <= 114, `build from ${build.start}`);
  const drop = out.find((s) => s.label === 'drop');
  assert.equal(drop.start, 120);
  assert.ok(drop.confidence >= 0.7);
  for (const s of out) assert.ok(SECTION_LABELS.includes(s.label) && s.confidence > 0 && s.confidence <= 1);
  for (let i = 1; i < out.length; i++) assert.equal(out[i].start, out[i - 1].end, 'contiguous');
});

test('song profile with vocals: quieter sung phrases are verses, louder ones choruses', () => {
  // 8 intro bars, then verse (8 bars, -16 dB) / chorus (8 bars, -9 dB) twice, 8 outro bars; 2 s bars, phrases of 8 bars.
  const bars = barsOf([[8, -30], [8, -16], [8, -9], [8, -16], [8, -9], [8, -30]]);
  const structure = { introEnd: 16, outroStart: 80, drops: [], breakdowns: [], phraseBeats: 32, sections: [{ start: 0, end: 16, energy: 0.1 }, { start: 16, end: 80, energy: 0.8 }, { start: 80, end: 96, energy: 0.1 }] };
  const vocalRegions = [{ start: 17, end: 31 }, { start: 32, end: 47 }, { start: 49, end: 63 }, { start: 64, end: 79 }];
  const out = labelSections(structure, { duration: 96, bars, vocalRegions });
  assert.deepEqual(labels(out), ['intro', 'verse', 'chorus', 'verse', 'chorus', 'outro']);
  assert.equal(out[2].start, 32);
  assert.ok(out[2].confidence >= 0.5, `chorus confidence ${out[2].confidence}`);

  // Without vocal regions the same split is a guess: the confidence stays low.
  const guess = labelSections(structure, { duration: 96, bars });
  assert.deepEqual(labels(guess), ['intro', 'verse', 'chorus', 'verse', 'chorus', 'outro']);
  for (const s of guess.filter((x) => x.label === 'verse' || x.label === 'chorus')) assert.ok(s.confidence <= 0.4);

  // An instrumental (vocal stem analysed, nothing sung) is no better than no vocal data: same capped confidence.
  for (const none of [[], [{ start: 40, end: 41 }]]) {
    const inst = labelSections(structure, { duration: 96, bars, vocalRegions: none });
    assert.deepEqual(inst, guess, JSON.stringify(none));
  }
});

test('without bars the stored sections are labelled; empty or bad input gives []', () => {
  const structure = {
    introEnd: 10, outroStart: 90, drops: [60], breakdowns: [{ start: 40, end: 60 }], phraseBeats: 32,
    sections: [{ start: 0, end: 10, energy: 0.1 }, { start: 10, end: 40, energy: 0.8 }, { start: 40, end: 60, energy: 0.2 }, { start: 60, end: 90, energy: 0.9 }, { start: 90, end: 100, energy: 0.1 }],
  };
  assert.deepEqual(labels(labelSections(structure, { duration: 100 })), ['intro', 'verse', 'breakdown', 'drop', 'outro']);
  assert.deepEqual(labelSections(null), []);
  assert.deepEqual(labelSections({}, { duration: 0 }), []);
  assert.deepEqual(labels(labelSections({ sections: [{ start: 0, end: 30, energy: 0.5 }] })), ['verse']);
});

test('analyzeTrack labels the synthetic DJ track and stores version, meter and drift', () => {
  const { buf, bdStart, bdEnd } = structuredTrack(SR);
  const r = analyzeTrack(buf, SR);
  assert.equal(r.version, 2);
  assert.deepEqual(labels(r.sectionLabels), ['intro', 'verse', 'breakdown', 'drop', 'outro']);
  const bd = r.sectionLabels.find((s) => s.label === 'breakdown');
  assert.ok(Math.abs(bd.start - bdStart) < 1 && Math.abs(bd.end - bdEnd) < 2, JSON.stringify(bd));
  assert.equal(r.meter.beats, 4);
  assert.equal(r.drift.detected, false);
  assert.equal(r.vocalRegions, undefined, 'only with a vocal stem');
});
