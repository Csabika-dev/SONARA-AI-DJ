import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateAnalysis, trackFieldsFromAnalysis, mergeStoredAnalysis, ANALYSIS_VERSION } from '../server/analysis-store.js';
import { mergeAnalysis, needsAnalysis, isAnalysed } from '../src/providers/common.js';
import { beatLength, phraseGrid } from '../src/engine/transitions.js';
import { analysisVersionOf } from '../src/analysis/index.js';

const V1 = Object.freeze({
  duration: 200, bpm: 125, bpmConfidence: 0.9, beatInterval: 0.48, beatOffset: 0.3,
  key: { tonic: 'A', mode: 'minor', camelot: '8A', confidence: 0.7 }, energy: 0.7, danceability: 0.8,
  loudness: { rmsDb: -11, peakDb: -0.4, lufs: -9 },
  structure: { introEnd: 15.66, outroStart: 184.2, drops: [92.46], breakdowns: [{ start: 77, end: 92.46 }], phraseBeats: 32, sections: [{ start: 0, end: 15.66, energy: 0.2 }, { start: 15.66, end: 200, energy: 0.9 }] },
  waveform: [0.1, 0.5],
});
const V2 = Object.freeze({
  ...V1,
  meter: { beats: 3, confidence: 0.8 },
  drift: { detected: false, ms: 4.2 },
  sectionLabels: [{ start: 0, end: 15.66, label: 'intro', confidence: 0.7 }, { start: 15.66, end: 200, label: 'chorus', confidence: 0.5 }],
  vocalRegions: [{ start: 20, end: 40.5, confidence: 0.9 }],
  version: 2,
});

test('the schema accepts version-1 entries unchanged and the version-2 fields', () => {
  assert.equal(ANALYSIS_VERSION, 2);
  const one = validateAnalysis(JSON.parse(JSON.stringify(V1)));
  assert.ok(one.ok);
  assert.deepEqual(one.value, V1);
  const two = validateAnalysis(JSON.parse(JSON.stringify(V2)));
  assert.ok(two.ok, two.error);
  assert.deepEqual(two.value, V2);
  assert.equal(analysisVersionOf(V1), 1);
  assert.equal(analysisVersionOf(V2), 2);
});

test('the schema rejects bad version-2 fields and strips unknown ones', () => {
  assert.equal(validateAnalysis({ ...V2, meter: { beats: 5 } }).ok, false);
  assert.equal(validateAnalysis({ ...V2, sectionLabels: [{ start: 0, end: 1, label: 'bridge' }] }).ok, false);
  assert.equal(validateAnalysis({ ...V2, vocalRegions: [{ start: -1, end: 1 }] }).ok, false);
  assert.equal(validateAnalysis({ ...V2, drift: { detected: 'yes' } }).ok, false);
  const many = Array.from({ length: 2001 }, (_, i) => ({ start: i, end: i + 0.5 }));
  assert.equal(validateAnalysis({ ...V2, vocalRegions: many }).ok, false);
  const stripped = validateAnalysis({ ...V2, beats: [1, 2, 3], secret: 'x' });
  assert.ok(stripped.ok);
  assert.equal(stripped.value.beats, undefined);
  assert.equal(stripped.value.secret, undefined);
});

test('library fields keep beatInterval and sections and add meter, labels, vocals and the version', () => {
  const one = trackFieldsFromAnalysis(V1);
  assert.equal(one.structure.beatInterval, 0.48);
  assert.deepEqual(one.structure.sections, V1.structure.sections);
  assert.equal(one.meter, 4);
  assert.deepEqual(one.sectionLabels, []);
  assert.equal(one.vocalRegions, null);
  assert.equal(one.analysisVersion, 1);
  const two = trackFieldsFromAnalysis(V2);
  assert.equal(two.meter, 3);
  assert.equal(two.meterConfidence, 0.8);
  assert.deepEqual(two.sectionLabels, V2.sectionLabels);
  assert.deepEqual(two.vocalRegions, V2.vocalRegions);
  assert.equal(two.analysisVersion, 2);
});

test('mergeAnalysis preserves beatInterval and sections, so transitions read the real beat length', () => {
  const t = mergeAnalysis({ id: 'x', title: 'T', bpm: 100, estimated: true }, V2);
  assert.equal(t.structure.beatInterval, 0.48);
  assert.deepEqual(t.structure.sections, V1.structure.sections);
  assert.equal(t.meter, 3);
  assert.deepEqual(t.vocalRegions, V2.vocalRegions);
  assert.deepEqual(t.sectionLabels, V2.sectionLabels);
  assert.equal(t.analysisVersion, 2);
  assert.ok(isAnalysed(t));
  // bpm is rounded for display (125); the grid uses the measured interval, not 60 / bpm.
  assert.equal(beatLength(t), 0.48);
  assert.equal(phraseGrid(t).beat, 0.48);
  const old = mergeAnalysis({ id: 'y' }, { ...V1, beatInterval: undefined });
  assert.equal(old.structure.beatInterval, undefined);
  assert.equal(beatLength(old), 60 / 125, 'falls back to 60 / bpm without an interval');
  assert.equal(old.meter, 4);
  assert.equal(old.vocalRegions, null);
  assert.equal(old.analysisVersion, 1);
});

test('needsAnalysis: unanalysed and older-version tracks; current and unversioned (capture) tracks are left alone', () => {
  assert.equal(needsAnalysis({ id: 'a' }), true);
  assert.equal(needsAnalysis({ id: 'a', estimated: true, structure: {} }), true);
  assert.equal(needsAnalysis(mergeAnalysis({ id: 'b' }, V1)), true);
  assert.equal(needsAnalysis(mergeAnalysis({ id: 'c' }, V2)), false);
  assert.equal(needsAnalysis({ id: 'd', bpm: 120, structure: {}, estimated: false }), false);
  assert.equal(needsAnalysis({ id: 'e', structure: {}, analysis: { ...V1 } }), true);
});

test('a re-analysis PUT keeps the stored vocal regions (they come from the vocal stem)', () => {
  const next = { ...V1, version: 2 };
  assert.deepEqual(mergeStoredAnalysis(V2, next).vocalRegions, V2.vocalRegions);
  assert.equal(mergeStoredAnalysis(V1, next), next);
  assert.equal(mergeStoredAnalysis(null, next), next);
  assert.equal(mergeStoredAnalysis(V2, { ...next, duration: 180 }).vocalRegions, undefined, 'another file: stale regions dropped');
  const replaced = { ...next, vocalRegions: [] };
  assert.deepEqual(mergeStoredAnalysis(V2, replaced).vocalRegions, []);
});
