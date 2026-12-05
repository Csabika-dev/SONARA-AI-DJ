// Remix Studio phase 3: the vocal-remix arrangement (src/remix/arrange.js). Phrase-aligned boundaries, the beat-only
// intro and outro, the build before the first hook, the breakdown where the vocals carry and the drop after it,
// vocals never cut inside a region, trimming at clean boundaries, and the drum modes.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DRUM_MODES, LENGTH_IDS, arrange, hasStrongBeat, resolveDrums, sourceGrid } from '../src/remix/arrange.js';
import { POP_SONG, vocalAnalysis } from './remix-fakes.js';

const pop = (opts = {}) => vocalAnalysis({ ...POP_SONG, ...opts });

/** Every region either completely inside a vocal clip's [from, to] or completely outside all of them. */
function assertNoCut(arr, regions) {
  const vocalClips = arr.clips.filter((c) => c.stem === 'vocals');
  assert.ok(vocalClips.length > 0);
  for (const r of regions) {
    for (const c of vocalClips) {
      const inside = r.start >= c.from - 1e-9 && r.end <= c.to + 1e-9;
      const outside = r.end <= c.from + 1e-9 || r.start >= c.to - 1e-9;
      assert.ok(inside || outside, `region ${r.start}-${r.end} cut by clip ${c.from}-${c.to}`);
    }
  }
}

describe('arrange: grid', () => {
  test('sourceGrid: bars from the first downbeat, 8-bar phrases from phraseBeats 32, the phrase phase fitted to the song', () => {
    const g = sourceGrid(pop());
    assert.equal(g.meter, 4);
    assert.equal(g.phraseBars, 8);
    assert.equal(g.phraseBeats, 32);
    assert.ok(Math.abs(g.downbeat0 - 0.3) < 1e-9);
    assert.equal(g.phase, 0);
    assert.equal(g.nBars, 112);
    // the same song starting two bars later on the grid: the phase follows the sections and vocals
    const shifted = vocalAnalysis({ ...POP_SONG, vocals: POP_SONG.vocals.map(([a, b]) => [a + 2, b + 2]), labels: POP_SONG.labels.map(([a, b, l]) => [a + 2, b + 2, l]) });
    assert.equal(sourceGrid(shifted).phase, 2);
    assert.throws(() => sourceGrid({ duration: 100 }), (e) => e.code === 'needs-analysis');
  });
});

