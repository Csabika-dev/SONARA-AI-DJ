import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYtmCatalog } from '../extension-ytm/src/catalog/catalog.js';
import { createTasteStore } from '../extension-ytm/src/taste/taste.js';

let seq = 0;
const vid = (p) => `${p}${String(seq++).padStart(10, '0')}`.slice(-11).padStart(11, 'x');
const item = (videoId, { artist = 'Artist', title, duration = 210 } = {}) => ({
  videoId,
  title: title || `Song ${videoId}`,
  artists: [{ name: artist, id: null }],
  album: null,
  duration,
  thumbnail: null,
  videoType: 'ATV',
});
const many = (n, prefix, opts) => [...Array(n)].map((_, i) => item(`${prefix}${String(i).padStart(11 - prefix.length, '0')}`, { artist: `${prefix}-artist-${i % 5}`, ...opts }));

const ANALYSIS = { duration: 250, bpm: 126, bpmConfidence: 0.9, beatOffset: 0.2, key: { camelot: '9A' }, energy: 0.75, danceability: 0.8, structure: { introEnd: 16, outroStart: 224, drops: [60], breakdowns: [], phraseBeats: 32 }, waveform: [0.2] };

function fakeApi(overrides = {}) {
  const calls = [];
  const rec = (name, fn) => async (...args) => {
    calls.push({ name, args });
    return fn(...args);
  };
  const api = {
    calls,
    search: rec('search', async (q) => many(10, `s${q.length % 10}`)),
    playlist: rec('playlist', async () => ({ title: 'Running Mix', count: 30, items: many(30, 'pl') })),
    liked: rec('liked', async () => ({ title: 'Liked songs', count: 12, items: many(12, 'lk') })),
    radio: rec('radio', async (id) => many(25, `r${id.slice(-3)}`)),
    artistSongs: rec('artistSongs', async (name) => many(6, `a${name.slice(0, 3)}`)),
    libraryPlaylists: rec('libraryPlaylists', async () => []),
    signedIn: () => true,
  };
  for (const [k, fn] of Object.entries(overrides)) api[k] = rec(k, fn);
  return api;
}

function fakeCache(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    puts: [],
    async load() {},
    has: (id) => store.has(id),
    async get(id) {
      return store.get(id) ?? null;
    },
    async put(id, a) {
      this.puts.push(id);
      store.set(id, a);
    },
  };
}

function memStorage() {
  const data = {};
  return { get: (k) => data[k] ?? null, set: (k, v) => (data[k] = v), data };
}

const noTimers = { setTimeout: () => 0, clearTimeout: () => {} };
const target = { bpm: [120, 128], energy: 0.6, genres: ['house'], segmentIndex: 0 };

function setup({ source = { kind: 'mood' }, api = fakeApi(), cache = fakeCache(), prelistener = null, now = () => 1_700_000_000_000, canPrelisten } = {}) {
  const logs = [];
  const taste = createTasteStore({ storage: memStorage(), now, timers: noTimers });
  let src = source;
  const catalog = createYtmCatalog({
    api,
    taste,
    cache,
    prelistener,
    getSource: () => src,
    log: (level, message) => logs.push({ level, message }),
    now,
    rng: () => 0.5,
    canPrelisten,
  });
  return { catalog, api, cache, taste, logs, setSource: (s) => (src = s) };
}

test('catalog shape matches the Catalog interface', () => {
  const { catalog } = setup();
  assert.equal(catalog.id, 'youtube-music');
  assert.deepEqual(catalog.capabilities, { tempo: true, eq: true, fx: true });
  for (const fn of ['discover', 'prepare', 'refreshSource', 'sourceInfo']) assert.equal(typeof catalog[fn], 'function');
});

test('mood source: searches buildQueries, tags genres, learns artist genres, ranks', async () => {
  const { catalog, api, taste } = setup();
  const tracks = await catalog.discover(target, { journey: { searchQueries: ['deep house night', 'techno warmup'] }, exclude: new Set(), limit: 15 });
  const searches = api.calls.filter((c) => c.name === 'search');
  assert.ok(searches.length >= 2 && searches.length <= 4);
  assert.equal(searches[0].args[0], 'house');
  assert.equal(tracks.length, 15);
  assert.ok(tracks.every((t) => t.provider === 'youtube' && t.videoId && t.estimated === true));
  assert.ok(tracks.some((t) => t.genres.includes('house')));
  assert.ok(Object.keys(taste.get().artistGenres).length > 0);
  const info = catalog.sourceInfo();
  assert.equal(info.kind, 'mood');
  assert.ok(info.count > 0);
  assert.equal(info.loading, false);
});

