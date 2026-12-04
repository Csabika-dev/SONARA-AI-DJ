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
  opinionOf,
  bannedList,
  tasteCounts,
  isExplicitFeedback,
  IMPLICIT_TRACK_LIMIT,
  IMPLICIT_ARTIST_LIMIT,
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
  assert.equal(short.tracks.aaaaaaaaaaa.w, -0.5);
  assert.equal(short.tracks.aaaaaaaaaaa.skips, 1);
  assert.equal(short.artists.art.w, -0.15);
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
  assert.equal(stored.tracks.b.w, -0.5);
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

// ---------------------------------------------------------------------------------------------------------
// Never play, sticky dislikes, bounded implicit signals

test('implicit signals are mild and bounded: skips alone never exclude a track or an artist', () => {
  let t = emptyTaste();
  for (let i = 0; i < 20; i++) t = applyFeedback(t, { type: 'skip', track: T('s', 'Skippy'), playedSec: 5 }, NOW);
  assert.equal(t.tracks.s.w, -IMPLICIT_TRACK_LIMIT);
  assert.equal(t.tracks.s.skips, 20);
  assert.equal(t.artists.skippy.w, -IMPLICIT_ARTIST_LIMIT);
  assert.ok(!isExcluded(t, T('s', 'Skippy')), 'skipped a lot, still allowed');
  assert.ok(!isExcluded(t, T('other', 'Skippy')));
  for (let i = 0; i < 30; i++) t = applyFeedback(t, { type: 'complete', track: T('c', 'Fan') }, NOW);
  assert.equal(t.tracks.c.w, IMPLICIT_TRACK_LIMIT);
  assert.equal(t.artists.fan.w, IMPLICIT_ARTIST_LIMIT);
  // Explicit weight beyond the bound is kept: a full play does not pull a 3x-liked track down, a skip after likes does.
  for (let i = 0; i < 3; i++) t = applyFeedback(t, { type: 'like', track: T('c', 'Fan') }, NOW);
  assert.equal(t.tracks.c.w, 3);
  t = applyFeedback(t, { type: 'complete', track: T('c', 'Fan') }, NOW);
  assert.equal(t.tracks.c.w, 3);
  t = applyFeedback(t, { type: 'skip', track: T('c', 'Fan'), playedSec: 3 }, NOW);
  assert.equal(t.tracks.c.w, 2.5);
});

test('dislike is sticky: survives decay and only a Like brings the track back', () => {
  let t = applyFeedback(emptyTaste(), { type: 'dislike', track: T('x', 'Band') }, NOW);
  assert.equal(t.tracks.x.disliked, true);
  assert.equal(t.tracks.x.title, 'x');
  assert.equal(opinionOf(t, 'x'), 'disliked');
  for (let i = 0; i < 30; i++) t = decay(t);
  assert.ok(t.tracks.x.w > -2, 'the weight faded');
  assert.ok(isExcluded(t, T('x', 'Band')), 'but the track stays excluded');
  t = applyFeedback(t, { type: 'like', track: T('x', 'Band') }, NOW);
  assert.equal(t.tracks.x.disliked, undefined);
  assert.equal(t.tracks.x.w, 1);
  assert.ok(!isExcluded(t, T('x', 'Band')));
  assert.equal(opinionOf(t, T('x')), 'liked');
});

test('Never play bans the track (not the artist), never fades, and unban lifts it', () => {
  const tr = { videoId: 'bbbbbbbbbbb', title: 'Annoying', artists: [{ name: 'Good Artist' }] };
  let t = applyFeedback(emptyTaste(), { type: 'ban', track: tr }, NOW);
  assert.equal(t.tracks.bbbbbbbbbbb.banned, true);
  assert.equal(t.tracks.bbbbbbbbbbb.w, -3);
  assert.equal(t.artists['good artist'].w, -0.3);
  assert.ok(isExcluded(t, tr));
  assert.ok(!isExcluded(t, { videoId: 'ccccccccccc', artists: [{ name: 'Good Artist' }] }), 'the artist still plays');
  const d = decay(t, 0.1);
  assert.equal(d.tracks.bbbbbbbbbbb.w, -3, 'bans do not decay');
  assert.ok(isExcluded(d, tr));
  assert.deepEqual(bannedList(t), [{ id: 'bbbbbbbbbbb', title: 'Annoying', artist: 'Good Artist', at: NOW }]);
  assert.deepEqual(tasteCounts(t), { liked: 0, disliked: 0, banned: 1 });
  // Unban (from the stored label, as the panel's "Play again" does).
  const u = applyFeedback(t, { type: 'unban', track: { videoId: 'bbbbbbbbbbb', artist: 'Good Artist' } }, NOW + 1);
  assert.equal(u.tracks.bbbbbbbbbbb.banned, undefined);
  assert.equal(u.tracks.bbbbbbbbbbb.w, 0);
  assert.equal(u.artists['good artist'].w, 0);
  assert.ok(!isExcluded(u, tr));
  assert.equal(applyFeedback(u, { type: 'unban', track: tr }, NOW), u, 'unban of a track that is not banned is a no-op');
});

