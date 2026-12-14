// Taste model + store (src/engine/taste.js): explicit and implicit signals, bounded scores, persistence rules.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_TASTE_BYTES, MAX_TASTE_TRACKS, SKIP_EARLY_S, TASTE_BYTES_BUDGET, artistKey, utf8Length, createTasteModel, createTasteStore, emptyTaste, sanitizeTaste, trackValue,
} from '../src/engine/taste.js';
import { KEEPALIVE_MAX_BYTES, createTasteSaver } from '../web/tasteSave.js';

const t = (id, o = {}) => ({ id, title: `Song ${id}`, artist: 'Bicep', genres: ['Melodic Techno'], ...o });
const flush = async (n = 10) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); };

describe('taste model: explicit signals', () => {
  test('like / dislike / clear set liked() and are exact to undo', () => {
    const m = createTasteModel();
    assert.equal(m.liked('a'), null);
    m.like(t('a'));
    assert.equal(m.liked('a'), true);
    assert.ok(m.score(t('a')) > 0.4);
    m.dislike(t('a'));
    assert.equal(m.liked('a'), false);
    assert.equal(m.isDisliked('a'), true);
    assert.ok(m.score(t('a')) < -0.4);
    m.clearRating(t('a'));
    assert.equal(m.liked('a'), null);
    assert.equal(m.score(t('a')), 0, 'no opinion left');
    assert.equal(m.size, 0, 'an empty entry is dropped');
  });

  test('a liked artist lifts their other tracks; genres a little less', () => {
    const m = createTasteModel();
    m.like(t('a'));
    m.like(t('b'));
    const other = t('c');
    const stranger = t('d', { artist: 'Someone Else' });
    const unrelated = t('e', { artist: 'Nobody', genres: ['country'] });
    assert.ok(m.score(other) > m.score(stranger), 'same artist beats same genre');
    assert.ok(m.score(stranger) > 0, 'same genre counts a little');
    assert.equal(m.score(unrelated), 0);
    assert.ok(m.artistScore('BICEP (live)') > 0, 'artist names are normalised');
  });

  test('ban: never-play flag, value −1, unban restores', () => {
    const m = createTasteModel();
    m.like(t('a'));
    m.ban(t('a'));
    assert.equal(m.isBanned('a'), true);
    assert.equal(m.isDisliked('a'), true);
    assert.equal(m.liked('a'), null, 'a ban clears a like');
    assert.deepEqual([...m.bannedIds()], ['a']);
    assert.equal(trackValue(m.entry('a')), -1);
    m.unban(t('a'));
    assert.equal(m.isBanned('a'), false);
    assert.equal(m.size, 0);
  });

  test('scores stay within −1..1 however many signals', () => {
    const m = createTasteModel();
    for (let i = 0; i < 50; i++) { m.like(t(`l${i}`)); m.playedThrough(t(`l${i}`)); }
    assert.ok(m.score(t('l0')) <= 1 && m.score(t('l0')) > 0.6);
    for (let i = 0; i < 50; i++) m.ban(t(`b${i}`, { artist: 'Bad' }));
    assert.ok(m.score(t('b0', { artist: 'Bad' })) >= -1);
  });

  test('needs a usable track id', () => {
    const m = createTasteModel();
    assert.throws(() => m.like({ title: 'x' }), /track id/);
    assert.throws(() => m.like({ id: '__proto__' }), /track id/);
    assert.throws(() => m.like({ id: 'x'.repeat(129) }), /track id/);
  });
});

describe('taste model: implicit signals', () => {
  test('skips are a mild negative, plays a mild positive, both capped below an explicit rating', () => {
    const m = createTasteModel();
    m.skipped(t('a'));
    const once = m.score(t('a'));
    assert.ok(once < 0 && once > -0.2, `mild: ${once}`);
    for (let i = 0; i < 20; i++) m.skipped(t('a'));
    assert.equal(m.entry('a').implicit, -0.3);
    assert.equal(m.liked('a'), null, 'never becomes a dislike');
    assert.equal(m.isDisliked('a'), false, 'skips alone never exclude a track');
    for (let i = 0; i < 20; i++) m.playedThrough(t('b', { artist: 'X' }));
    assert.equal(m.entry('b').implicit, 0.3);
    assert.equal(m.entry('b').plays, 20);
    assert.equal(SKIP_EARLY_S, 30);
  });
});

