import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalCatalog, prefilter, bpmInRange, genreOverlap } from '../src/providers/localCatalog.js';
import { estimateFromGenres } from '../src/engine/moods.js';

const ANALYSIS = {
  duration: 240,
  bpm: 126.004,
  bpmConfidence: 0.9,
  beatInterval: 60 / 126,
  beatOffset: 0.42,
  key: { tonic: 'A', mode: 'minor', camelot: '8A', confidence: 0.8 },
  energy: 0.74,
  danceability: 0.8,
  loudness: { rmsDb: -12, peakDb: -0.5, lufs: -9 },
  structure: { introEnd: 30, outroStart: 210, drops: [62], breakdowns: [{ start: 120, end: 150 }], phraseBeats: 32, sections: [] },
  waveform: new Array(200).fill(0.5),
};

function libraryTracks() {
  return [
    { id: 'a1', title: 'Analysed', artist: 'X', genres: ['Techno'], duration: 240, bpm: 130, key: '8A', energy: 0.8, estimated: false, structure: { beatOffset: 0.1, introEnd: 16, outroStart: 220, drops: [], breakdowns: [], phraseBeats: 32 } },
    { id: 'u1', title: 'Raw deep', artist: 'Y', genre: 'Deep House', duration: 300 },
    { id: 'u2', title: 'Tagged bpm', artist: 'Z', genres: ['house'], bpm: 123, key: 'Am', artwork: '/api/artwork/u2' },
    { id: 'u3', title: 'Hip hop', artist: 'H', genres: ['hip-hop'] },
  ];
}

function fakeApi({ tracks = libraryTracks(), cached = {} } = {}) {
  const calls = [];
  return {
    calls,
    withToken: (p) => `${p}?token=t`,
    async get(path) {
      calls.push(['GET', path]);
      if (path === '/api/library') {
        if (this.failLibrary) throw new Error('offline');
        return { tracks: structuredClone(tracks), musicDir: '/music' };
      }
      const m = /^\/api\/analysis\/(.+)$/.exec(path);
      if (m && cached[m[1]]) return cached[m[1]];
      throw Object.assign(new Error('HTTP 404'), { status: 404 });
    },
    async put(path, body) {
      calls.push(['PUT', path, body]);
      return { ok: true };
    },
  };
}

test('localCatalog: discover maps tags to genres and estimates unanalysed tracks', async () => {
  const api = fakeApi();
  const cat = createLocalCatalog({ api, analyzer: null, rng: () => 0.5 });
  assert.equal(cat.id, 'local');
  assert.deepEqual(cat.capabilities, { tempo: true, eq: true, fx: true });
  const list = await cat.discover({ bpm: [60, 200], genres: [] }, { exclude: new Set(), limit: 40 });
  const byId = Object.fromEntries(list.map((t) => [t.id, t]));
  assert.equal(list.length, 4);

  assert.equal(byId.a1.estimated, false);
  assert.equal(byId.a1.bpm, 130);
  assert.deepEqual(byId.a1.genres, ['techno']);

  const est = estimateFromGenres(['deep house']);
  assert.deepEqual(byId.u1.genres, ['deep house']);
  assert.equal(byId.u1.estimated, true);
  assert.equal(byId.u1.bpm, est.bpm);
  assert.equal(byId.u1.energy, est.energy);
  assert.equal(byId.u1.structure, null);
  assert.equal(byId.u1.provider, 'local');

  assert.equal(byId.u2.bpm, 123, 'a BPM tag is kept over the genre guess');
  assert.equal(byId.u2.key, '8A', 'key names are converted to Camelot');
  assert.equal(byId.u2.artwork, '/api/artwork/u2?token=t');
});

test('localCatalog: discover honours exclude and limit', async () => {
  const cat = createLocalCatalog({ api: fakeApi(), analyzer: null });
  const list = await cat.discover({}, { exclude: new Set(['a1', 'u1']), limit: 1 });
  assert.equal(list.length, 1);
  assert.ok(!['a1', 'u1'].includes(list[0].id));
});

