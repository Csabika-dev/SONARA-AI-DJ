import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toTrack, fitScore, rankPool, sourceKey } from '../extension-ytm/src/catalog/pool.js';
import { emptyTaste, applyFeedback, learnGenres } from '../extension-ytm/src/taste/taste.js';
import { estimateFromGenres } from '../src/engine/moods.js';

const NOW = 1_700_000_000_000;
const item = (videoId, { artists = ['Artist'], title = `Song ${videoId}`, duration = 200, album = null } = {}) => ({
  videoId,
  title,
  artists: artists.map((name) => ({ name, id: null })),
  album,
  duration,
  thumbnail: 'https://i.ytimg.com/x.jpg',
  videoType: 'ATV',
});
const analysis = { duration: 245.5, bpm: 124.02, bpmConfidence: 0.9, beatOffset: 0.31, key: { camelot: '8A' }, energy: 0.8, danceability: 0.7, loudness: { lufs: -9 }, structure: { introEnd: 15, outroStart: 220, drops: [64], breakdowns: [], phraseBeats: 32 }, waveform: [0.1, 0.5] };

test('toTrack: estimates from query genres, title genres and learned artist genres', () => {
  let taste = emptyTaste();
  taste = learnGenres(taste, item('a', { artists: ['Deep Guy'] }), ['deep house']);
  const t = toTrack(item('aaaaaaaaaaa', { artists: ['Deep Guy', 'Other'], title: 'Night Drive (Techno Edit)' }), { taste, queryGenres: ['house'] });
  assert.equal(t.id, 'aaaaaaaaaaa');
  assert.equal(t.videoId, 'aaaaaaaaaaa');
  assert.equal(t.provider, 'youtube');
  assert.equal(t.artist, 'Deep Guy, Other');
  assert.deepEqual(t.artists, ['Deep Guy', 'Other']);
  assert.deepEqual(t.genres, ['house', 'deep house', 'techno']);
  const est = estimateFromGenres(t.genres);
  assert.equal(t.bpm, est.bpm);
  assert.equal(t.energy, est.energy);
  assert.equal(t.estimated, true);
  assert.equal(t.structure, null);
  assert.equal(t.key, null);
  assert.equal(t.popularity, 0.5);
  assert.equal(t.artwork, 'https://i.ytimg.com/x.jpg');
  assert.equal(t.origin, 'source');
  assert.equal(t.taste, 0);
});

test('toTrack: a cached analysis makes the track measured', () => {
  const t = toTrack(item('bbbbbbbbbbb', { duration: 240 }), { cachedAnalysis: analysis, origin: 'radio' });
  assert.equal(t.estimated, false);
  assert.equal(t.bpm, 124.02);
  assert.equal(t.key, '8A');
  assert.equal(t.duration, 245.5);
  assert.equal(t.structure.outroStart, 220);
  assert.equal(t.structure.beatOffset, 0.31);
  assert.equal(t.origin, 'radio');
  const partial = toTrack(item('ccccccccccc'), { cachedAnalysis: { ...analysis, structure: { ...analysis.structure, partial: true } } });
  assert.equal(partial.analysisPartial, true);
  const junk = toTrack(item('ddddddddddd'), { cachedAnalysis: { bpm: 0 } });
  assert.equal(junk.estimated, true);
});

test('fitScore rewards tempo in range (folded), energy and genre match', () => {
  const target = { bpm: [120, 128], energy: 0.7, genres: ['house'] };
  const good = { bpm: 124, energy: 0.7, genres: ['house'], estimated: false };
  const half = { ...good, bpm: 62 };
  const off = { bpm: 150, energy: 0.1, genres: ['ambient'], estimated: false };
  assert.ok(fitScore(good, target) > 0.95);
  assert.ok(Math.abs(fitScore(half, target) - fitScore(good, target)) < 1e-9);
  assert.ok(fitScore(off, target) < 0.25);
  assert.ok(fitScore({ ...good, genres: ['deep house'] }, target) < fitScore(good, target));
  assert.ok(fitScore({ ...good, genres: ['deep house'] }, target) > fitScore({ ...good, genres: ['ambient'] }, target));
  // Number bpm targets and unknowns.
  assert.ok(fitScore(good, { bpm: 124 }) > 0.5);
  const unknown = fitScore({}, {});
  assert.ok(unknown > 0.3 && unknown < 0.7);
  for (const t of [good, off, half, {}]) {
    const s = fitScore(t, target);
    assert.ok(s >= 0 && s <= 1);
  }
});

