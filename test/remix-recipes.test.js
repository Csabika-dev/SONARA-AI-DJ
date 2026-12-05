// Remix Studio stem-edit recipes (src/remix/recipes.js): request validation, RenderPlan snapshots and the inherited
// analysis. Pure: no Python, no files.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  CEILING_DB, DEFAULT_INTRO_BARS, GAIN_MIN_DB, MODELS, RECIPE_VERSION, STEMS, buildStemEditPlan, editAnalysis, editTitle,
  normalizeStemEdit, planDuration, presetGains, recipeKey,
} from '../src/remix/recipes.js';

const ANALYSIS = {
  duration: 240, bpm: 120, beatInterval: 0.5, beatOffset: 0.25,
  key: { tonic: 'A', mode: 'minor', camelot: '8A', confidence: 0.8 },
  energy: 0.7, danceability: 0.8, loudness: { rmsDb: -12, peakDb: -0.5, lufs: -9 },
  structure: { introEnd: 16.25, outroStart: 208.25, drops: [64.25], breakdowns: [{ start: 120.25, end: 136.25 }], phraseBeats: 32, sections: [{ start: 0, end: 16.25, energy: 0.3 }] },
  waveform: Array.from({ length: 200 }, (_, i) => (i % 10) / 10),
};

describe('normalizeStemEdit', () => {
  test('presets and defaults', () => {
    assert.deepEqual(normalizeStemEdit({ preset: 'instrumental' }), { ok: true, value: { preset: 'instrumental', gains: null, introBars: null, quality: 'fast' } });
    assert.deepEqual(normalizeStemEdit({ preset: 'extended-intro' }).value.introBars, DEFAULT_INTRO_BARS);
    const r = normalizeStemEdit({ preset: 'rebalance', gains: { vocals: 4.26, drums: -3 }, quality: 'high' });
    assert.deepEqual(r.value, { preset: 'rebalance', gains: { vocals: 4.5, drums: -3, bass: 0, other: 0 }, introBars: null, quality: 'high' });
  });

  test('refusals', () => {
    for (const bad of [null, [], { preset: 'nope' }, { preset: 'instrumental', quality: 'ultra' },
      { preset: 'rebalance', gains: { vocals: 7 } }, { preset: 'rebalance', gains: { piano: 0 } }, { preset: 'rebalance', gains: 'loud' },
      { preset: 'rebalance', gains: { vocals: -60, drums: -60, bass: -60, other: -60 } }, { preset: 'extended-intro', introBars: 12 },
      { preset: 'rebalance', gains: { vocals: Number.NaN } }]) {
      const r = normalizeStemEdit(bad);
      assert.equal(r.ok, false, JSON.stringify(bad));
      assert.equal(typeof r.error, 'string');
    }
  });

  test('recipeKey changes with the recipe, the model and the source file version', () => {
    const a = normalizeStemEdit({ preset: 'instrumental' }).value;
    const k = recipeKey(a, { trackId: 'aaaa', fingerprint: 'x-1' });
    assert.equal(k, recipeKey({ ...a }, { trackId: 'aaaa', fingerprint: 'x-1' }));
    assert.notEqual(k, recipeKey(a, { trackId: 'aaaa', fingerprint: 'x-2' }));
    assert.notEqual(k, recipeKey({ ...a, quality: 'high' }, { trackId: 'aaaa', fingerprint: 'x-1' }));
    assert.notEqual(k, recipeKey({ ...a, preset: 'acapella' }, { trackId: 'aaaa', fingerprint: 'x-1' }));
    assert.match(k, new RegExp(`"model":"${MODELS.fast}"`));
  });
});

describe('buildStemEditPlan', () => {
  test('instrumental: every stem but vocals from the start, unity gain (snapshot)', () => {
    const plan = buildStemEditPlan(normalizeStemEdit({ preset: 'instrumental' }).value, ANALYSIS);
    assert.deepEqual(plan, {
      version: RECIPE_VERSION, kind: 'stem-edit', preset: 'instrumental', stems: ['drums', 'bass', 'other'],
      clips: [
        { stem: 'drums', gainDb: 0, from: 0, to: null, at: 0, fadeIn: 0, fadeOut: 0 },
        { stem: 'bass', gainDb: 0, from: 0, to: null, at: 0, fadeIn: 0, fadeOut: 0 },
        { stem: 'other', gainDb: 0, from: 0, to: null, at: 0, fadeIn: 0, fadeOut: 0 },
      ],
      master: { match: 'stems-sum', ceilingDb: CEILING_DB }, shift: 0, beatOffset: 0.25,
    });
  });

  test('acapella: vocals only; works without an analysis', () => {
    const plan = buildStemEditPlan(normalizeStemEdit({ preset: 'acapella' }).value, null);
    assert.deepEqual(plan.stems, ['vocals']);
    assert.deepEqual(plan.clips.map((c) => [c.stem, c.gainDb, c.at]), [['vocals', 0, 0]]);
    assert.equal(plan.beatOffset, null);
  });

  test('rebalance: per-stem gains, muted stems left out', () => {
    const plan = buildStemEditPlan(normalizeStemEdit({ preset: 'rebalance', gains: { vocals: 3, drums: -6, bass: GAIN_MIN_DB, other: 0 } }).value);
    assert.deepEqual(plan.clips.map((c) => [c.stem, c.gainDb]), [['vocals', 3], ['drums', -6], ['other', 0]]);
    assert.deepEqual(presetGains('rebalance', null), { vocals: 3, drums: -3, bass: 0, other: 0 });
  });

  test('extended intro: drum loops on the bar grid, the original lands on a downbeat (snapshot)', () => {
    const plan = buildStemEditPlan(normalizeStemEdit({ preset: 'extended-intro', introBars: 16 }).value, ANALYSIS);
    // bar = 2 s; 16 bars = 32 s; the first downbeat (0.25 s) of the original lands at 32 s → original starts at 31.75 s.
    assert.equal(plan.shift, 31.75);
    assert.equal(plan.beatOffset, 0);
    assert.deepEqual(plan.loop, { start: 16.25, bars: 8 }); // loop taken from the first downbeat after the intro
    const loops = plan.clips.filter((c) => c.at < plan.shift && c.stem === 'drums');
    assert.deepEqual(loops.map((c) => [c.from, c.to, c.at]), [[16.25, 32.25, 0], [16.25, 32.25, 16]]);
    const originals = plan.clips.filter((c) => c.to === null);
    assert.deepEqual(originals.map((c) => [c.stem, c.at]), STEMS.map((s) => [s, 31.75]));
    // Every loop starts on a whole bar of the output grid.
    for (const c of loops) assert.equal(c.at % 2, 0);
    assert.equal(planDuration(plan, 240), 271.75);
  });

  test('extended intro refuses a track without a beat grid, and a tiny track', () => {
    const spec = normalizeStemEdit({ preset: 'extended-intro' }).value;
    assert.throws(() => buildStemEditPlan(spec, null), { code: 'needs-analysis' });
    assert.throws(() => buildStemEditPlan(spec, { duration: 200 }), { code: 'needs-analysis' });
    assert.throws(() => buildStemEditPlan(spec, { ...ANALYSIS, duration: 3 }), { code: 'too-short' });
  });

  test('a short track loops a shorter phrase; the loop falls back to the first downbeat', () => {
    const plan = buildStemEditPlan(normalizeStemEdit({ preset: 'extended-intro', introBars: 8 }).value, { ...ANALYSIS, duration: 12.25, structure: { introEnd: 11 } });
    assert.equal(plan.loop.bars, 3);
    assert.equal(plan.loop.start, 0.25);
  });
});

