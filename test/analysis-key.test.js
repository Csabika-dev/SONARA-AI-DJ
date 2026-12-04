import { test } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeTrack, detectKey } from '../src/analysis/index.js';
import { addNotes, beatTrack } from './analysis-synth.js';

const SR = 22050;

/** Chord progression (MIDI note lists), each chord `each` seconds, played twice, optionally over drums. */
function progression(chords, { each = 2, drums = false } = {}) {
  const seconds = chords.length * each * 2;
  const buf = drums ? beatTrack(124, seconds, SR) : new Float32Array(seconds * SR);
  let t = 0;
  for (let r = 0; r < 2; r++) for (const c of chords) { addNotes(buf, SR, t, each, c, 0.1); t += each; }
  return buf;
}

const CASES = [
  { name: 'sustained A-minor triad', chords: [[57, 60, 64]], camelot: '8A', tonic: 'A', mode: 'minor' },
  { name: 'C-major progression C-F-G-C', chords: [[48, 60, 64, 67], [53, 57, 60, 65], [55, 59, 62, 67], [48, 60, 64, 67]], camelot: '8B', tonic: 'C', mode: 'major' },
  { name: 'A-minor progression Am-Dm-E-Am', chords: [[57, 60, 64], [50, 57, 62, 65], [52, 56, 59, 64], [45, 57, 60, 64]], camelot: '8A', tonic: 'A', mode: 'minor' },
  { name: 'G-major progression G-C-D-G', chords: [[43, 59, 62, 67], [48, 60, 64, 67], [50, 57, 62, 66], [43, 59, 62, 67]], camelot: '9B', tonic: 'G', mode: 'major' },
  { name: 'F#-minor progression F#m-Bm-C#-F#m', chords: [[54, 61, 66, 69], [47, 62, 66, 71], [49, 61, 65, 68], [54, 61, 66, 69]], camelot: '11A', tonic: 'F#', mode: 'minor' },
  { name: 'Eb-major progression Eb-Ab-Bb-Eb', chords: [[51, 58, 63, 67], [56, 60, 63, 68], [58, 62, 65, 70], [51, 58, 63, 67]], camelot: '5B', tonic: 'D#', mode: 'major' },
];

for (const c of CASES) {
  test(`key: ${c.name} -> ${c.camelot}`, () => {
    const k = detectKey(progression(c.chords), SR);
    assert.equal(k.camelot, c.camelot);
    assert.equal(k.tonic, c.tonic);
    assert.equal(k.mode, c.mode);
    assert.ok(k.confidence > 0.3 && k.confidence <= 1, `confidence ${k.confidence}`);
  });
}

test('key survives a drum track on top (analyzeTrack, 8A and 8B)', () => {
  const am = analyzeTrack(progression(CASES[2].chords, { drums: true }), SR);
  assert.equal(am.key.camelot, '8A');
  assert.deepEqual(Object.keys(am.key).sort(), ['camelot', 'confidence', 'mode', 'tonic']);
  const c = analyzeTrack(progression(CASES[1].chords, { drums: true }), SR);
  assert.equal(c.key.camelot, '8B');
});

test('key of silence is a neutral default with zero confidence', () => {
  const k = detectKey(new Float32Array(SR * 3), SR);
  assert.equal(k.confidence, 0);
  assert.match(k.camelot, /^\d{1,2}[AB]$/);
});
