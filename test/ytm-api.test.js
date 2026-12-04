import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createYtmApi, SONGS_PARAMS } from '../extension-ytm/src/ytm/api.js';

const fixture = (name) => JSON.parse(readFileSync(new URL(`../extension-ytm/fixtures/${name}`, import.meta.url), 'utf8'));

/** Fake InnerTube: `route(endpoint, body)` returns a response object (or throws). Records calls. */
function fakeInnertube(route, { loggedIn = false } = {}) {
  const calls = [];
  return {
    calls,
    config: () => ({ loggedIn }),
    async call(endpoint, body) {
      calls.push({ endpoint, body });
      return route(endpoint, body);
    },
  };
}

test('search uses the songs filter and follows continuations up to the limit', async () => {
  const it = fakeInnertube((ep, body) => (body.continuation ? fixture('search-cont.json') : fixture('search.json')));
  const api = createYtmApi({ innertube: it });
  const six = await api.search('deep house', { limit: 6 });
  assert.equal(six.length, 6);
  assert.equal(it.calls.length, 1);
  assert.deepEqual(it.calls[0], { endpoint: 'search', body: { query: 'deep house', params: SONGS_PARAMS } });
  const ten = await api.search('deep house', { limit: 10 });
  assert.equal(ten.length, 10);
  assert.equal(it.calls.length, 3);
  assert.ok(it.calls[2].body.continuation);
  assert.deepEqual(await api.search('   '), []);
});

test('playlist follows browse continuations and strips VL', async () => {
  const it = fakeInnertube((ep, body) => {
    assert.equal(ep, 'browse');
    if (body.browseId) return fixture('playlist.json');
    return fixture('playlist-cont.json');
  });
  const api = createYtmApi({ innertube: it });
  const res = await api.playlist('VLPLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI');
  assert.equal(it.calls[0].body.browseId, 'VLPLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI');
  assert.equal(res.items.length, 12);
  assert.equal(res.count, 182);
  assert.ok(res.title);
  assert.equal(new Set(res.items.map((i) => i.videoId)).size, 12);
  // Second continuation page (no token in it) ends the loop: 1 browse + 1 continuation call, then the
  // header count (182) > items triggers the `next` fallback.
  assert.ok(it.calls.some((c) => c.body.continuation));
});

test('playlist falls back to the watch queue when browse stops early', async () => {
  const short = fixture('playlist-short.json'); // count 48, 6 rows, no continuation
  const it = fakeInnertube((ep, body) => {
    if (ep === 'browse') return short;
    if (ep === 'next' && body.continuation) return fixture('next-cont.json');
    if (ep === 'next') return fixture('next.json');
    throw new Error('unexpected');
  });
  const api = createYtmApi({ innertube: it });
  const res = await api.playlist('PLnpAH72FmjfzNezZgqOCsYBoiqokZi7F0', { max: 500 });
  const nextCalls = it.calls.filter((c) => c.endpoint === 'next');
  assert.equal(nextCalls[0].body.playlistId, 'PLnpAH72FmjfzNezZgqOCsYBoiqokZi7F0');
  assert.ok(res.items.length > 6);
  assert.equal(new Set(res.items.map((i) => i.videoId)).size, res.items.length);
});

test('playlist: max caps the result, empty private playlists throw NOT_FOUND', async () => {
  const api = createYtmApi({ innertube: fakeInnertube((ep, body) => (body.browseId ? fixture('playlist.json') : fixture('playlist-cont.json'))) });
  assert.equal((await api.playlist('PL1xxxxxxxxx', { max: 4 })).items.length, 4);
  const empty = createYtmApi({ innertube: fakeInnertube(() => ({})) });
  await assert.rejects(empty.playlist('PLnothinghere'), (e) => e.code === 'NOT_FOUND');
  await assert.rejects(empty.playlist(''));
});

test('liked and libraryPlaylists need a signed-in user', async () => {
  const out = createYtmApi({ innertube: fakeInnertube(() => fixture('playlist-short.json')) });
  assert.equal(out.signedIn(), false);
  await assert.rejects(out.liked(), (e) => e.code === 'AUTH');
  await assert.rejects(out.libraryPlaylists(), (e) => e.code === 'AUTH');

  const it = fakeInnertube((ep, body) => (body.browseId === 'FEmusic_liked_playlists' ? fixture('library.json') : fixture('playlist-short.json')), { loggedIn: true });
  const api = createYtmApi({ innertube: it });
  assert.equal(api.signedIn(), true);
  const liked = await api.liked();
  assert.equal(liked.title, 'Liked songs');
  assert.equal(it.calls[0].body.browseId, 'VLLM');
  assert.ok(!it.calls.some((c) => c.endpoint === 'next'), 'no watch-queue fallback for LM');
  const lib = await api.libraryPlaylists();
  assert.ok(lib.length >= 3);
  assert.ok(!lib.some((p) => p.id === 'LM' || p.id === 'SE'));
  assert.ok(lib.every((p) => 'count' in p && 'title' in p && 'id' in p));

  const denied = createYtmApi({ innertube: fakeInnertube(() => { throw Object.assign(new Error('403'), { code: 'AUTH' }); }, { loggedIn: true }) });
  await assert.rejects(denied.liked(), (e) => e.code === 'AUTH');
});

test('radio asks for RDAMVM<id>, skips the seed, follows continuations', async () => {
  const it = fakeInnertube((ep, body) => (body.continuation ? fixture('next-cont.json') : fixture('next.json')));
  const api = createYtmApi({ innertube: it });
  const items = await api.radio('dQw4w9WgXcQ', { max: 9 });
  assert.equal(it.calls[0].endpoint, 'next');
  assert.equal(it.calls[0].body.playlistId, 'RDAMVMdQw4w9WgXcQ');
  assert.equal(it.calls[0].body.videoId, 'dQw4w9WgXcQ');
  assert.ok(!items.some((i) => i.videoId === 'dQw4w9WgXcQ'));
  assert.equal(items.length, 9);
  assert.equal(new Set(items.map((i) => i.videoId)).size, 9);
  assert.ok(it.calls[1].body.continuation);
  await assert.rejects(api.radio('nope'));
});

test('artistSongs keeps only songs credited to that artist (accent/case-insensitive)', async () => {
  const api = createYtmApi({ innertube: fakeInnertube(() => fixture('search.json')) });
  const songs = await api.artistSongs('deep vocallo');
  assert.equal(songs.length, 1);
  assert.equal(songs[0].videoId, 'rcd4aROKcO4');
  assert.deepEqual(await api.artistSongs('Nobody Here'), []);
  assert.deepEqual(await api.artistSongs(''), []);
});
