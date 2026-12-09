// YouTube Music radio mode in the YouTube catalog: discover(target, { radio }) takes /api/yt/radio instead of genre
// searches, continues from recently played tracks, tags results like the search path and falls back to search.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createYouTubeCatalog, RADIO_ENOUGH } from '../src/providers/youtubeCatalog.js';
import { estimateFromGenres } from '../src/engine/moods.js';

const song = (id, title = `Song ${id}`, extra = {}) => ({ id, title, artist: `Artist ${id}`, album: '', duration: 240, artwork: null, popularity: 0.5, ...extra });
const vid = (n) => `vid${String(n).padStart(8, '0')}`; // 11-character video ids

function fakeApi({ radios = {}, searches = {}, failRadio = new Set() } = {}) {
  const calls = [];
  return {
    calls,
    async get(path) {
      calls.push(path);
      const url = new URL(path, 'http://x');
      if (url.pathname === '/api/yt/radio') {
        const id = url.searchParams.get('id');
        if (failRadio.has(id)) throw new Error('HTTP 502 (YouTube radio failed)');
        return radios[id] || [];
      }
      return searches[url.searchParams.get('q')] || [];
    },
  };
}

const SEED = vid(1);
const target = { genres: ['house'] };

test('radio discovery asks for the seed radio, not genre searches, and tags tracks like search results', async () => {
  const radioList = [song(SEED), ...Array.from({ length: 10 }, (_, i) => song(vid(i + 2), i === 0 ? 'Deep House Anthem' : undefined))];
  const api = fakeApi({ radios: { [SEED]: radioList } });
  const catalog = createYouTubeCatalog({ api });
  assert.equal(catalog.radio, true);
  const tracks = await catalog.discover(target, { exclude: new Set([SEED]), limit: 40, radio: { seed: { id: SEED, title: 'Seed' }, recent: [] } });
  assert.deepEqual(api.calls, [`/api/yt/radio?id=${SEED}&limit=50`]);
  assert.equal(tracks.length, 10, 'the excluded seed is left out');
  assert.deepEqual(tracks[0].genres, ['house', 'deep house'], 'target genres plus genres named in the title');
  const est = estimateFromGenres(['house']);
  assert.equal(tracks[1].bpm, est.bpm);
  assert.equal(tracks[1].provider, 'youtube');
  assert.equal(tracks[1].estimated, true);
  assert.equal(tracks[1].source.query, `radio:${SEED}`);
});

test('when the seed radio is used up, discovery continues from recently played tracks', async () => {
  const recent = vid(50);
  const api = fakeApi({ radios: {
    [SEED]: [song(SEED), song(vid(2))],
    [recent]: Array.from({ length: RADIO_ENOUGH + 2 }, (_, i) => song(vid(60 + i))),
  } });
  const catalog = createYouTubeCatalog({ api });
  const tracks = await catalog.discover(target, { exclude: new Set([SEED, vid(2)]), radio: { seed: { id: SEED }, recent: [recent, vid(51)] } });
  assert.deepEqual(api.calls.map((p) => new URL(p, 'http://x').searchParams.get('id')), [SEED, recent], 'stops once enough are found');
  assert.equal(tracks.length, RADIO_ENOUGH + 2);
  assert.ok(tracks.every((t) => t.id.startsWith('vid000000') && !['vid00000001', 'vid00000002'].includes(t.id)));
});

test('radio filters snippets, mixes and karaoke uploads like the search does', async () => {
  const api = fakeApi({ radios: { [SEED]: [
    song(vid(2)), song(vid(3), 'Intro', { duration: 30 }), song(vid(4), 'Hits (1 Hour Loop)'), song(vid(5), 'Mix', { duration: 3600 }),
  ] } });
  const tracks = await createYouTubeCatalog({ api }).discover(target, { radio: { seed: { id: SEED } } });
  assert.deepEqual(tracks.map((t) => t.id), [vid(2)]);
});

test('a failing or empty radio falls back to normal search discovery', async () => {
  const logs = [];
  const searches = { house: [song('searchhit01')] };
  const failing = createYouTubeCatalog({ api: fakeApi({ searches, failRadio: new Set([SEED]) }), log: (level, m) => logs.push([level, m]) });
  const a = await failing.discover(target, { radio: { seed: { id: SEED } } });
  assert.deepEqual(a.map((t) => t.id), ['searchhit01']);
  assert.ok(logs.some(([level, m]) => level === 'warn' && /radio failed/.test(m)));

  const emptyApi = fakeApi({ searches, radios: { [SEED]: [song(SEED)] } });
  const b = await createYouTubeCatalog({ api: emptyApi }).discover(target, { exclude: new Set([SEED]), radio: { seed: { id: SEED } } });
  assert.deepEqual(b.map((t) => t.id), ['searchhit01'], 'nothing new on the radio: search meanwhile');
});

test('without a radio option discovery is the genre search, and bad ids never reach the radio', async () => {
  const api = fakeApi({ searches: { house: [song('searchhit01')] } });
  const catalog = createYouTubeCatalog({ api });
  await catalog.discover(target, {});
  await catalog.discover(target, { radio: { seed: { id: '../etc' } } });
  assert.ok(api.calls.every((p) => p.startsWith('/api/yt/search')));
});