const tracksOf = (n, origin, prefix) =>
  [...Array(n)].map((_, i) => ({ id: `${prefix}${i}`, videoId: `${prefix}${i}`, artists: [`A${prefix}${i}`], bpm: 124, energy: 0.6, genres: [], estimated: true, origin }));

test('rankPool drops excluded, disliked, unplayable and duplicate tracks', () => {
  let taste = emptyTaste();
  const list = tracksOf(6, 'source', 's');
  taste = applyFeedback(taste, { type: 'dislike', track: list[1] }, NOW);
  list.push({ ...list[0] }); // duplicate
  list[2] = { ...list[2], unplayable: true };
  const out = rankPool(list, {}, { taste, exclude: new Set(['s3']), rng: () => 0, now: NOW });
  assert.deepEqual(out.map((t) => t.id).sort(), ['s0', 's4', 's5']);
});

test('rankPool orders by taste, fit and novelty', () => {
  let taste = emptyTaste();
  const list = tracksOf(4, 'source', 's');
  taste = applyFeedback(taste, { type: 'like', track: list[3] }, NOW - 30 * 24 * 3600 * 1000); // liked long ago
  taste = applyFeedback(taste, { type: 'play', track: list[0] }, NOW - 3600 * 1000); // played an hour ago
  list[2] = { ...list[2], bpm: 90 }; // poor tempo fit
  const out = rankPool(list, { bpm: [120, 128], energy: 0.6 }, { taste, rng: () => 0, now: NOW });
  assert.equal(out[0].id, 's3');
  assert.equal(out[out.length - 1].id, 's0');
  assert.ok(out.findIndex((t) => t.id === 's1') < out.findIndex((t) => t.id === 's2'));
});

test("rankPool 'stick' keeps only source tracks; 'similar' caps radio at 40 %", () => {
  const list = [...tracksOf(30, 'source', 's'), ...tracksOf(30, 'radio', 'r')];
  // Make radio tracks score higher so the cap is what limits them.
  for (const t of list) if (t.origin === 'radio') t.genres = ['house'];
  const target = { genres: ['house'] };
  const stick = rankPool(list, target, { mode: 'stick', limit: 40, rng: () => 0 });
  assert.equal(stick.length, 30);
  assert.ok(stick.every((t) => t.origin === 'source'));
  const similar = rankPool(list, target, { mode: 'similar', limit: 40, rng: () => 0 });
  assert.equal(similar.length, 40);
  assert.equal(similar.filter((t) => t.origin === 'radio').length, 16);
  // Few source tracks left: radio stays at most 40 % of the result.
  const few = rankPool([...tracksOf(3, 'source', 's'), ...tracksOf(30, 'radio', 'r')], target, { mode: 'similar', limit: 40, rng: () => 0 });
  assert.equal(few.filter((t) => t.origin === 'source').length, 3);
  assert.equal(few.filter((t) => t.origin === 'radio').length, 2);
  assert.equal(rankPool([], target, { mode: 'similar' }).length, 0);
});

test('rankPool respects limit and accepts arrays as exclude', () => {
  const out = rankPool(tracksOf(50, 'source', 's'), {}, { limit: 10, exclude: ['s0'], rng: () => 0 });
  assert.equal(out.length, 10);
  assert.ok(!out.some((t) => t.id === 's0'));
});

test('sourceKey is stable and mode-aware', () => {
  assert.equal(sourceKey({ kind: 'mood', mode: 'similar' }), 'mood');
  assert.equal(sourceKey(null), 'mood');
  assert.equal(sourceKey({ kind: 'playlist', playlistId: 'PL1', mode: 'similar' }), 'playlist:PL1:similar');
  assert.equal(sourceKey({ kind: 'playlist', playlistId: 'PL1' }), 'playlist:PL1:stick');
  assert.equal(sourceKey({ kind: 'liked', mode: 'stick' }), 'liked:stick');
  assert.equal(sourceKey({ kind: 'link', link: ' https://x ', mode: 'stick' }), 'link:https://x:stick');
  assert.equal(sourceKey({ kind: 'artists', artists: ['B', 'a '], mode: 'stick' }), sourceKey({ kind: 'artists', artists: ['A', 'b'], mode: 'stick' }));
});
