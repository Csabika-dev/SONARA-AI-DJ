import test from 'node:test';
import assert from 'node:assert/strict';
import { createYouTubeCatalog, buildQueries, genresInText } from '../src/providers/youtubeCatalog.js';
import { estimateFromGenres } from '../src/engine/moods.js';

function fakeApi(resultsByQuery, { fail = [] } = {}) {
  const calls = [];
  return {
    calls,
    async get(path) {
      calls.push(path);
      const url = new URL(path, 'http://x');
      const q = url.searchParams.get('q');
      if (fail.includes(q)) throw new Error(`search failed for ${q}`);
      return resultsByQuery[q] || [];
    },
  };
}

const song = (id, title, extra = {}) => ({ id, title, artist: `Artist ${id}`, album: '', duration: 240, artwork: `https://i.ytimg.com/${id}.jpg`, popularity: 0.6, ...extra });

test('buildQueries: target genres first, then journey queries, de-duplicated and capped', () => {
  const journey = { searchQueries: ['Deep House', 'late night melodic techno', 'Bicep'] };
  const q = buildQueries({ genres: ['deep house', 'house'] }, journey, { max: 3 });
  assert.deepEqual(q.map((x) => x.text), ['deep house', 'house', 'late night melodic techno']);
  assert.deepEqual(q[0].genres, ['deep house']);
  assert.deepEqual(q[2].genres, ['melodic techno'], 'genres named in a journey query tag its results');

  const rotated = buildQueries({ genres: ['techno'] }, journey, { max: 3, offset: 1 });
  assert.deepEqual(rotated.map((x) => x.text), ['techno', 'late night melodic techno', 'Bicep']);
  assert.deepEqual(rotated[2].genres, ['techno'], 'queries without a known genre inherit the target genres');

  assert.deepEqual(buildQueries({}, null), []);
});

test('genresInText: longest genre wins and common spellings are understood', () => {
  assert.deepEqual(genresInText('Best Melodic Techno 2024'), ['melodic techno']);
  assert.deepEqual(genresInText('chill lofi hip hop beats'), ['hip-hop', 'lo-fi']);
  assert.deepEqual(genresInText('RnB slow jams'), ['r&b']);
  assert.deepEqual(genresInText('Bicep - Glue'), []);
});

test('youtubeCatalog: discover searches, tags genres and estimates attributes', async () => {
  const api = fakeApi({
    'deep house': [song('v1', 'Sunset'), song('v2', 'Night Drive')],
    'late night melodic techno': [song('v3', 'Afterglow'), song('v2', 'Night Drive')],
  });
  const cat = createYouTubeCatalog({ api });
  assert.equal(cat.id, 'youtube');
  assert.deepEqual(cat.capabilities, { tempo: false, eq: false, fx: false });

  const tracks = await cat.discover({ genres: ['deep house'], bpm: [118, 124] }, { journey: { searchQueries: ['late night melodic techno'] }, limit: 40 });
  assert.match(api.calls[0], /^\/api\/yt\/search\?q=deep%20house&limit=\d+$/);
  assert.equal(api.calls.length, 2);
  assert.deepEqual(tracks.map((t) => t.id), ['v1', 'v3', 'v2']);

  const v1 = tracks[0];
  const est = estimateFromGenres(['deep house']);
  assert.equal(v1.provider, 'youtube');
  assert.equal(v1.videoId, 'v1');
  assert.deepEqual(v1.genres, ['deep house']);
  assert.equal(v1.bpm, est.bpm);
  assert.equal(v1.energy, est.energy);
  assert.equal(v1.danceability, est.danceability);
  assert.equal(v1.estimated, true);
  assert.equal(v1.key, null);
  assert.equal(v1.structure, null);
  assert.equal(v1.popularity, 0.6);

  const v2 = tracks.find((t) => t.id === 'v2');
  assert.deepEqual(v2.genres, ['deep house', 'melodic techno'], 'duplicates merge their tags');
  assert.equal(v2.bpm, estimateFromGenres(['deep house', 'melodic techno']).bpm);
});

test('youtubeCatalog: exclude, limit, song-length filter and genre from the title', async () => {
  const api = fakeApi({
    techno: [song('a', 'Track A'), song('b', 'Track B'), song('mix', '3 hour techno mix', { duration: 10800 }), song('c', 'Acid (Hard Techno Edit)')],
  });
  const cat = createYouTubeCatalog({ api });
  const tracks = await cat.discover({ genres: ['techno'] }, { exclude: new Set(['a']), limit: 2 });
  assert.deepEqual(tracks.map((t) => t.id), ['b', 'c']);
  assert.deepEqual(tracks[1].genres, ['techno', 'hard techno']);
});

test('youtubeCatalog: partial failures are tolerated, total failure rejects', async () => {
  const api = fakeApi({ house: [song('h', 'House one')] }, { fail: ['techno'] });
  const logs = [];
  const cat = createYouTubeCatalog({ api, log: (l, m) => logs.push(m) });
  const tracks = await cat.discover({ genres: ['techno', 'house'] }, {});
  assert.deepEqual(tracks.map((t) => t.id), ['h']);
  assert.match(logs[0], /techno/);

  const dead = createYouTubeCatalog({ api: fakeApi({}, { fail: ['techno'] }) });
  await assert.rejects(dead.discover({ genres: ['techno'] }, {}), /search failed/);
});

test('youtubeCatalog: prepare returns the track with estimates; missing id is UNPLAYABLE', async () => {
  const cat = createYouTubeCatalog({ api: fakeApi({}) });
  const t = await cat.prepare({ id: 'v9', title: 'X', genres: ['trance'] });
  assert.equal(t.bpm, estimateFromGenres(['trance']).bpm);
  assert.equal(t.videoId, 'v9');
  assert.equal(t.estimated, true);
  await assert.rejects(cat.prepare({ title: 'no id' }), { code: 'UNPLAYABLE' });
  await assert.rejects(cat.prepare({ id: 'v1', unplayable: true }), { code: 'UNPLAYABLE' });
});