describe('taste documents', () => {
  test('toJSON → load round-trips; artists/genres are derived', () => {
    const m = createTasteModel(null, { clock: { now: () => 1234 } });
    m.like(t('a'));
    m.dislike(t('b', { artist: 'Other', genres: ['edm'] }));
    const doc = JSON.parse(JSON.stringify(m.toJSON()));
    assert.equal(doc.version, 1);
    assert.equal(doc.updatedAt, 1234);
    assert.deepEqual(Object.keys(doc.tracks).sort(), ['a', 'b']);
    assert.equal(doc.tracks.a.rating, 1);
    assert.deepEqual(doc.tracks.a.genres, ['melodic techno']);
    assert.ok(doc.artists.bicep > 0);
    assert.ok(doc.artists.other < 0);
    assert.ok(doc.genres.edm < 0);
    const again = createTasteModel(doc);
    assert.equal(again.liked('a'), true);
    assert.equal(again.liked('b'), false);
    assert.equal(again.score(t('a')), m.score(t('a')));
  });

  test('sanitizeTaste drops garbage, clamps numbers and ignores stored aggregates', () => {
    const raw = {
      version: 99, updatedAt: 'x', artists: { bicep: 50 }, genres: 'nope',
      tracks: {
        good: { rating: 1, implicit: 9, plays: -3, title: 'T', artist: 'A', genres: ['House', 'house', 7], at: 5 },
        weird: { rating: 7, banned: 'yes' },
        constructor: { rating: 1 },
        list: [1, 2],
      },
    };
    const doc = sanitizeTaste(raw);
    assert.deepEqual(Object.keys(doc.tracks), ['good']);
    assert.deepEqual(doc.tracks.good, { rating: 1, banned: false, implicit: 0.3, plays: 0, skips: 0, title: 'T', artist: 'A', genres: ['house'], at: 5 });
    assert.equal(doc.updatedAt, 0);
    assert.equal(doc.artists.a, round(2 * 1 / 3));
    assert.deepEqual(sanitizeTaste(null), emptyTaste());
    assert.deepEqual(sanitizeTaste('[]'), emptyTaste());
  });

  test('keeps at most MAX_TASTE_TRACKS entries, dropping old unrated ones first', () => {
    const tracks = {};
    for (let i = 0; i < MAX_TASTE_TRACKS + 10; i++) tracks[`p${i}`] = { implicit: 0.05, plays: 1, at: 100 + i };
    tracks.old_like = { rating: 1, at: 1 };
    const doc = sanitizeTaste({ tracks });
    assert.equal(Object.keys(doc.tracks).length, MAX_TASTE_TRACKS);
    assert.ok(doc.tracks.old_like, 'the old like survives');
    assert.equal(doc.tracks.p0, undefined, 'the oldest unrated entry went');
  });

  test('a full model at the maximum field sizes still fits under MAX_TASTE_BYTES (pruned by size)', () => {
    const tracks = {};
    const pad = (s, n) => (s + 'x'.repeat(n)).slice(0, n);
    for (let i = 0; i < MAX_TASTE_TRACKS; i++) {
      const id = pad(`id${i}-`, 128);
      tracks[id] = {
        rating: i === 0 ? 1 : 0, banned: i === 1, implicit: 0.05, plays: 3, skips: 1, at: 100 + i,
        title: pad(`Title ${i} ü `, 200), artist: pad(`Artist ${i} `, 200),
        genres: Array.from({ length: 6 }, (_, g) => pad(`genre ${i} ${g} `, 60)),
      };
    }
    const doc = sanitizeTaste({ tracks });
    const bytes = Buffer.byteLength(JSON.stringify(doc), 'utf8');
    assert.ok(bytes <= TASTE_BYTES_BUDGET, `${bytes} bytes`);
    assert.ok(bytes < MAX_TASTE_BYTES);
    assert.ok(Object.keys(doc.tracks).length > 500, 'only as much as needed is pruned');
    assert.ok(doc.tracks[pad('id0-', 128)], 'the (oldest) like survives');
    assert.ok(doc.tracks[pad('id1-', 128)], 'the (oldest) ban survives');
    assert.equal(doc.tracks[pad('id2-', 128)], undefined, 'old implicit-only entries go first');
    // A live model hands the same bounded document to the store.
    const model = createTasteModel(doc);
    for (let i = 0; i < 50; i++) model.playedThrough(t(pad(`new${i}-`, 128), { title: 'y'.repeat(200), artist: `A${i}`.repeat(50), genres: ['z'.repeat(60)] }));
    assert.ok(Buffer.byteLength(JSON.stringify(model.toJSON()), 'utf8') <= TASTE_BYTES_BUDGET);
  });

  test('utf8Length counts UTF-8 bytes', () => {
    for (const s of ['abc', 'ü', '€', '😀', 'a😀ü€']) assert.equal(utf8Length(s), Buffer.byteLength(s, 'utf8'), s);
  });

  test('artistKey matches the selector normalisation', () => {
    assert.equal(artistKey('Daft Punk (Remix)'), 'daft punk');
    assert.equal(artistKey(''), '');
  });
});

