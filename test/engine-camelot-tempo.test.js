import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  toCamelot, fromCamelot, parseCamelot, keyNameToCamelot, transposeCamelot, harmonicScore, harmonicLabel, pitchClass, PITCH_NAMES,
} from '../src/engine/camelot.js';
import { foldBpm, bpmDiff, tempoScore, matchRate, semitonesForRate, MAX_STRETCH } from '../src/engine/tempo.js';

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≉ ${b}`);

describe('camelot', () => {
  test('all 24 Camelot codes round-trip through pitch class + mode', () => {
    const seen = new Set();
    for (let n = 1; n <= 12; n++) {
      for (const letter of ['A', 'B']) {
        const code = `${n}${letter}`;
        const k = fromCamelot(code);
        assert.equal(k.mode, letter === 'A' ? 'minor' : 'major');
        assert.equal(toCamelot(k.pc, k.mode), code);
        assert.equal(keyNameToCamelot(k.name), code);
        seen.add(`${k.pc}${k.mode}`);
      }
    }
    assert.equal(seen.size, 24, 'every code maps to a distinct key');
  });

  test('all 24 keys round-trip from pitch class + mode', () => {
    for (let pc = 0; pc < 12; pc++) {
      for (const mode of ['major', 'minor']) {
        const k = fromCamelot(toCamelot(pc, mode));
        assert.deepEqual([k.pc, k.mode], [pc, mode]);
      }
    }
  });

  test('reference keys match the standard wheel', () => {
    assert.equal(keyNameToCamelot('Am'), '8A');
    assert.equal(keyNameToCamelot('C'), '8B');
    assert.equal(keyNameToCamelot('Cm'), '5A');
    assert.equal(keyNameToCamelot('E'), '12B');
    assert.equal(keyNameToCamelot('Bbm'), '3A');
    assert.equal(keyNameToCamelot('F#'), '2B');
    assert.equal(keyNameToCamelot('Dbminor'), '12A', 'flat spelling with "minor" suffix');
    assert.equal(keyNameToCamelot('nonsense'), null);
    assert.equal(fromCamelot('8A').name, 'Am');
  });

  test('parsing and pitch helpers', () => {
    assert.deepEqual(parseCamelot(' 12b '), { number: 12, letter: 'B' });
    assert.equal(parseCamelot('13A'), null);
    assert.equal(parseCamelot('0B'), null);
    assert.equal(parseCamelot(null), null);
    assert.equal(fromCamelot('x'), null);
    assert.equal(pitchClass('Bb'), 10);
    assert.equal(pitchClass('Cb'), 11);
    assert.equal(PITCH_NAMES.length, 12);
    assert.throws(() => pitchClass('H'));
  });

  test('transposing moves around the wheel (7 semitones = one step clockwise)', () => {
    assert.equal(transposeCamelot('8A', 7), '9A');
    assert.equal(transposeCamelot('8A', 12), '8A');
    assert.equal(transposeCamelot('8B', 2), '10B');
    assert.equal(transposeCamelot('bad', 1), null);
  });

  test('harmonic scores and labels', () => {
    assert.equal(harmonicScore('8A', '8A'), 1);
    assert.equal(harmonicScore('8A', '9A'), 0.9);
    assert.equal(harmonicScore('12A', '1A'), 0.9, 'wheel wraps around');
    assert.equal(harmonicScore('8A', '8B'), 0.85);
    assert.equal(harmonicScore('8A', '10A'), 0.6);
    assert.equal(harmonicScore('8A', '9B'), 0.5);
    assert.ok(harmonicScore('8A', '2A') <= 0.1, 'tritone away clashes');
    assert.equal(harmonicScore('8A', undefined), 0.5);
    assert.equal(harmonicScore(null, '8A', 0.3), 0.3);
    assert.equal(harmonicScore('3B', '5A'), harmonicScore('5A', '3B'), 'symmetric');
    assert.equal(harmonicLabel('8A', '8A'), 'Same key');
    assert.equal(harmonicLabel('8A', '7A'), 'Harmonic neighbour');
    assert.equal(harmonicLabel('8A', '8B'), 'Relative key');
    assert.equal(harmonicLabel('8A', '10A'), 'Energy boost');
    assert.equal(harmonicLabel('8A', '9B'), 'Mood shift');
    assert.equal(harmonicLabel('8A', '2A'), 'Key clash');
    assert.equal(harmonicLabel('8A', null), 'Key unknown');
  });
});

describe('tempo', () => {
  test('foldBpm doubles/halves to the nearest octave of the reference', () => {
    assert.equal(foldBpm(70, 140), 140);
    assert.equal(foldBpm(64, 128), 128);
    assert.equal(foldBpm(256, 128), 128);
    assert.equal(foldBpm(174, 87), 87);
    assert.equal(foldBpm(87, 174), 174);
    assert.equal(foldBpm(100, 128), 100, 'already the closest octave');
    assert.equal(foldBpm(128, 128), 128);
    assert.equal(foldBpm(0, 128), 0, 'unknown stays unknown');
    assert.equal(foldBpm(120, 0), 120);
  });

  test('bpmDiff is the fractional distance after folding', () => {
    close(bpmDiff(128, 126), 2 / 128);
    assert.equal(bpmDiff(140, 70), 0, 'half time is the same pulse');
    close(bpmDiff(120, 126), 0.05);
    assert.equal(bpmDiff(0, 120), null);
    assert.equal(bpmDiff(120, undefined), null);
    assert.equal(bpmDiff(NaN, 120), null);
  });

  test('tempoScore: 1 within 2 %, linear to 0 at 10 %, 0.5 when unknown', () => {
    assert.equal(tempoScore(128, 128), 1);
    assert.equal(tempoScore(100, 102), 1);
    close(tempoScore(100, 106), 0.5);
    assert.equal(tempoScore(100, 110), 0);
    assert.equal(tempoScore(100, 125), 0);
    assert.equal(tempoScore(128, 64), 1, 'double time counts as a match');
    assert.equal(tempoScore(null, 128), 0.5);
  });

  test('matchRate tempo-matches the incoming track, folded and clamped to ±8 %', () => {
    close(matchRate(128, 126), 128 / 126);
    assert.equal(matchRate(128, 64), 1, 'half-time track plays at its own speed');
    close(matchRate(128, 65), 128 / 130);
    assert.equal(matchRate(128, 100), 1 + MAX_STRETCH, 'clamped up');
    assert.equal(matchRate(100, 128), 1 - MAX_STRETCH, 'clamped down');
    assert.equal(matchRate(0, 128), 1);
    assert.equal(matchRate(128, null), 1);
  });

  test('semitonesForRate', () => {
    assert.equal(semitonesForRate(1), 0);
    assert.equal(semitonesForRate(2), 12);
    close(semitonesForRate(0.5), -12);
    close(semitonesForRate(1.08), 12 * Math.log2(1.08));
  });
});
