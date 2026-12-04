import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { scoreCandidate, pickNext, genreMatch, WEIGHTS } from '../src/engine/selector.js';

const fixed = () => 0.5; // no jitter
let n = 0;
const track = (o = {}) => ({
  id: `t${++n}`, title: `Song ${n}`, artist: `Artist ${n}`, genres: ['techno'], bpm: 128, key: '8A',
  energy: 0.6, danceability: 0.7, popularity: 0.3, ...o,
});
const target = (o = {}) => ({ energy: 0.6, bpm: [124, 132], genres: ['techno'], segmentIndex: 0, progress: 0.2, ...o });
const ctx = (o = {}) => ({ current: null, target: target(), history: [], playedIds: new Set(), capabilities: { tempo: true }, rng: fixed, ...o });

describe('scoreCandidate', () => {
  test('returns a 0..1 score, all parts and reasons', () => {
    const current = track();
    const r = scoreCandidate(track({ key: '9A', bpm: 127 }), ctx({ current, history: [current] }));
    assert.ok(r.score > 0 && r.score <= 1);
    assert.deepEqual(Object.keys(r.parts).sort(), Object.keys(WEIGHTS).sort());
    for (const v of Object.values(r.parts)) assert.ok(v >= 0 && v <= 1);
    assert.ok(r.reasons.length > 0);
    assert.ok(r.reasons.some((s) => /Tempo match/.test(s)));
    assert.ok(r.reasons.includes('Harmonic neighbour'));
    assert.ok(Math.abs(Object.values(WEIGHTS).reduce((a, b) => a + b, 0) - 1) < 1e-9);
  });

  test('energy fit: the track closest to the target energy wins', () => {
    const c = ctx({ target: target({ energy: 0.85 }) });
    const hi = scoreCandidate(track({ energy: 0.85 }), c);
    const lo = scoreCandidate(track({ energy: 0.4 }), c);
    assert.ok(hi.score > lo.score);
    assert.equal(hi.parts.energy, 1);
  });

  test('genre fit: exact > related > unrelated', () => {
    const c = ctx({ target: target({ genres: ['melodic techno'] }) });
    const exact = scoreCandidate(track({ genres: ['melodic techno'] }), c);
    const related = scoreCandidate(track({ genres: ['techno'] }), c);
    const unrelated = scoreCandidate(track({ genres: ['hip-hop'] }), c);
    assert.ok(exact.score > related.score && related.score > unrelated.score);
    assert.equal(genreMatch(['Deep-House'], ['deep house']), 1);
    assert.equal(genreMatch(['house'], ['tech house']), 0.7);
    assert.equal(genreMatch(['trap'], ['house']), 0.1);
    assert.equal(genreMatch([], ['house']), 0.4);
    assert.equal(genreMatch(['house'], []), 0.5);
  });

  test('tempo: half/double time counts as compatible, far tempos do not', () => {
    const current = track({ bpm: 128 });
    const c = ctx({ current });
    const half = scoreCandidate(track({ bpm: 64 }), c);
    const far = scoreCandidate(track({ bpm: 100 }), c);
    assert.ok(half.parts.tempo > 0.8);
    assert.ok(far.parts.tempo < 0.3);
    // Without tempo control the current-tempo match weighs less (crossfades), the target range more.
    const yt = scoreCandidate(track({ bpm: 100 }), ctx({ current, capabilities: { tempo: false } }));
    assert.ok(yt.parts.tempo < far.parts.tempo + 0.01);
    assert.equal(scoreCandidate(track({ bpm: undefined }), ctx()).parts.tempo, 0.5);
  });

  test('harmonic compatibility uses the Camelot score directly', () => {
    const current = track({ key: '8A' });
    assert.equal(scoreCandidate(track({ key: '8A' }), ctx({ current })).parts.harmonic, 1);
    assert.equal(scoreCandidate(track({ key: '8B' }), ctx({ current })).parts.harmonic, 0.85);
    assert.ok(scoreCandidate(track({ key: '2A' }), ctx({ current })).parts.harmonic < 0.1);
  });

  test('diversity: artist within the last 3 tracks is strongly penalised', () => {
    const h = [track({ artist: 'Same' }), track(), track()];
    const c = ctx({ history: h, current: h.at(-1) });
    const repeat = scoreCandidate(track({ artist: 'Same' }), c);
    const fresh = scoreCandidate(track(), c);
    assert.equal(repeat.parts.diversity, 0);
    assert.ok(repeat.score < fresh.score * 0.5);
    assert.ok(repeat.reasons.includes('Artist played recently'));
    // Further back: mild penalty only.
    const older = ctx({ history: [track({ artist: 'Same' }), track(), track(), track(), track()] });
    assert.equal(scoreCandidate(track({ artist: 'Same' }), older).parts.diversity, 0.6);
  });

  test('same title and artist twice is excluded (duplicates, edits)', () => {
    const played = track({ artist: 'Deadmau5', title: 'Strobe' });
    const dup = track({ artist: 'deadmau5', title: 'Strobe (Radio Edit)' });
    const r = scoreCandidate(dup, ctx({ history: [played] }));
    assert.equal(r.excluded, true);
    assert.equal(r.score, 0);
  });

  test('rng jitter is small (≤ 0.03)', () => {
    const t = track();
    const lo = scoreCandidate(t, ctx({ rng: () => 0 })).score;
    const hi = scoreCandidate(t, ctx({ rng: () => 0.999999 })).score;
    const mid = scoreCandidate(t, ctx()).score;
    assert.ok(Math.abs(mid - lo) <= 0.03 + 1e-9 && Math.abs(hi - mid) <= 0.03 + 1e-9);
    assert.ok(hi > lo);
  });

  test('familiarity: recognisable tracks are sprinkled in at the journey rate', () => {
    const popular = track({ popularity: 0.95 });
    const obscure = track({ popularity: 0.05 });
    const unknownHistory = [track({ popularity: 0.1 }), track({ popularity: 0.2 })];
    const want = ctx({ target: target({ familiarity: 0.5 }), history: unknownHistory });
    assert.ok(scoreCandidate(popular, want).parts.familiarity > scoreCandidate(obscure, want).parts.familiarity);
    const hitHistory = [track({ popularity: 0.9 }), track({ popularity: 0.95 })];
    const enough = ctx({ target: target({ familiarity: 0.5 }), history: hitHistory });
    assert.ok(scoreCandidate(obscure, enough).parts.familiarity > scoreCandidate(popular, enough).parts.familiarity);
  });

  test('flow: prefers a step toward the target over a jump', () => {
    const current = track({ energy: 0.5 });
    const c = ctx({ current, target: target({ energy: 0.9 }) });
    const step = scoreCandidate(track({ energy: 0.65 }), c);
    const jump = scoreCandidate(track({ energy: 0.95 }), c);
    assert.ok(step.parts.flow > jump.parts.flow);
  });
});

