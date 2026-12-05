// Mashup scorer behind GET /api/remix/mashup/candidates and /score (server/remix/index.js createMashupScorer), on a
// fake library: provisional vocal coverage (never-separated vocal tracks are not refused), the tempo/key pre-filter
// and even sampling of a large library (the best pairs are not taken only from its first entries).

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { MAX_PAIRS, candidatePairs, createMashupScorer, provisionalVocal } from '../server/remix/index.js';
import { POP_SONG, vocalAnalysis } from './remix-fakes.js';

const hex = (n) => n.toString(16).padStart(16, '0');

/** A library of `n` analysed tracks; analyses without vocalRegions (never separated), like a real fresh library. */
function fakeLibrary(n, analysisFor) {
  const tracks = Array.from({ length: n }, (_, i) => ({ id: hex(i + 1), title: `T${i}`, artist: `A${i}`, genres: ['pop'] }));
  const analyses = new Map(tracks.map((t, i) => {
    const { vocalRegions: _v, ...rest } = analysisFor(i);
    return [t.id, rest];
  }));
  return {
    tracks: () => tracks,
    isScanned: (id) => analyses.has(id),
    getTrack: (id) => tracks.find((t) => t.id === id) || null,
    analysis: { get: (id) => analyses.get(id) ?? null },
  };
}

const base = (o = {}) => vocalAnalysis({ bpm: 124, meterConfidence: 0.6, ...POP_SONG, ...o });

describe('mashup scorer', () => {
  test('score: a never-separated vocal track is scored provisionally, not refused as vocals-unknown', () => {
    const lib = fakeLibrary(2, (i) => base({ bpm: i ? 126 : 124 }));
    const r = createMashupScorer(lib).score(hex(1), hex(2));
    assert.equal(r.ok, true);
    assert.equal(r.result.ok, true, JSON.stringify(r.result));
    assert.equal(r.result.refuse, undefined);
    assert.equal(r.result.provisional, true);
  });

  test('candidates: never-separated vocal tracks take part', () => {
    const lib = fakeLibrary(3, (i) => base({ bpm: 124 + i }));
    const s = createMashupScorer(lib);
    assert.ok(s.candidates({ vocal: hex(1) }).candidates.length >= 1);
    assert.ok(s.candidates({ inst: hex(2) }).candidates.length >= 1);
    assert.ok(s.candidates({}).candidates.length >= 1);
  });

  test('provisionalVocal keeps measured regions', () => {
    const t = { duration: 100, vocalRegions: [{ start: 1, end: 2 }] };
    assert.equal(provisionalVocal(t), t);
    assert.deepEqual(provisionalVocal({ duration: 100 }).vocalRegions, [{ start: 0, end: 100 }]);
  });

  test('candidatePairs drops tempo/key misfits and samples evenly over a large library', () => {
    const keys = ['8A', '9A', '3B'];
    const pool = Array.from({ length: 400 }, (_, i) => ({ id: String(i), bpm: 90 + (i % 60), key: keys[i % 3] }));
    const groups = candidatePairs(pool, pool, 2000);
    const pairs = groups.reduce((n, [, l]) => n + l.length, 0);
    assert.ok(pairs <= 2000 + 1, `${pairs}`);
    const vocalIds = groups.map(([v]) => Number(v.id));
    assert.ok(Math.max(...vocalIds) > 350, 'vocals from the end of the library take part too');
    for (const [v, list] of groups) for (const x of list) {
      assert.notEqual(v, x);
      const r = x.bpm / v.bpm;
      assert.ok([0.5, 1, 2].some((f) => Math.abs(r / f - 1) <= 0.13), `${v.bpm} ${x.bpm}`);
    }
    assert.ok(MAX_PAIRS > 0);
  });

  test('an open search over 2000 tracks stays fast (event loop)', () => {
    const lib = fakeLibrary(2000, (i) => base({ bpm: 90 + (i % 70), bars: 96 }));
    const s = createMashupScorer(lib);
    s.candidates({}); // builds the cached pool
    const t0 = performance.now();
    const r = s.candidates({ limit: 10 });
    const ms = performance.now() - t0;
    assert.ok(r.candidates.length > 0);
    assert.ok(ms < 1500, `${ms} ms`);
  });
});