describe('editAnalysis', () => {
  test('a plain edit inherits everything (duration from the render)', () => {
    const plan = buildStemEditPlan(normalizeStemEdit({ preset: 'instrumental' }).value, ANALYSIS);
    const a = editAnalysis(ANALYSIS, plan, { duration: 240.01 });
    assert.equal(a.duration, 240.01);
    assert.deepEqual({ ...a, duration: 240 }, ANALYSIS);
    assert.notEqual(a.structure, ANALYSIS.structure, 'a copy, not the source object');
  });

  test('the extended intro shifts every time and adds the intro section', () => {
    const plan = buildStemEditPlan(normalizeStemEdit({ preset: 'extended-intro', introBars: 16 }).value, ANALYSIS);
    const a = editAnalysis(ANALYSIS, plan, {});
    assert.equal(a.duration, 271.75);
    assert.equal(a.beatOffset, 0);
    assert.equal(a.bpm, 120);
    assert.equal(a.structure.introEnd, 48);
    assert.equal(a.structure.outroStart, 240);
    assert.deepEqual(a.structure.drops, [96]);
    assert.deepEqual(a.structure.breakdowns, [{ start: 152, end: 168 }]);
    assert.deepEqual(a.structure.sections[0], { start: 0, end: 31.75, energy: 0.5 });
    assert.equal(a.waveform.length, 200);
    // The grid still lines up: the original's downbeats (0.25 + 2k) moved to 32 + 2k, on the new grid (0 + 2k).
    assert.equal((ANALYSIS.beatOffset + plan.shift - a.beatOffset) % 2, 0);
  });

  test('vocal regions and section labels (analysis v2): empty without vocals, shifted by the extended intro', () => {
    const v2 = {
      ...ANALYSIS, version: 2, meter: { beats: 4, confidence: 0.6 },
      vocalRegions: [{ start: 20, end: 40, confidence: 0.9 }],
      sectionLabels: [{ start: 0, end: 16.25, label: 'intro', confidence: 0.7 }, { start: 16.25, end: 240, label: 'chorus', confidence: 0.5 }],
    };
    const inst = editAnalysis(v2, buildStemEditPlan(normalizeStemEdit({ preset: 'instrumental' }).value, v2), {});
    assert.deepEqual(inst.vocalRegions, []);
    assert.deepEqual(inst.sectionLabels, v2.sectionLabels);
    const aca = editAnalysis(v2, buildStemEditPlan(normalizeStemEdit({ preset: 'acapella' }).value, v2), {});
    assert.deepEqual(aca.vocalRegions, v2.vocalRegions);
    const ext = editAnalysis(v2, buildStemEditPlan(normalizeStemEdit({ preset: 'extended-intro', introBars: 16 }).value, v2), {});
    assert.deepEqual(ext.vocalRegions, [{ start: 51.75, end: 71.75, confidence: 0.9 }]);
    assert.deepEqual(ext.sectionLabels.map((x) => [x.start, x.label]), [[0, 'intro'], [31.75, 'intro'], [48, 'chorus']]);
    assert.equal(ext.meter.beats, 4);
    assert.equal(editAnalysis(ANALYSIS, buildStemEditPlan(normalizeStemEdit({ preset: 'instrumental' }).value, ANALYSIS), {}).vocalRegions, undefined);
  });

  test('no source analysis → null; titles', () => {
    assert.equal(editAnalysis(null, { shift: 0 }), null);
    assert.equal(editTitle('Strobe', 'instrumental'), 'Strobe (Instrumental)');
    assert.equal(editTitle('', 'extended-intro'), 'Unknown title (Extended Intro)');
  });
});