describe('pickNext', () => {
  test('exclusions: played ids, unplayable tracks, the current track and repeats', () => {
    const current = track();
    const played = track();
    const broken = track({ unplayable: true });
    const repeat = track({ artist: current.artist, title: current.title });
    const ok = track({ energy: 0.3, genres: ['hip-hop'] }); // worst on paper, but the only eligible one
    const r = pickNext([current, played, broken, repeat, ok], ctx({ current, history: [current], playedIds: new Set([played.id]) }));
    assert.equal(r.track.id, ok.id);
    assert.equal(pickNext([played, broken], ctx({ playedIds: new Set([played.id]) })), null);
    assert.equal(pickNext([], ctx()), null);
  });

  test('picks the best fit and returns score, reasons and a plan', () => {
    const good = track();
    const bad = track({ energy: 0.2, genres: ['jazz'], bpm: 90 });
    const r = pickNext([bad, good], ctx());
    assert.equal(r.track.id, good.id);
    assert.ok(r.score > 0);
    assert.ok(Array.isArray(r.reasons));
    assert.equal(r.plan[0].id, good.id);
    assert.equal(r.plan.length, 2, 'first pick plus follow-up');
  });

  test('artist diversity across a sequence', () => {
    const pool = [];
    for (let i = 0; i < 4; i++) pool.push(track({ artist: 'Prolific' }));
    for (let i = 0; i < 4; i++) pool.push(track({ energy: 0.58 }));
    let c = ctx();
    const artists = [];
    for (let i = 0; i < 4; i++) {
      const r = pickNext(pool, c);
      artists.push(r.track.artist);
      c = { ...c, current: r.track, history: [...c.history, r.track], playedIds: new Set([...c.playedIds, r.track.id]) };
    }
    assert.ok(artists.filter((a) => a === 'Prolific').length <= 2, artists.join(', '));
    for (let i = 1; i < artists.length; i++) assert.notEqual(artists[i], artists[i - 1], 'never the same artist back to back');
  });

  test('look-ahead beats greedy when the greedy pick leaves no good follow-up', () => {
    // Now: techno at 0.6. Next slot moves to house at 0.8.
    const current = track({ artist: 'Opener', key: '8A' });
    const x = track({ id: 'X', artist: 'P', key: '8A' });           // best right now…
    const y = track({ id: 'Y', artist: 'Q', key: '9A' });           // …slightly worse right now
    const f1 = track({ id: 'F1', artist: 'P', key: '9A', energy: 0.78, genres: ['house'], bpm: 126 }); // perfect follow-ups,
    const f2 = track({ id: 'F2', artist: 'P', key: '10A', energy: 0.8, genres: ['house'], bpm: 126 }); // but by X's artist
    const c = ctx({
      current, history: [current],
      target: target({ energy: 0.6, genres: ['techno'] }),
      nextTarget: target({ energy: 0.8, genres: ['house'], bpm: [122, 128] }),
    });
    const pool = [x, y, f1, f2];
    const greedy = pickNext(pool, c, { lookahead: 1 });
    const smart = pickNext(pool, c, { lookahead: 2 });
    assert.equal(greedy.track.id, 'X');
    assert.equal(smart.track.id, 'Y');
    assert.ok(smart.plan[1].id.startsWith('F'), 'plans the house follow-up');
    assert.ok(scoreCandidate(x, c).score > scoreCandidate(y, c).score);
  });

  test('deeper look-ahead and beam width work', () => {
    const pool = Array.from({ length: 8 }, (_, i) => track({ energy: 0.5 + i * 0.03 }));
    const r = pickNext(pool, ctx(), { lookahead: 3, beam: 3 });
    assert.equal(r.plan.length, 3);
    assert.equal(new Set(r.plan.map((t) => t.id)).size, 3, 'no track twice in a plan');
  });
});
