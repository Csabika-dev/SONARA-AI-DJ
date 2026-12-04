import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TASTE_KEY,
  emptyTaste,
  artistKey,
  artistNames,
  applyFeedback,
  decay,
  learnGenres,
  genresFor,
  trackWeight,
  isExcluded,
  importLiked,
  normalizeTaste,
  createTasteStore,
} from '../extension-ytm/src/taste/taste.js';

const T = (id, ...artists) => ({ videoId: id, title: id, artists: artists.map((name) => ({ name, id: null })) });
const NOW = 1_700_000_000_000;

test('artistKey normalises case, accents and spaces', () => {
  assert.equal(artistKey('  Ángela   Aguilar '), 'angela aguilar');
  assert.equal(artistKey('BEYONCÉ'), 'beyonce');
  assert.equal(artistKey(null), '');
});

test('artistNames reads artists arrays, plain strings and joined artist strings', () => {
  assert.deepEqual(artistNames(T('a', 'X', 'Y')), ['X', 'Y']);
  assert.deepEqual(artistNames({ artists: ['A', 'B'] }), ['A', 'B']);
  assert.deepEqual(artistNames({ artist: 'A, B & C feat. D' }), ['A', 'B', 'C', 'D']);
  assert.deepEqual(artistNames({}), []);
});

test('feedback weights follow the spec and are pure', () => {
  const t0 = emptyTaste();
  const short = applyFeedback(t0, { type: 'skip', track: T('aaaaaaaaaaa', 'Art'), playedSec: 10 }, NOW);
  assert.notEqual(short, t0);
  assert.deepEqual(t0.tracks, {});
  assert.equal(short.tracks.aaaaaaaaaaa.w, -1);
  assert.equal(short.tracks.aaaaaaaaaaa.skips, 1);
  assert.equal(short.artists.art.w, -0.3);
  assert.equal(short.updatedAt, NOW);

  const long = applyFeedback(t0, { type: 'skip', track: T('b', 'Art'), playedSec: 45 }, NOW);
  assert.equal(long.tracks.b.w, -0.3);
  assert.equal(long.artists.art, undefined);

  const liked = applyFeedback(t0, { type: 'like', track: T('c', 'Art', 'Two') }, NOW);
  assert.equal(liked.tracks.c.w, 1);
  assert.equal(liked.tracks.c.likes, 1);
  assert.equal(liked.artists.art.w, 0.5);
  assert.equal(liked.artists.two.w, 0.5);

  const done = applyFeedback(t0, { type: 'complete', track: T('d', 'Art') }, NOW);
  assert.equal(done.tracks.d.w, 0.2);
  assert.equal(done.tracks.d.plays, 1);
  assert.equal(done.artists.art.w, 0.1);

  const played = applyFeedback(t0, { type: 'play', track: T('e', 'Art') }, NOW);
  assert.equal(played.tracks.e.plays, 1);
  assert.equal(played.tracks.e.w, 0);
  assert.equal(played.tracks.e.last, NOW);

  assert.equal(applyFeedback(t0, { type: 'nope', track: T('f') }, NOW), t0);
  assert.equal(applyFeedback(t0, { type: 'like', track: {} }, NOW), t0);
});

test('dislike always excludes the track, even after likes; artist −0.6', () => {
  let t = emptyTaste();
  t = applyFeedback(t, { type: 'like', track: T('x', 'Band') }, NOW);
  t = applyFeedback(t, { type: 'like', track: T('x', 'Band') }, NOW);
  t = applyFeedback(t, { type: 'dislike', track: T('x', 'Band') }, NOW);
  assert.equal(t.tracks.x.w, -2);
  assert.ok(isExcluded(t, T('x', 'Band')));
  assert.equal(t.artists.band.w, 0.4);
  assert.ok(!isExcluded(t, T('y', 'Band')));
});

test('weights are clamped to ±3 and artists ≤ −1.5 exclude their tracks', () => {
  let t = emptyTaste();
  for (let i = 0; i < 10; i++) t = applyFeedback(t, { type: 'like', track: T('z', 'Star') }, NOW);
  assert.equal(t.tracks.z.w, 3);
  assert.equal(t.artists.star.w, 3);
  for (let i = 0; i < 3; i++) t = applyFeedback(t, { type: 'dislike', track: T(`n${i}`, 'Meh') }, NOW);
  assert.ok(t.artists.meh.w <= -1.5);
  assert.ok(isExcluded(t, T('fresh', 'Meh', 'Other')));
});

test('trackWeight = track w + mean artist w, clamped', () => {
  let t = emptyTaste();
  t = applyFeedback(t, { type: 'like', track: T('a', 'One') }, NOW); // track +1, One +0.5
  assert.equal(trackWeight(t, T('a', 'One')), 1.5);
  assert.equal(trackWeight(t, T('b', 'One', 'Two')), 0.25);
  assert.equal(trackWeight(t, T('c')), 0);
  for (let i = 0; i < 6; i++) t = applyFeedback(t, { type: 'like', track: T('a', 'One') }, NOW);
  assert.equal(trackWeight(t, T('a', 'One')), 3);
});

test('decay shrinks learned weights, drops empty entries, keeps the Liked boost', () => {
  let t = emptyTaste();
  t = applyFeedback(t, { type: 'like', track: T('a', 'One') }, NOW);
  t = importLiked(t, [T('q', 'Fav'), T('r', 'Fav')], NOW);
  t.artists.ghost = { name: 'Ghost', w: 0.005 };
  const d = decay(t, 0.5);
  assert.equal(d.tracks.a.w, 0.5);
  assert.equal(d.artists.one.w, 0.25);
  assert.equal(d.artists.fav.w, 0.6); // liked boost (0.6) is not decayed
  assert.equal(d.artists.ghost, undefined);
  assert.equal(t.tracks.a.w, 1); // pure
});