test('mood source: drops DJ-mix-length and snippet results, honours exclude', async () => {
  const api = fakeApi({ search: async () => [item('aaaaaaaaaa1', { duration: 3600 }), item('aaaaaaaaaa2', { duration: 30 }), item('aaaaaaaaaa3'), item('aaaaaaaaaa4')] });
  const { catalog } = setup({ api });
  const tracks = await catalog.discover(target, { exclude: new Set(['aaaaaaaaaa4']) });
  assert.deepEqual(tracks.map((t) => t.id), ['aaaaaaaaaa3']);
});

test('mood source: all searches failing rejects (session backs off)', async () => {
  const api = fakeApi({ search: async () => { throw new Error('offline'); } });
  const { catalog } = setup({ api });
  await assert.rejects(catalog.discover(target, {}), /offline/);
  assert.match(catalog.sourceInfo().error, /offline/);
});

test("playlist source, 'stick': only playlist tracks, pool cached for 30 min", async () => {
  let t = 1_700_000_000_000;
  const { catalog, api } = setup({ source: { kind: 'playlist', playlistId: 'PL123', mode: 'stick' }, now: () => t });
  const a = await catalog.discover(target, { limit: 40 });
  assert.equal(a.length, 30);
  assert.ok(a.every((x) => x.id.startsWith('pl') && x.origin === 'source'));
  assert.equal(api.calls.filter((c) => c.name === 'playlist').length, 1);
  assert.deepEqual(api.calls.find((c) => c.name === 'playlist').args[0], 'PL123');
  assert.ok(!api.calls.some((c) => c.name === 'radio' || c.name === 'search'));
  await catalog.discover(target, { limit: 40 });
  assert.equal(api.calls.filter((c) => c.name === 'playlist').length, 1);
  t += 31 * 60 * 1000;
  await catalog.discover(target, { limit: 40 });
  assert.equal(api.calls.filter((c) => c.name === 'playlist').length, 2);
  const info = catalog.sourceInfo();
  assert.deepEqual({ kind: info.kind, title: info.title, count: info.count, loading: info.loading, error: info.error }, { kind: 'playlist', title: 'Running Mix', count: 30, loading: false, error: null });
});

test("'stick' mode returns what is left of a used-up playlist (no mood fallback)", async () => {
  const { catalog, api } = setup({ source: { kind: 'playlist', playlistId: 'PL123', mode: 'stick' } });
  const all = await catalog.discover(target, { limit: 40 });
  const exclude = new Set(all.slice(0, 27).map((t) => t.id));
  const rest = await catalog.discover(target, { exclude, limit: 40 });
  assert.equal(rest.length, 3);
  assert.ok(!api.calls.some((c) => c.name === 'search'));
});

test("playlist source, 'similar': radio of the 5 best-weighted tracks, ≤ 40 % radio", async () => {
  const { catalog, api, taste } = setup({ source: { kind: 'playlist', playlistId: 'PL123', mode: 'similar' } });
  // Like one track so it is the first radio seed.
  taste.feedback({ type: 'like', track: item('pl000000007', { artist: 'pl-artist-2' }) });
  const tracks = await catalog.discover(target, { limit: 40 });
  const radios = api.calls.filter((c) => c.name === 'radio');
  assert.equal(radios.length, 5);
  assert.equal(radios[0].args[0], 'pl000000007');
  const radioCount = tracks.filter((t) => t.origin === 'radio').length;
  assert.ok(radioCount > 0);
  assert.ok(radioCount <= Math.floor(tracks.length * 0.4));
  assert.equal(catalog.sourceInfo().count, 30);
});

test("'similar' mode tops up with a mood search when fewer than 8 tracks survive", async () => {
  const api = fakeApi({ playlist: async () => ({ title: 'Tiny', count: 3, items: many(3, 'tn') }), radio: async () => [] });
  const { catalog, logs } = setup({ api, source: { kind: 'playlist', playlistId: 'PLtiny', mode: 'similar' } });
  const tracks = await catalog.discover(target, { limit: 20 });
  assert.ok(tracks.length > 3);
  assert.ok(tracks.slice(0, 3).every((t) => t.id.startsWith('tn')));
  assert.ok(api.calls.some((c) => c.name === 'search'));
  assert.ok(logs.some((l) => /mood search/.test(l.message)));
});