describe('taste store: load once, save debounced', () => {
  function timersFake() {
    const pending = new Map();
    let seq = 0;
    return {
      timers: { setTimeout: (fn) => { pending.set(++seq, fn); return seq; }, clearTimeout: (id) => pending.delete(id) },
      fire() { const fns = [...pending.values()]; pending.clear(); fns.forEach((f) => f()); },
      get size() { return pending.size; },
    };
  }

  test('loads the file, merges signals given before the load finished, saves after a change', async () => {
    let release;
    const saved = [];
    const file = { tracks: { old: { rating: 1, artist: 'A', at: 1 }, a: { rating: 1, at: 1 } } };
    const time = timersFake();
    const store = createTasteStore({
      load: () => new Promise((r) => { release = () => r(file); }),
      save: async (doc) => { saved.push(doc); },
      timers: time.timers,
    });
    store.dislike(t('a')); // before the file arrived: this wins over the file's like
    release();
    await store.ready;
    assert.equal(store.loaded, true);
    assert.equal(store.liked('old'), true);
    assert.equal(store.liked('a'), false);
    time.fire();
    await flush();
    assert.equal(saved.length, 1);
    assert.deepEqual(Object.keys(saved[0].tracks).sort(), ['a', 'old']);
  });

  test('never saves over a file it could not read; retries the load first', async () => {
    let fail = true;
    const saved = [];
    const store = createTasteStore({
      load: async () => { if (fail) throw new Error('offline'); return { tracks: { keep: { rating: 1, at: 1 } } }; },
      save: async (doc) => { saved.push(doc); },
      timers: timersFake().timers,
    });
    await store.ready;
    assert.equal(store.loaded, false);
    store.like(t('x'));
    await store.flush();
    assert.equal(saved.length, 0, 'nothing written while the file is unknown');
    fail = false;
    await store.flush();
    assert.equal(saved.length, 1);
    assert.deepEqual(Object.keys(saved[0].tracks).sort(), ['keep', 'x']);
  });

  test('a failed save stays dirty and is retried by the next flush', async () => {
    let fails = 1;
    const saved = [];
    const store = createTasteStore({
      load: async () => null,
      save: async (doc) => { if (fails-- > 0) throw new Error('disk full'); saved.push(doc); },
      timers: timersFake().timers,
    });
    await store.ready;
    store.like(t('x'));
    await store.flush();
    assert.equal(saved.length, 0);
    await store.flush();
    assert.equal(saved.length, 1);
    await store.flush();
    assert.equal(saved.length, 1, 'nothing new to save');
  });

  test('explicit signals are saved after a short delay, implicit ones after the long one', async () => {
    const delays = [];
    const timers = { setTimeout: (fn, ms) => { delays.push(ms); return delays.length; }, clearTimeout: () => {} };
    const store = createTasteStore({ load: async () => null, save: async () => {}, timers, debounceMs: 1500, explicitDebounceMs: 150 });
    await store.ready;
    store.playedThrough(t('a'));
    assert.deepEqual(delays, [1500]);
    store.ban(t('b')); // shortens the pending save
    assert.deepEqual(delays, [1500, 150]);
    store.skipped(t('c')); // does not stretch it again
    assert.deepEqual(delays, [1500, 150]);
  });

  test('flushNow starts the save synchronously with keepalive (page hide / close)', async () => {
    const calls = [];
    const store = createTasteStore({ load: async () => null, save: (doc, opts) => { calls.push({ doc, opts }); return Promise.resolve(); }, timers: timersFake().timers });
    await store.ready;
    store.ban(t('x'));
    const p = store.flushNow();
    assert.equal(calls.length, 1, 'the request started before any await');
    assert.deepEqual(calls[0].opts, { keepalive: true });
    assert.equal(calls[0].doc.tracks.x.banned, true);
    await p;
    await store.flushNow();
    assert.equal(calls.length, 1, 'nothing new to save');
  });

  test('flushNow does not save before the file is loaded, and a failed keepalive save stays dirty', async () => {
    let fail = true;
    const calls = [];
    const store = createTasteStore({
      load: async () => { if (fail) throw new Error('503'); return null; },
      save: async (doc, opts) => { calls.push(opts); if (opts?.keepalive) throw new Error('aborted'); },
      timers: timersFake().timers,
    });
    await store.ready;
    store.like(t('x'));
    await store.flushNow();
    assert.equal(calls.length, 0, 'unknown file: nothing written');
    fail = false;
    await store.flush();
    assert.deepEqual(calls, [{}]);
    store.like(t('y'));
    await store.flushNow();
    await store.flush();
    assert.deepEqual(calls, [{}, { keepalive: true }, {}], 'the failed keepalive save is retried');
  });
});