test('learnGenres / genresFor: counts per artist, top genres only', () => {
  let t = emptyTaste();
  for (let i = 0; i < 4; i++) t = learnGenres(t, T(`h${i}`, 'DJ A'), ['house']);
  t = learnGenres(t, T('t1', 'DJ A'), ['techno']);
  t = learnGenres(t, T('d1', 'DJ A', 'MC B'), ['Deep House']);
  assert.equal(t.artistGenres['dj a'].house, 4);
  assert.equal(t.artistGenres['mc b']['deep house'], 1);
  assert.deepEqual(genresFor(t, ['DJ A']), ['house']);
  assert.deepEqual(genresFor(t, [{ name: 'MC B' }]), ['deep house']);
  assert.deepEqual(genresFor(t, ['Nobody']), []);
  assert.equal(learnGenres(t, T('x'), ['pop']), t);
});

test('importLiked: +0.3 per liked track, capped at 1.5, idempotent and daily', () => {
  let t = emptyTaste();
  const items = [...Array(7)].map((_, i) => T(`l${i}`, 'Big'));
  items.push(T('s1', 'Small'));
  t = importLiked(t, items, NOW);
  assert.equal(t.artists.big.w, 1.5);
  assert.equal(t.artists.small.w, 0.3);
  assert.equal(t.likedImportedAt, NOW);
  const again = importLiked(t, items, NOW + 1000);
  assert.equal(again, t); // same day: no-op
  const nextDay = importLiked(t, items.slice(0, 2), NOW + 25 * 3600 * 1000);
  assert.equal(nextDay.artists.big.w, 0.6); // replaced, not added
  assert.equal(nextDay.artists.small.w, 0);
});

test('normalizeTaste repairs foreign or damaged data', () => {
  assert.deepEqual(normalizeTaste(null), emptyTaste());
  assert.deepEqual(normalizeTaste({ v: 2 }), emptyTaste());
  const fixed = normalizeTaste({ v: 1, tracks: { a: { w: 99, plays: 'x' }, b: null }, artists: { c: { w: -9 } }, seeds: { artists: ['A', 3] } });
  assert.equal(fixed.tracks.a.w, 3);
  assert.equal(fixed.tracks.a.plays, 0);
  assert.equal(fixed.tracks.b, undefined);
  assert.equal(fixed.artists.c.w, -3);
  assert.deepEqual(fixed.seeds.artists, ['A']);
});

function fakeStorage(initial = {}) {
  const data = { ...initial };
  const writes = [];
  return {
    data,
    writes,
    get: (k) => (k in data ? data[k] : null),
    set: (k, v) => {
      data[k] = v;
      writes.push(k);
    },
  };
}

function manualTimers() {
  const queue = [];
  return {
    queue,
    setTimeout: (fn, ms) => (queue.push({ fn, ms }), queue.length),
    clearTimeout: (id) => {
      if (queue[id - 1]) queue[id - 1].fn = null;
    },
    run() {
      for (const q of queue.splice(0)) q.fn?.();
    },
  };
}

test('createTasteStore loads, debounces writes, flushes and resets', async () => {
  const saved = applyFeedback(emptyTaste(), { type: 'like', track: T('a', 'One') }, NOW);
  const storage = fakeStorage({ [TASTE_KEY]: JSON.stringify(saved) });
  const timers = manualTimers();
  const store = createTasteStore({ storage, now: () => NOW, timers });
  assert.equal(store.get().tracks.a.w, 1);
  store.feedback({ type: 'skip', track: T('b', 'Two'), playedSec: 3 });
  store.learnGenres(T('b', 'Two'), ['house']);
  store.setSeeds({ artists: ['Two', 'Two', ' '], playlists: ['PL1'] });
  assert.equal(storage.writes.length, 0);
  assert.equal(timers.queue.length, 1);
  assert.equal(timers.queue[0].ms, 2000);
  timers.run();
  assert.equal(storage.writes.length, 1);
  const stored = JSON.parse(storage.data[TASTE_KEY]);
  assert.equal(stored.tracks.b.w, -1);
  assert.deepEqual(stored.seeds, { artists: ['Two'], playlists: ['PL1'] });
  assert.deepEqual(stored.artistGenres.two, { house: 1 });

  store.decay();
  await store.flush();
  assert.equal(storage.writes.length, 2);
  assert.equal(JSON.parse(storage.data[TASTE_KEY]).tracks.a.w, 0.98);

  store.reset();
  await store.flush();
  assert.deepEqual(JSON.parse(storage.data[TASTE_KEY]).tracks, {});
  await store.flush(); // nothing dirty: no extra write
  assert.equal(storage.writes.length, 3);
});

test('createTasteStore survives unreadable storage and uses setAsync when available', async () => {
  const logs = [];
  const storage = fakeStorage({ [TASTE_KEY]: '{not json' });
  let asyncWrites = 0;
  storage.setAsync = async (k, v) => {
    asyncWrites++;
    storage.data[k] = v;
  };
  const store = createTasteStore({ storage, now: () => NOW, timers: manualTimers(), log: (l, m) => logs.push(m) });
  assert.deepEqual(store.get().tracks, {});
  assert.equal(logs.length, 1);
  store.importLiked([T('a', 'Fav')]);
  await store.flush();
  assert.equal(asyncWrites, 1);
  assert.equal(JSON.parse(storage.data[TASTE_KEY]).artists.fav.w, 0.3);
});