test('source failure falls back to a mood search and reports the error; stale pool is reused', async () => {
  let fail = true;
  let t = 1_700_000_000_000;
  const api = fakeApi({
    playlist: async () => {
      if (fail) throw Object.assign(new Error('That playlist is empty or private'), { code: 'NOT_FOUND' });
      return { title: 'Back', count: 10, items: many(10, 'bk') };
    },
  });
  const { catalog, logs } = setup({ api, source: { kind: 'playlist', playlistId: 'PLx', mode: 'stick' }, now: () => t });
  const tracks = await catalog.discover(target, { limit: 10 });
  assert.equal(tracks.length, 10);
  assert.ok(logs.some((l) => l.level === 'warn' && /could not be loaded/.test(l.message)));
  assert.match(catalog.sourceInfo().error, /private/);
  fail = false;
  await catalog.refreshSource();
  assert.equal(catalog.sourceInfo().error, null);
  assert.equal(catalog.sourceInfo().title, 'Back');
  fail = true;
  t += 31 * 60 * 1000;
  const again = await catalog.discover(target, { limit: 10 });
  assert.ok(again.every((x) => x.id.startsWith('bk')), 'stale pool reused after a failed refresh');
  await assert.rejects(catalog.refreshSource(), /private/);
});

test('liked source imports the Liked-songs artist boost once', async () => {
  const { catalog, api, taste } = setup({ source: { kind: 'liked', mode: 'stick' } });
  const tracks = await catalog.discover(target, { limit: 40 });
  assert.equal(tracks.length, 12);
  assert.equal(api.calls.filter((c) => c.name === 'liked').length, 1);
  assert.ok(taste.get().artists['lk-artist-0'].w > 0);
  assert.equal(catalog.sourceInfo().title, 'Liked songs');
});

test('link source: playlist links, liked links, song links (radio) and bad links', async () => {
  const s1 = setup({ source: { kind: 'link', link: 'https://music.youtube.com/playlist?list=PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI', mode: 'stick' } });
  await s1.catalog.discover(target, {});
  assert.equal(s1.api.calls.find((c) => c.name === 'playlist').args[0], 'PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI');

  const s2 = setup({ source: { kind: 'link', link: 'https://music.youtube.com/playlist?list=LM', mode: 'stick' } });
  await s2.catalog.discover(target, {});
  assert.ok(s2.api.calls.some((c) => c.name === 'liked'));

  const s3 = setup({ source: { kind: 'link', link: 'https://youtu.be/dQw4w9WgXcQ', mode: 'stick' } });
  const t3 = await s3.catalog.discover(target, {});
  assert.equal(s3.api.calls.find((c) => c.name === 'radio').args[0], 'dQw4w9WgXcQ');
  assert.equal(t3.length, 25);
  assert.match(s3.catalog.sourceInfo().title, /^Radio: /);

  const s4 = setup({ source: { kind: 'link', link: 'https://example.com/x', mode: 'stick' } });
  const t4 = await s4.catalog.discover(target, {});
  assert.ok(t4.length > 0, 'falls back to mood search');
  assert.match(s4.catalog.sourceInfo().error, /not a YouTube Music playlist/);
});

test('artists source: songs per artist interleaved, similar adds each top song radio', async () => {
  const { catalog, api } = setup({ source: { kind: 'artists', artists: ['Bicep', 'Ross From Friends'], mode: 'similar' } });
  const tracks = await catalog.discover(target, { limit: 40 });
  assert.deepEqual(api.calls.filter((c) => c.name === 'artistSongs').map((c) => c.args[0]), ['Bicep', 'Ross From Friends']);
  const radioSeeds = api.calls.filter((c) => c.name === 'radio').map((c) => c.args[0]);
  assert.deepEqual(radioSeeds, ['aBic0000000', 'aRos0000000']);
  assert.ok(tracks.some((t) => t.origin === 'radio'));
  assert.equal(catalog.sourceInfo().title, 'Bicep, Ross From Friends');
});

