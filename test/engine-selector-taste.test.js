// Selector taste term (ctx.taste): bounded, never beats mix safety, keeps the variety rules.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { scoreCandidate, pickNext, TASTE_WEIGHT } from '../src/engine/selector.js';
import { createTasteModel } from '../src/engine/taste.js';

const fixed = () => 0.5;
let n = 0;
const track = (o = {}) => ({
  id: `t${++n}`, title: `Song ${n}`, artist: `Artist ${n}`, genres: ['techno'], bpm: 128, key: '8A',
  energy: 0.6, danceability: 0.7, popularity: 0.3, ...o,
});
const target = (o = {}) => ({ energy: 0.6, bpm: [124, 132], genres: ['techno'], segmentIndex: 0, progress: 0.2, ...o });
const ctx = (o = {}) => ({ current: null, target: target(), history: [], playedIds: new Set(), capabilities: { tempo: true }, rng: fixed, ...o });
const tasteOf = (map) => (t) => map[t.id] ?? 0;

describe('selector: taste term', () => {
  test('adds at most ±TASTE_WEIGHT and reports it', () => {
    const a = track();
    const base = scoreCandidate(a, ctx());
    const up = scoreCandidate(a, ctx({ taste: tasteOf({ [a.id]: 1 }) }));
    const down = scoreCandidate(a, ctx({ taste: tasteOf({ [a.id]: -1 }) }));
    const huge = scoreCandidate(a, ctx({ taste: tasteOf({ [a.id]: 50 }) }));
    assert.equal(base.taste, 0);
    assert.ok(Math.abs(up.score - base.score - TASTE_WEIGHT * Math.min(up.parts.tempo, up.parts.harmonic)) < 1e-9);
    assert.ok(Math.abs(base.score - down.score - TASTE_WEIGHT) < 1e-9);
    assert.equal(huge.score, up.score, 'clamped to 1');
    assert.ok(TASTE_WEIGHT <= 0.1);
    assert.ok(up.reasons.includes('You liked this kind of track'));
  });

  test('a broken or missing taste function is ignored', () => {
    const a = track();
    const base = scoreCandidate(a, ctx()).score;
    assert.equal(scoreCandidate(a, ctx({ taste: () => { throw new Error('x'); } })).score, base);
    assert.equal(scoreCandidate(a, ctx({ taste: () => NaN })).score, base);
    assert.equal(scoreCandidate(a, ctx({ taste: { score: () => 0 } })).score, base);
  });

  test('a liked track with a clashing key/tempo gets no boost and loses to a safe mix', () => {
    const current = track({ bpm: 128, key: '8A' });
    const safe = track({ bpm: 128, key: '8A' });
    const clash = track({ bpm: 128, key: '3B' });
    const c = ctx({ current, history: [current], taste: tasteOf({ [clash.id]: 1 }) });
    const r = scoreCandidate(clash, c);
    assert.ok(r.parts.harmonic < 0.5);
    assert.ok(r.taste <= TASTE_WEIGHT * r.parts.harmonic + 1e-9);
    assert.equal(pickNext([clash, safe], c, { lookahead: 1 }).track.id, safe.id);
  });

  test('between otherwise equal tracks, the liked one wins and the disliked one loses', () => {
    const [a, b, c] = [track(), track(), track()];
    const taste = tasteOf({ [a.id]: -0.8, [b.id]: 0.8 });
    assert.equal(pickNext([a, b, c], ctx({ taste }), { lookahead: 1 }).track.id, b.id);
    assert.notEqual(pickNext([a, c], ctx({ taste }), { lookahead: 1 }).track.id, a.id);
  });

  test('variety stays: a liked artist heard just now is still penalised, a liked repeat still excluded', () => {
    const current = track({ artist: 'Bicep' });
    const sameArtist = track({ artist: 'Bicep' });
    const fresh = track();
    const c = ctx({ current, history: [current], taste: tasteOf({ [sameArtist.id]: 1 }) });
    assert.equal(pickNext([sameArtist, fresh], c, { lookahead: 1 }).track.id, fresh.id);
    const repeat = { ...current, id: 'dup' };
    assert.equal(scoreCandidate(repeat, ctx({ current, history: [current], taste: tasteOf({ dup: 1 }) })).score, 0);
  });

  test('works with a real taste model (model.score)', () => {
    const model = createTasteModel();
    const [a, b] = [track(), track()];
    model.like(b);
    assert.equal(pickNext([a, b], ctx({ taste: model }), { lookahead: 1 }).track.id, b.id);
  });
});
