// The playing track's own analysis (first track of a mix starts on estimates): 'tail' pre-listen mode.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrelistener, tailOnlyAnalysis, TAIL_NEEDS_SEC, TAIL_SEC } from '../extension-ytm/src/performer/prelisten.js';

test('tailOnlyAnalysis folds the beat grid back to the start of the track by whole BARS (downbeat kept)', () => {
  const bpm = 127;
  const beat = 60 / bpm;
  const tailStart = 125.5312;
  // Analysis of the tail segment, already shifted onto the track axis (first downbeat 1.1411 s into the segment).
  const a = { bpm, beatOffset: tailStart + 1.1411, duration: 200.3, structure: { introEnd: tailStart + 3, outroStart: 196 } };
  const t = tailOnlyAnalysis(a, tailStart);
  assert.ok(t.beatOffset >= 0 && t.beatOffset < 4 * beat);
  const k = (a.beatOffset - t.beatOffset) / (4 * beat);
  assert.ok(Math.abs(k - Math.round(k)) < 2e-3, 'same grid, shifted by whole bars: still a downbeat');
  assert.equal(t.structure.partial, true);
  assert.equal(t.structure.introEnd, 0);
  assert.equal(t.structure.outroStart, 196);
  assert.equal(t.partial, true);
});

function fakeDecks(calls) {
  return {
    async send(deck, type, payload) {
      calls.push({ deck, type, payload });
      return { segments: [{ start: 120, samples: new Float32Array(1000), sampleRate: 24000 }], duration: 200 };
    },
  };
}

test("prelistener 'tail' mode records only the outro and runs only when the next pre-listen still fits", async () => {
  const calls = [];
  let left = TAIL_NEEDS_SEC + 5;
  const analyzer = { analyze: async () => ({ bpm: 128, beatOffset: 0.2, duration: 75, structure: { outroStart: 60 } }) };
  const p = createPrelistener({ decks: fakeDecks(calls), analyzer, getIdleDeck: () => 'B', getLiveTimeLeft: () => left });
  const a = await p.analyze({ id: 'v1', videoId: 'v1', title: 'Now', duration: 200 }, { mode: 'tail' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.mode, 'tail');
  assert.equal(calls[0].payload.tail, TAIL_SEC);
  assert.equal(a.duration, 200);
  assert.equal(a.structure.partial, true);
  assert.equal(a.structure.outroStart, 180, 'outro moved onto the track axis');
  assert.ok(a.beatOffset < 4 * 60 / 128);
  const k = (120.2 - a.beatOffset) / (4 * 60 / 128);
  assert.ok(Math.abs(k - Math.round(k)) < 2e-3, 'downbeat of the tail kept');

  left = TAIL_NEEDS_SEC - 1;
  assert.equal(await p.analyze({ id: 'v1', videoId: 'v1', duration: 200 }, { mode: 'tail' }), null);
  assert.equal(calls.length, 1, 'no pre-listen when the next track would not fit');
});