test('discover swaps in cached analyses for chosen tracks', async () => {
  const cache = fakeCache({ pl000000003: ANALYSIS });
  const { catalog } = setup({ cache, source: { kind: 'playlist', playlistId: 'PL123', mode: 'stick' } });
  const tracks = await catalog.discover(target, { limit: 40 });
  const t = tracks.find((x) => x.id === 'pl000000003');
  assert.equal(t.estimated, false);
  assert.equal(t.bpm, 126);
  assert.equal(t.key, '9A');
  assert.equal(catalog.sourceInfo().analysed, 1);
});

test('prepare: cache hit merges the analysis without pre-listening', async () => {
  let analyses = 0;
  const cache = fakeCache({ abcdefghijk: ANALYSIS });
  const { catalog } = setup({ cache, prelistener: { analyze: async () => (analyses++, ANALYSIS) } });
  const t = await catalog.prepare({ id: 'abcdefghijk', videoId: 'abcdefghijk', title: 'X', artist: 'Y', artists: ['Y'], genres: ['house'], duration: 200 });
  assert.equal(t.estimated, false);
  assert.equal(t.duration, 250);
  assert.equal(t.structure.outroStart, 224);
  assert.equal(t.artist, 'Y');
  assert.equal(analyses, 0);
});

test('prepare: pre-listens on a miss, caches the result, dedupes concurrent calls', async () => {
  let analyses = 0;
  const cache = fakeCache();
  const prelistener = {
    analyze: async (track) => {
      analyses++;
      await new Promise((r) => setTimeout(r, 5));
      return { ...ANALYSIS, structure: { ...ANALYSIS.structure, partial: true } };
    },
  };
  const { catalog } = setup({ cache, prelistener });
  const tr = { id: 'zzzzzzzzzzz', videoId: 'zzzzzzzzzzz', title: 'Z', artists: ['Q'], genres: [] };
  const [a, b] = await Promise.all([catalog.prepare(tr), catalog.prepare(tr)]);
  assert.equal(analyses, 1);
  assert.equal(a, b);
  assert.equal(a.estimated, false);
  assert.equal(a.analysisPartial, true);
  assert.deepEqual(cache.puts, ['zzzzzzzzzzz']);
});

test('prepare: estimates when nothing can be pre-listened (first track) or analysis fails', async () => {
  const tr = { id: 'yyyyyyyyyyy', videoId: 'yyyyyyyyyyy', title: 'Y', artists: ['Q'], genres: ['techno'] };
  const none = setup({ prelistener: { analyze: async () => null } });
  const a = await none.catalog.prepare(tr);
  assert.equal(a.estimated, true);
  assert.equal(a.structure, null);
  assert.ok(a.bpm > 0);

  let asked = 0;
  const first = setup({ prelistener: { analyze: async () => (asked++, ANALYSIS) }, canPrelisten: () => false });
  assert.equal((await first.catalog.prepare(tr)).estimated, true);
  assert.equal(asked, 0);

  const broken = setup({ prelistener: { analyze: async () => { throw new Error('analyzer timeout'); } } });
  const c = await broken.catalog.prepare(tr);
  assert.equal(c.estimated, true);
  assert.ok(broken.logs.some((l) => /analyse/.test(l.message)));
});

test('prepare: embed errors become UNPLAYABLE; tracks without id or flagged unplayable throw', async () => {
  const bad = setup({ prelistener: { analyze: async () => { throw Object.assign(new Error('150'), { code: 'UNPLAYABLE' }); } } });
  await assert.rejects(bad.catalog.prepare({ id: 'wwwwwwwwwww', videoId: 'wwwwwwwwwww', title: 'W' }), (e) => e.code === 'UNPLAYABLE');
  await assert.rejects(bad.catalog.prepare({ title: 'no id' }), (e) => e.code === 'UNPLAYABLE');
  await assert.rejects(bad.catalog.prepare({ id: 'vvvvvvvvvvv', unplayable: true, title: 'V' }), (e) => e.code === 'UNPLAYABLE');
});

test('sourceInfo follows source changes; refreshSource on mood is a no-op', async () => {
  const { catalog, setSource } = setup();
  await catalog.refreshSource();
  assert.equal(catalog.sourceInfo().kind, 'mood');
  setSource({ kind: 'playlist', playlistId: 'PL9', mode: 'stick' });
  const p = catalog.refreshSource();
  assert.equal(catalog.sourceInfo().loading, true);
  await p;
  const info = catalog.sourceInfo();
  assert.equal(info.kind, 'playlist');
  assert.equal(info.title, 'Running Mix');
  assert.equal(info.loading, false);
});