test('repeated Dislike / Never play on one track apply the artist delta once (the artist is never excluded by it)', () => {
  let t = emptyTaste();
  for (let i = 0; i < 3; i++) t = applyFeedback(t, { type: 'dislike', track: T('d1', 'Band') }, NOW + i);
  assert.equal(t.artists.band.w, -0.6);
  assert.ok(!isExcluded(t, T('d2', 'Band')), 'another track by the artist still plays');
  let u = emptyTaste();
  for (let i = 0; i < 5; i++) u = applyFeedback(u, { type: 'ban', track: T('b1', 'Crew') }, NOW + i);
  assert.equal(u.artists.crew.w, -0.3);
  assert.equal(u.tracks.b1.banned, true);
  assert.ok(!isExcluded(u, T('b2', 'Crew')), 'Never play is this track, not the artist');
  // A changed mind still counts: like clears the dislike, a new dislike applies again.
  t = applyFeedback(t, { type: 'like', track: T('d1', 'Band') }, NOW + 10);
  t = applyFeedback(t, { type: 'dislike', track: T('d1', 'Band') }, NOW + 11);
  assert.equal(t.artists.band.w, -0.7);
});

test('unban gives the delta back to the artists stored at ban time, not to fragments of the joined label', () => {
  for (const names of [['Simon & Garfunkel'], ['Earth, Wind & Fire'], ['Earth, Wind & Fire', 'Other Act']]) {
    const tr = T('sg', ...names);
    let t = applyFeedback(emptyTaste(), { type: 'ban', track: tr }, NOW);
    assert.deepEqual(t.tracks.sg.artists, names);
    // The panel unbans from the stored label (joined string), like the controller does.
    t = applyFeedback(t, { type: 'unban', track: { videoId: 'sg', title: 'sg', artist: names.join(', ') } }, NOW + 1);
    assert.deepEqual(Object.keys(t.artists).sort(), names.map((n) => n.toLowerCase()).sort(), names.join(' | '));
    for (const a of Object.values(t.artists)) assert.equal(a.w, 0);
    assert.equal(t.tracks.sg.artists, undefined, 'the stored names go with the ban');
  }
  // The stored names survive a save/load round trip.
  const saved = normalizeTaste(JSON.parse(JSON.stringify(applyFeedback(emptyTaste(), { type: 'ban', track: T('sg', 'Simon & Garfunkel') }, NOW))));
  assert.deepEqual(saved.tracks.sg.artists, ['Simon & Garfunkel']);
});

test('unban of an entry saved without stored artist names never creates made-up artists', () => {
  const legacy = normalizeTaste({
    v: 1,
    tracks: { sg: { w: -3, banned: true, title: 'Song', artist: 'Simon & Garfunkel' }, ew: { w: -3, banned: true, title: 'Song', artist: 'Earth, Wind & Fire' } },
    artists: { 'simon & garfunkel': { name: 'Simon & Garfunkel', w: -0.3 }, 'earth, wind & fire': { name: 'Earth, Wind & Fire', w: -0.3 } },
  });
  let t = applyFeedback(legacy, { type: 'unban', track: { videoId: 'sg', artist: 'Simon & Garfunkel' } }, NOW);
  t = applyFeedback(t, { type: 'unban', track: { videoId: 'ew', artist: 'Earth, Wind & Fire' } }, NOW);
  assert.deepEqual(Object.keys(t.artists).sort(), ['earth, wind & fire', 'simon & garfunkel']);
  assert.equal(t.artists['simon & garfunkel'].w, 0);
  assert.equal(t.artists['earth, wind & fire'].w, 0);
});

test('a banned and disliked track stays excluded after unban', () => {
  let t = applyFeedback(emptyTaste(), { type: 'dislike', track: T('q', 'A') }, NOW);
  t = applyFeedback(t, { type: 'ban', track: T('q', 'A') }, NOW);
  t = applyFeedback(t, { type: 'unban', track: T('q', 'A') }, NOW);
  assert.ok(isExcluded(t, T('q', 'A')));
  assert.equal(opinionOf(t, 'q'), 'disliked');
});

test('normalizeTaste keeps the disliked/banned flags and labels; pruning forgets them last', () => {
  const raw = { v: 1, tracks: { a: { w: -3, banned: true, title: 'T', artist: 'A' }, b: { w: -1, disliked: true }, c: { w: 0, banned: 'yes' } } };
  const n = normalizeTaste(raw);
  assert.equal(n.tracks.a.banned, true);
  assert.equal(n.tracks.a.title, 'T');
  assert.equal(n.tracks.b.disliked, true);
  assert.equal(n.tracks.c.banned, undefined);
  let t = applyFeedback(emptyTaste(), { type: 'ban', track: T('keep', 'X') }, 1);
  for (let i = 0; i < 5000; i++) t.tracks[`p${i}`] = { w: 2, plays: 1, skips: 0, likes: 1, last: 2 + i };
  t = applyFeedback(t, { type: 'play', track: T('new', 'Y') }, NOW);
  assert.equal(Object.keys(t.tracks).length, 5000);
  assert.equal(t.tracks.keep.banned, true, 'the ban outlives 5000 newer, stronger entries');
});

test('explicit feedback is saved almost at once, implicit after the normal debounce', async () => {
  assert.equal(isExplicitFeedback('ban'), true);
  assert.equal(isExplicitFeedback('like'), true);
  assert.equal(isExplicitFeedback('skip'), false);
  const storage = fakeStorage();
  const timers = manualTimers();
  const store = createTasteStore({ storage, now: () => NOW, timers });
  store.feedback({ type: 'skip', track: T('a', 'One'), playedSec: 3 });
  assert.equal(timers.queue.at(-1).ms, 2000);
  store.feedback({ type: 'ban', track: T('b', 'Two') });
  assert.equal(timers.queue.at(-1).ms, 250, 'rescheduled sooner');
  timers.run();
  assert.equal(storage.writes.length, 1, 'one write for both');
  const saved = JSON.parse(storage.data[TASTE_KEY]);
  assert.equal(saved.tracks.b.banned, true);
  assert.equal(saved.tracks.a.w, -0.5);
});