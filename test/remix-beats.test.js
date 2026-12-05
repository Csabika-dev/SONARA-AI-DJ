// Remix Studio phase 3: the drum sequencer (src/remix/beats.js) and the synthesised kit (src/remix/kit.js).
// Determinism, step counts per meter, the kick on the grid, tempo fitting (half / double time), fills, section
// shapes, refusals, and the kit recipes the worker accepts.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  LANES, MAX_STRETCH, STYLES, STYLE_IDS, beatSupport, fitStyleTempo, generatePattern, hash32, hitTime, rng, stepsPerBar, styleFits,
} from '../src/remix/beats.js';
import { VOICES, checkRecipe, kitFor } from '../src/remix/kit.js';
import { vocalAnalysis } from './remix-fakes.js';

describe('beats: styles and tempo fitting', () => {
  test('nine styles, each with a native range around its typical tempo and every lane template 16 steps long', () => {
    assert.deepEqual(STYLE_IDS, ['house', 'deep-house', 'tech-house', 'techno', 'melodic-techno', 'progressive-house', 'drum-and-bass', 'hip-hop', 'rnb']);
    for (const id of STYLE_IDS) {
      const s = STYLES[id];
      assert.ok(s.bpm[0] < s.native && s.native < s.bpm[1], id);
      for (const lane of LANES) assert.match(s.lanes[lane], /^[Xxog?.]{16}$/, `${id}.${lane}`);
      assert.ok(s.lanes.kick.includes('X') || s.lanes.kick.includes('x'), `${id} has a kick`);
    }
  });

  test('a tempo inside the range is kept (no stretch)', () => {
    const f = fitStyleTempo('house', 124);
    assert.deepEqual([f.ok, f.stretch, f.fold, f.feel, f.targetBpm, f.patternBpm], [true, 1, 1, 'normal', 124, 124]);
  });

  test('half / double time folding: drum and bass over an 87 BPM vocal, hip-hop half-time over a 180 BPM track', () => {
    const dnb = fitStyleTempo('drum-and-bass', 87);
    assert.deepEqual([dnb.ok, dnb.fold, dnb.feel, dnb.targetBpm, dnb.patternBpm], [true, 2, 'double', 87, 174]);
    const hh = fitStyleTempo('hip-hop', 180);
    assert.deepEqual([hh.ok, hh.fold, hh.feel, hh.targetBpm, hh.patternBpm], [true, 0.5, 'half', 180, 90]);
    const fast = fitStyleTempo('techno', 70); // 140 when doubled
    assert.deepEqual([fast.ok, fast.fold, fast.stretch], [true, 2, 1]);
  });

  test('a small stretch reaches the range; beyond MAX_STRETCH the style does not fit', () => {
    const f = fitStyleTempo('house', 114); // 118 is 3.5 % faster
    assert.equal(f.ok, true);
    assert.equal(f.targetBpm, 118);
    assert.ok(f.stretch > 1 && f.stretch - 1 <= MAX_STRETCH);
    const no = fitStyleTempo('house', 100);
    assert.deepEqual([no.ok, no.reason], [false, 'tempo']);
    assert.equal(fitStyleTempo('polka', 120).reason, 'style');
    assert.equal(fitStyleTempo('house', null).reason, 'bpm');
    const fits = styleFits(124);
    assert.equal(fits.length, 9);
    assert.deepEqual(fits.filter((x) => x.ok).map((x) => x.id), ['house', 'deep-house', 'tech-house', 'techno', 'melodic-techno', 'progressive-house', 'rnb']);
  });

  test('beatSupport: a grid is needed; drift and an uncertain 3/4 are refused; four on the floor is fine', () => {
    assert.deepEqual(beatSupport(null), { ok: false, code: 'needs-analysis', meter: 4 });
    assert.equal(beatSupport(vocalAnalysis({ drift: true })).code, 'drift');
    assert.equal(beatSupport(vocalAnalysis({ meter: 3, meterConfidence: 0.3 })).code, 'meter-uncertain');
    assert.deepEqual(beatSupport(vocalAnalysis({ meter: 3, meterConfidence: 0.8 })), { ok: true, meter: 3, replace: true });
    assert.deepEqual(beatSupport(vocalAnalysis({ meterConfidence: 0 })), { ok: true, meter: 4, replace: true });
    // an unclear beat AND no meter evidence: the original drums must stay
    assert.deepEqual(beatSupport(vocalAnalysis({ meterConfidence: 0.05, bpmConfidence: 0.3 })), { ok: true, meter: 4, replace: false });
  });
});