describe('arrange: the layout', () => {
  for (const length of LENGTH_IDS) {
    test(`${length}: every boundary on a phrase (multiple of phraseBeats), sections contiguous, the last one ends the remix`, () => {
      const a = pop();
      const arr = arrange({ analysis: a, style: 'house', length });
      let at = 0;
      for (const s of arr.sections) {
        assert.equal(s.startBar, at, `${s.section} starts where the previous ended`);
        assert.equal((s.startBar * arr.beatsPerBar) % arr.phraseBeats, 0, `${s.section} at bar ${s.startBar}`);
        assert.equal((s.bars * arr.beatsPerBar) % arr.phraseBeats, 0, `${s.section} is ${s.bars} bars`);
        at += s.bars;
      }
      assert.equal(at, arr.totalBars);
      assert.ok(Math.abs(arr.duration - arr.totalBars * arr.bar) < 1e-3);
      assertNoCut(arr, a.vocalRegions);
    });
  }

  test('beat-only intro (16–32 bars) and outro; the vocals come in on a phrase boundary right after the intro', () => {
    for (const [length, bars] of [['short', 16], ['standard', 32], ['extended', 32]]) {
      const arr = arrange({ analysis: pop(), style: 'house', length });
      const intro = arr.sections.filter((s) => s.startBar < arr.introBars);
      assert.equal(arr.introBars, bars);
      for (const s of intro) assert.deepEqual([s.layers.vocals, s.layers.bass, s.layers.other, s.layers.drums], [0, 0, 0, 0]);
      const outro = arr.sections[arr.sections.length - 1];
      assert.equal(outro.section, 'outro');
      assert.equal(outro.bars, bars);
      assert.deepEqual([outro.layers.vocals, outro.layers.bass, outro.layers.other, outro.layers.beat], [0, 0, 0, 1]);
      const vocal = arr.clips.find((c) => c.stem === 'vocals');
      // the vocal clip may lead in with the pickup (less than one bar before the boundary), never more
      assert.ok(vocal.at <= arr.introBars * arr.bar + 1e-4 && vocal.at > (arr.introBars - 1) * arr.bar, `vocals at ${vocal.at}`);
      const inst = arr.clips.find((c) => c.stem === 'other');
      assert.ok(Math.abs(inst.at - arr.introBars * arr.bar) < 1e-4, 'the instrumental starts exactly on the boundary');
    }
  });

  test('a pickup before the first vocal phrase is kept whole and starts in the intro’s last bar', () => {
    const a = pop();
    const arr = arrange({ analysis: a, style: 'house' });
    const vocal = arr.clips.find((c) => c.stem === 'vocals');
    assert.ok(vocal.from <= a.vocalRegions[0].start);
    assert.ok(a.vocalRegions[0].start - vocal.from < 0.1);
    assert.equal(arr.source.fromBar, 16, 'the body starts at the vocal phrase, not a phrase earlier for the pickup');
  });

  test('a build before the first hook, the hooks drop, one breakdown where the vocals carry, a drop after it', () => {
    const arr = arrange({ analysis: pop(), style: 'house', energy: 0.6 });
    const roles = arr.sections.map((s) => s.section);
    assert.deepEqual(roles, ['intro', 'main', 'build', 'drop', 'main', 'build', 'drop', 'breakdown', 'drop', 'outro'], JSON.stringify(arr.sections));
    const firstDrop = arr.sections.findIndex((s) => s.section === 'drop');
    assert.equal(arr.sections[firstDrop - 1].section, 'build');
    const bd = arr.sections.find((s) => s.section === 'breakdown');
    assert.equal(bd.layers.vocals, 1, 'the vocals carry the breakdown');
    assert.ok(bd.layers.beat < 1, 'a quieter beat (the breakdown pattern has no kick)');
    assert.ok(bd.layers.bass < 1);
    const after = arr.sections[arr.sections.indexOf(bd) + 1];
    assert.equal(after.section, 'drop');
  });

  test('when the vocals open with the hook, the intro’s last phrase is the build', () => {
    const a = vocalAnalysis({ bars: 64, vocals: [[16, 31], [32, 47]], labels: [[0, 16, 'intro'], [16, 32, 'chorus'], [32, 48, 'verse'], [48, 64, 'outro']] });
    const arr = arrange({ analysis: a, style: 'techno' });
    assert.deepEqual(arr.sections.slice(0, 3).map((s) => [s.section, s.startBar, s.bars]), [['intro', 0, 24], ['build', 24, 8], ['drop', 32, 16]]);
    assert.equal(arr.sections[1].layers.vocals, 0, 'the intro build is still beat only');
  });

  test('short: trimmed only at a boundary no vocal region crosses', () => {
    const a = pop({ vocals: [[16, 30], [32, 41], [40.5, 50], [50.5, 62], [64, 79.5], [80, 87], [88.5, 95.5]] });
    const arr = arrange({ analysis: a, style: 'house', length: 'short' });
    const vocal = arr.clips.find((c) => c.stem === 'vocals');
    const bodyBars = arr.source.toBar - arr.source.fromBar;
    assert.ok(bodyBars <= 64 && bodyBars % 8 === 0, `body ${bodyBars}`);
    assertNoCut(arr, a.vocalRegions);
    const cut = a.vocalRegions.filter((r) => r.start < vocal.to && r.end > vocal.to);
    assert.deepEqual(cut, []);
    // a region over every boundary: the body cannot be trimmed, the whole vocal span stays
    const long = pop({ vocals: [[16, 100]] });
    const all = arrange({ analysis: long, style: 'house', length: 'short' });
    assertNoCut(all, long.vocalRegions);
    assert.ok(all.source.toBar - all.source.fromBar > 64);
  });

  test('extended: an instrumental drop after the body (no vocals in it), longer than standard', () => {
    const std = arrange({ analysis: pop(), style: 'house', length: 'standard' });
    const ext = arrange({ analysis: pop(), style: 'house', length: 'extended' });
    assert.equal(ext.totalBars, std.totalBars + 16);
    const extra = ext.sections.find((s) => s.instrumental);
    assert.equal(extra.section, 'drop');
    assert.equal(extra.layers.vocals, 0);
    const vocal = ext.clips.find((c) => c.stem === 'vocals');
    assert.ok(vocal.at + (vocal.to - vocal.from) <= (extra.startBar + 1) * ext.bar, 'at most a tail rings into it');
    assert.ok(ext.clips.filter((c) => c.stem === 'other').length >= 2, 'the instrumental is looped under it');
  });

  test('drum modes: replace / blend / enhance / keep; auto enhances a source that already has a strong electronic beat', () => {
    assert.deepEqual(DRUM_MODES, ['auto', 'keep', 'blend', 'enhance', 'replace']);
    const club = pop({ danceability: 0.8, bpmConfidence: 0.9 });
    assert.equal(hasStrongBeat(club), true);
    assert.equal(hasStrongBeat(pop({ danceability: 0.3 })), false);
    assert.equal(resolveDrums('auto', { intensity: 0.6, strongBeat: true }), 'enhance');
    assert.equal(resolveDrums('auto', { intensity: 0.9, strongBeat: true }), 'blend');
    assert.equal(resolveDrums('auto', { intensity: 0.6, strongBeat: false }), 'replace');
    assert.equal(resolveDrums('auto', { intensity: 0.2, strongBeat: false }), 'blend');
    assert.equal(resolveDrums('replace', { replaceAllowed: false }), 'blend');
    const body = (arr) => arr.sections.find((s) => s.section === 'drop');
    const enh = arrange({ analysis: club, style: 'house', intensity: 0.6 });
    assert.equal(enh.drums, 'enhance');
    assert.equal(body(enh).layers.drums, 1);
    assert.ok(!body(enh).lanes.includes('kick') && body(enh).lanes.includes('hat'), 'only percussion on top');
    const rep = arrange({ analysis: pop(), style: 'house', drums: 'replace' });
    assert.equal(body(rep).layers.drums, 0);
    assert.ok(!rep.clips.some((c) => c.stem === 'drums'), 'the original drums are not even rendered');
    const keep = arrange({ analysis: pop(), style: 'house', drums: 'keep' });
    assert.equal(body(keep).layers.beat, 0);
    assert.equal(keep.sections[0].layers.beat, 1, 'the new intro still has the beat');
    const blend = arrange({ analysis: pop(), style: 'house', drums: 'blend', intensity: 0.5 });
    assert.deepEqual([body(blend).layers.drums, body(blend).layers.beat], [0.5, 0.7]);
  });

  test('tempo: a stretched remix keeps the source timeline in source seconds and scales the remix bar', () => {
    const a = vocalAnalysis({ ...POP_SONG, bpm: 115 });
    const arr = arrange({ analysis: a, style: 'tech-house' }); // 122 minimum → stretch
    assert.ok(arr.stretch > 1);
    assert.ok(Math.abs(arr.bpm - 122) < 1e-6);
    assert.ok(Math.abs(arr.bar - (60 / 122) * 4) < 1e-5);
    const vocal = arr.clips.find((c) => c.stem === 'vocals');
    assertNoCut(arr, a.vocalRegions);
    assert.ok(vocal.from > 0 && vocal.to <= a.duration);
  });

  test('refusals: no vocals, a style that does not fit the tempo', () => {
    assert.throws(() => arrange({ analysis: pop({ vocals: [] }), style: 'house' }), (e) => e.code === 'no-vocals');
    assert.throws(() => arrange({ analysis: pop(), style: 'drum-and-bass' }), (e) => e.code === 'style-tempo');
  });
});
