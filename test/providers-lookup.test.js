// catalog.lookup(refs): the tracks DJSession.enqueue resolves (docs/FREE-AI.md §3.4).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createLocalCatalog } from '../src/providers/localCatalog.js';
import { createYouTubeCatalog, lookupYouTube } from '../src/providers/youtubeCatalog.js';
import { createCaptureCatalog } from '../src/providers/captureCatalog.js';

function libraryApi() {
  const calls = [];
  return {
    calls,
    withToken: (p) => `${p}?token=t`,
    async get(path) {
      calls.push(path);
      if (path === '/api/library') {
        return { tracks: [
          { id: 'a1', title: 'One', artist: 'X', genres: ['techno'], duration: 240 },
          { id: 'a2', title: 'Two', artist: 'Y', genres: ['house'], duration: 300, bpm: 124 },
        ] };
      }
      throw new Error('404');
    },
  };
}

test('local lookup returns library tracks by id, in ref order, leaving unknown ids out', async () => {
  const api = libraryApi();
  const catalog = createLocalCatalog({ api, analyzer: null });
  const tracks = await catalog.lookup([{ id: 'a2' }, { id: 'zz' }, { id: 'a1' }]);
  assert.deepEqual(tracks.map((t) => t.id), ['a2', 'a1']);
  assert.equal(tracks[0].bpm, 124);
  assert.equal(tracks[1].estimated, true, 'unanalysed tracks carry genre estimates like discover');
  // The library is cached like discovery's.
  await catalog.lookup([{ id: 'a1' }]);
  assert.equal(api.calls.filter((p) => p === '/api/library').length, 1);
});

test('YouTube lookup builds tracks from video ids with title/artist and genre estimates', async () => {
  const tracks = await lookupYouTube([
    { id: 'dQw4w9WgXcQ', title: 'Deep House Sunset', artist: 'Someone' },
    { id: 'not a video id' },
    { id: 'abcdefghijk' },
  ]);
  assert.deepEqual(tracks.map((t) => t.id), ['dQw4w9WgXcQ', 'abcdefghijk']);
  const [first, second] = tracks;
  assert.equal(first.videoId, 'dQw4w9WgXcQ');
  assert.equal(first.provider, 'youtube');
  assert.equal(first.title, 'Deep House Sunset');
  assert.equal(first.artist, 'Someone');
  assert.deepEqual(first.genres, ['deep house']);
  assert.equal(first.estimated, true);
  assert.ok(Number.isFinite(first.bpm) && Number.isFinite(first.energy));
  assert.equal(second.title, 'Unknown title');
  const catalog = createYouTubeCatalog({ api: { get: async () => [] } });
  assert.equal(catalog.lookup, lookupYouTube);
  // prepare() accepts what lookup made.
  const prepared = await catalog.prepare(first);
  assert.equal(prepared.videoId, 'dQw4w9WgXcQ');
});

test('capture lookup goes through the YouTube catalog', async () => {
  const deck = { record: async () => new Float32Array(0) };
  const catalog = createCaptureCatalog({
    api: { get: async () => [] },
    bridge: { on: () => () => {} },
    performer: { claimPrelisten: () => ({}), idleDeck: () => 'B' },
    engine: { decks: { A: deck, B: deck } },
  });
  const tracks = await catalog.lookup([{ id: 'abcdefghijk', title: 'Melodic Techno Anthem', artist: 'Z' }]);
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].videoId, 'abcdefghijk');
  assert.deepEqual(tracks[0].genres, ['melodic techno']);
});