describe('beats: patterns', () => {
  const base = { style: 'house', bpm: 124, bars: 16, intensity: 0.8, seed: 7, section: 'drop' };

  test('deterministic per seed; another seed varies the details, not the kick', () => {
    const a = generatePattern(base);
    assert.deepEqual(generatePattern(base), a);
    const b = generatePattern({ ...base, seed: 8 });
    assert.notDeepEqual(b.hits, a.hits);
    const kicks = (p) => p.hits.filter((h) => h.lane === 'kick' && !h.fill).map((h) => [h.bar, h.step]);
    assert.deepEqual(kicks(b), kicks(a));
    assert.equal(hash32('abc'), hash32('abc'));
    const r = rng(1);
    const xs = Array.from({ length: 1000 }, r);
    assert.ok(xs.every((x) => x >= 0 && x < 1));
    assert.ok(Math.abs(xs.reduce((s, x) => s + x, 0) / 1000 - 0.5) < 0.05);
  });

  test('16 steps per bar in 4/4, 12 in 3/4; every hit inside its bar', () => {
    assert.equal(stepsPerBar(4), 16);
    assert.equal(stepsPerBar(3), 12);
    for (const style of STYLE_IDS) {
      for (const meter of [4, 3]) {
        const p = generatePattern({ ...base, style, bpm: STYLES[style].native, meter });
        assert.equal(p.steps, meter === 3 ? 12 : 16);
        assert.ok(p.hits.length > 0, `${style} ${meter}/4`);
        for (const h of p.hits) {
          assert.ok(Number.isInteger(h.step) && h.step >= 0 && h.step < p.steps, `${style} step ${h.step}`);
          assert.ok(h.bar >= 0 && h.bar < p.bars);
          assert.ok(h.velocity > 0 && h.velocity <= 1);
          assert.ok(h.offset >= 0 && h.offset < 0.5, 'late by less than half a step, never early');
        }
      }
    }
  });

  test('the kick sits exactly on the beat grid at the target tempo (four on the floor: every beat)', () => {
    const bpm = 124;
    const p = generatePattern({ ...base, bpm, section: 'main', bars: 8 });
    const beat = 60 / bpm;
    const kicks = p.hits.filter((h) => h.lane === 'kick');
    assert.equal(kicks.length, 8 * 4);
    for (const h of kicks) {
      const t = h.bar * 4 * beat + hitTime(p, h);
      const beats = t / beat;
      assert.ok(Math.abs(beats - Math.round(beats)) < 1e-9, `kick at ${t}`);
      assert.equal(h.offset, 0);
    }
    // 3/4: three kicks per bar
    const w = generatePattern({ ...base, meter: 3, section: 'main', bars: 4 });
    assert.equal(w.hits.filter((h) => h.lane === 'kick').length, 12);
  });

  test('swing delays only the off-beat 16ths', () => {
    const p = generatePattern({ style: 'hip-hop', bpm: 90, bars: 4, intensity: 0.9, seed: 2, section: 'drop' });
    for (const h of p.hits.filter((x) => x.lane === 'hat' && !x.fill)) {
      if (h.step % 2 === 0) assert.ok(h.offset < 0.04, `on-beat hat ${h.offset}`);
      else assert.ok(h.offset >= STYLES['hip-hop'].swing - 1e-9);
    }
  });

  test('fills end every 8th bar (short) and every 16th bar (long), counted on the arrangement', () => {
    const p = generatePattern({ ...base, bars: 16, intensity: 0.9 });
    const fillBars = [...new Set(p.hits.filter((h) => h.fill).map((h) => h.bar))];
    assert.deepEqual(fillBars, [7, 15]);
    const firstStep = (bar) => Math.min(...p.hits.filter((h) => h.fill && h.bar === bar).map((h) => h.step));
    assert.ok(firstStep(7) >= 12, 'one beat');
    assert.ok(firstStep(15) >= 8 && firstStep(15) < 12, 'two beats');
    assert.ok(p.hits.some((h) => h.lane === 'tom'), 'toms in the fills');
    // a section that starts on bar 8 of the arrangement has its long fill on its own bar 7
    const q = generatePattern({ ...base, bars: 8, startBar: 8 });
    assert.ok(q.hits.some((h) => h.fill && h.bar === 7 && h.step < 12));
  });

  test('sections shape the groove: no kick or clap in a breakdown, a snare roll and no kick in the last build bar, the intro brings the clap in at its half, the outro strips down', () => {
    const lanesOf = (p, bar) => new Set(p.hits.filter((h) => bar === undefined || h.bar === bar).map((h) => h.lane));
    const bd = generatePattern({ ...base, section: 'breakdown' });
    assert.ok(!lanesOf(bd).has('kick') && !lanesOf(bd).has('clap'));
    const build = generatePattern({ ...base, section: 'build', bars: 8 });
    assert.ok(!lanesOf(build, 7).has('kick'));
    const rollPerBar = (bar) => build.hits.filter((h) => h.bar === bar && h.lane === 'clap').length;
    assert.ok(rollPerBar(7) > rollPerBar(0), 'the roll gets denser');
    const intro = generatePattern({ ...base, section: 'intro', bars: 16 });
    assert.ok(!lanesOf(intro, 0).has('clap') && lanesOf(intro, 12).has('clap'));
    const outro = generatePattern({ ...base, section: 'outro', bars: 16 });
    assert.deepEqual([...lanesOf(outro, 13)].sort(), ['hat', 'kick']);
    // lanes filter (the original drums stay: only percussion is added)
    const perc = generatePattern({ ...base, lanes: ['hat', 'openHat', 'perc', 'ride'] });
    assert.ok([...lanesOf(perc)].every((l) => ['hat', 'openHat', 'perc', 'ride'].includes(l)));
  });

  test('intensity adds lanes and ghost notes', () => {
    const low = generatePattern({ ...base, intensity: 0.15 });
    const high = generatePattern({ ...base, intensity: 1 });
    assert.ok(high.hits.length > low.hits.length * 2);
    assert.ok(!low.hits.some((h) => h.ghost));
    assert.ok(high.hits.some((h) => h.ghost));
    assert.ok(!new Set(low.hits.map((h) => h.lane)).has('ride'));
    assert.ok(new Set(high.hits.map((h) => h.lane)).has('ride'));
    assert.throws(() => generatePattern({ ...base, style: 'polka' }), /Unknown style/);
  });
});

describe('kit: synthesised one-shots', () => {
  test('every style has a valid recipe for every voice (no samples: oscillators and noise only)', () => {
    for (const id of STYLE_IDS) {
      const kit = kitFor(id);
      assert.equal(kit.style, id);
      assert.deepEqual(Object.keys(kit.voices).sort(), [...VOICES].sort());
      for (const [voice, r] of Object.entries(kit.voices)) {
        assert.deepEqual(checkRecipe(r), { ok: true }, `${id}.${voice}`);
        assert.ok(!JSON.stringify(r).match(/\.(wav|flac|mp3)|https?:/), 'no sample files or URLs');
      }
    }
    assert.equal(kitFor('unknown').style, 'house');
    assert.equal(kitFor('house').voices.riser.sustain, true);
    assert.deepEqual(kitFor('techno'), kitFor('techno'));
    assert.equal(checkRecipe({ duration: 1, gainDb: 0, drive: 0, layers: [{ osc: 'saw', freq: 100, attack: 0, decay: 1, level: 1 }] }).ok, false);
  });
});