test('localCatalog: Remix Studio assets are never discovered on their own, only queued on purpose', async () => {
  const rx = { id: 'rx-0123456789abcdef', title: 'Analysed (Acapella)', artist: 'X', genres: ['Techno'], duration: 240, bpm: 130, key: '8A', energy: 0.8, estimated: false,
    remix: { kind: 'stem-edit', preset: 'acapella', sources: ['a1'], status: 'ready' } };
  const cat = createLocalCatalog({ api: fakeApi({ tracks: [...libraryTracks(), rx] }), analyzer: null });
  const list = await cat.discover({}, { exclude: new Set(), limit: 40 });
  assert.ok(list.length > 0);
  assert.ok(!list.some((t) => t.id === rx.id), 'not a discovery candidate');
  const looked = await cat.lookup([{ id: rx.id }]);
  assert.deepEqual(looked.map((t) => t.id), [rx.id], '"Add to set" still finds it');
});

test('localCatalog: remixes() lists only ready remix assets (for the remix director)', async () => {
  const ready = { id: 'rx-00000000000000a1', title: 'A (House Remix)', artist: 'X', duration: 240, bpm: 124, key: '8A', energy: 0.7, estimated: false,
    remix: { kind: 'vocal-remix', style: 'house', sources: ['a1'], status: 'ready' } };
  const stale = { ...ready, id: 'rx-00000000000000a2', remix: { ...ready.remix, status: 'stale' } };
  const cat = createLocalCatalog({ api: fakeApi({ tracks: [...libraryTracks(), ready, stale] }), analyzer: null });
  assert.deepEqual((await cat.remixes()).map((t) => t.id), [ready.id]);
  assert.ok(!(await cat.discover({}, { exclude: new Set(), limit: 40 })).some((t) => t.remix), 'still not discovered');
});

test('localCatalog: library is cached for 60 s, then refreshed; stale copy survives a failed refresh', async () => {
  let now = 0;
  const api = fakeApi();
  const cat = createLocalCatalog({ api, analyzer: null, now: () => now });
  await Promise.all([cat.discover({}), cat.discover({})]);
  now = 59_000;
  await cat.discover({});
  assert.equal(api.calls.filter((c) => c[1] === '/api/library').length, 1);
  now = 61_000;
  await cat.discover({});
  assert.equal(api.calls.filter((c) => c[1] === '/api/library').length, 2);
  api.failLibrary = true;
  now = 130_000;
  const list = await cat.discover({});
  assert.equal(list.length, 4);
});

test('localCatalog: discover rejects when the library cannot be fetched at all', async () => {
  const api = fakeApi();
  api.failLibrary = true;
  await assert.rejects(createLocalCatalog({ api }).discover({}), /offline/);
});

test('prefilter: tempo and genre matches come first, widening only when too few', () => {
  const mk = (id, bpm, genres) => ({ id, bpm, genres });
  const many = [];
  for (let i = 0; i < 12; i++) many.push(mk(`t${i}`, 128, ['techno']));
  many.push(mk('slow', 85, ['hip-hop']), mk('house', 124, ['house']));
  const target = { bpm: [124, 132], genres: ['techno'] };
  const out = prefilter(many, target, 40, () => 0.3);
  assert.equal(out.length, 12, 'enough tempo+genre matches: nothing else is added');
  assert.ok(out.every((t) => t.genres.includes('techno')));

  const some = [...many.slice(0, 5), mk('slow', 85, ['hip-hop']), mk('house', 124, ['house'])];
  const widened = prefilter(some, target, 40, () => 0.3);
  assert.deepEqual(widened.slice(5).map((t) => t.id), ['house', 'slow'], 'tempo-only matches before off-tempo tracks');

  const few = [mk('a', 128, ['techno']), mk('b', 85, ['hip-hop'])];
  assert.equal(prefilter(few, target, 40).length, 2, 'small libraries are not filtered away');
  assert.equal(prefilter(many, target, 5).length, 5);
});