describe('taste saver (web/tasteSave.js)', () => {
  const api = { token: 'tok', url: (p) => `http://h${p}`, put: async (p, doc) => ({ via: 'put', p, doc }) };

  test('keepalive PUT with the host token when the document is small', async () => {
    const seen = [];
    const save = createTasteSaver({ api, fetch: async (url, init) => { seen.push({ url, init }); return { ok: true, status: 200 }; } });
    await save({ tracks: {} }, { keepalive: true });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, 'http://h/api/taste');
    assert.equal(seen[0].init.keepalive, true);
    assert.equal(seen[0].init.method, 'PUT');
    assert.equal(seen[0].init.headers.Authorization, 'Bearer tok');
  });

  test('ordinary PUT without keepalive, or when the document is above the keepalive cap', async () => {
    const save = createTasteSaver({ api, fetch: async () => { throw new Error('not expected'); } });
    assert.equal((await save({ tracks: {} })).via, 'put');
    const big = { tracks: { x: { title: 'y'.repeat(KEEPALIVE_MAX_BYTES) } } };
    assert.equal((await save(big, { keepalive: true })).via, 'put');
  });

  test('a refused keepalive PUT rejects', async () => {
    const save = createTasteSaver({ api, fetch: async () => ({ ok: false, status: 503 }) });
    await assert.rejects(save({ tracks: {} }, { keepalive: true }), /503/);
  });
});

function round(x) { return Math.round(x * 1000) / 1000; }

describe('taste model: mixes', () => {
  test('rated moves are saved, loaded, merged and cleaned; their weight stays bounded', () => {
    const m = createTasteModel();
    assert.equal(m.moveWeight('entry', 'blend'), 1);
    for (let i = 0; i < 50; i++) m.rateMix({ entry: 'blend', exit: 'cut' }, true);
    assert.ok(m.moveWeight('entry', 'blend') > 2 && m.moveWeight('entry', 'blend') < 2.5);
    const doc = sanitizeTaste(JSON.parse(JSON.stringify(m.toJSON())));
    assert.deepEqual(doc.moves, { 'entry:blend': [50, 0], 'exit:cut': [50, 0] });
    const later = createTasteModel();
    later.rateMix({ entry: 'blend' }, false); // rated before the file was loaded
    later.merge(doc);
    assert.deepEqual(later.toJSON().moves, { 'entry:blend': [50, 1], 'exit:cut': [50, 0] });
    const odd = sanitizeTaste({ moves: { __proto__: [1, 1], 'entry:x y': [1, 0], 'a:b': [-1, 'x'], 'a:c': 5, 'a:d': [2, 1.5] } });
    assert.deepEqual(odd.moves, { 'a:d': [2, 1] });
    later.rateMix(null, true);
  });
});