test('bpmInRange folds half/double time and widens by 15 %', () => {
  assert.equal(bpmInRange(64, [124, 132]), true); // double time 128
  assert.equal(bpmInRange(110, [124, 132]), true); // 124 * 0.85 = 105.4
  assert.equal(bpmInRange(100, [124, 132]), false);
  assert.equal(bpmInRange(null, [124, 132]), true);
  assert.equal(genreOverlap(['melodic techno'], ['techno']), true);
  assert.equal(genreOverlap(['jazz'], ['techno']), false);
});

test('localCatalog: prepare analyses, stores the analysis and merges it', async () => {
  const api = fakeApi();
  const analysed = [];
  const analyzer = { analyze: async (t) => (analysed.push(t.id), structuredClone(ANALYSIS)) };
  const cat = createLocalCatalog({ api, analyzer });
  const [u1] = (await cat.discover({})).filter((t) => t.id === 'u1');
  const ready = await cat.prepare(u1);

  assert.deepEqual(analysed, ['u1']);
  const put = api.calls.find((c) => c[0] === 'PUT');
  assert.equal(put[1], '/api/analysis/u1');
  assert.equal(put[2].bpm, ANALYSIS.bpm);

  assert.equal(ready.estimated, false);
  assert.equal(ready.bpm, 126);
  assert.equal(ready.key, '8A');
  assert.equal(ready.energy, 0.74);
  assert.equal(ready.duration, 240);
  // beatInterval and sections are kept (analysis v2): transitions read the real beat length.
  assert.deepEqual(ready.structure, { beatOffset: 0.42, beatInterval: ANALYSIS.beatInterval, introEnd: 30, outroStart: 210, drops: [62], breakdowns: [{ start: 120, end: 150 }], phraseBeats: 32, sections: [] });
  assert.equal(ready.title, 'Raw deep');

  // The library cache now holds the analysed version.
  const again = (await cat.discover({})).find((t) => t.id === 'u1');
  assert.equal(again.estimated, false);
  await cat.prepare(again);
  assert.deepEqual(analysed, ['u1'], 'no second analysis');
});

test('localCatalog: prepare uses the server analysis cache before analysing', async () => {
  const api = fakeApi({ cached: { u3: structuredClone(ANALYSIS) } });
  let calls = 0;
  const cat = createLocalCatalog({ api, analyzer: { analyze: async () => (calls++, ANALYSIS) } });
  const ready = await cat.prepare({ id: 'u3', title: 'Hip hop', genres: ['hip-hop'], estimated: true });
  assert.equal(calls, 0);
  assert.equal(ready.bpm, 126);
  assert.equal(api.calls.filter((c) => c[0] === 'PUT').length, 0);
});

test('localCatalog: prepare maps analysis failures to UNPLAYABLE', async () => {
  const api = fakeApi();
  const cat = createLocalCatalog({ api, analyzer: { analyze: async () => { throw new Error('decode failed'); } } });
  await assert.rejects(cat.prepare({ id: 'u1', title: 'Broken' }), (err) => err.code === 'UNPLAYABLE' && /decode failed/.test(err.message));
  await assert.rejects(createLocalCatalog({ api, analyzer: { analyze: async () => ({ duration: 0 }) } }).prepare({ id: 'u2' }), { code: 'UNPLAYABLE' });
  await assert.rejects(cat.prepare({}), { code: 'UNPLAYABLE' });
});

test('localCatalog: a failed analysis cache write does not make the track unplayable', async () => {
  const api = fakeApi();
  api.put = async () => {
    throw new Error('disk full');
  };
  const logs = [];
  const cat = createLocalCatalog({ api, analyzer: { analyze: async () => ANALYSIS }, log: (l, m) => logs.push([l, m]) });
  const ready = await cat.prepare({ id: 'u1', title: 'x' });
  assert.equal(ready.estimated, false);
  assert.match(logs[0][1], /disk full/);
});
