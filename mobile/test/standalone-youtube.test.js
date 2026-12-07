// YouTube Music search on the phone (mobile/src/standalone/youtubeSearch.js) parses exactly like the desktop server
// (server/youtube.js). Offline: a synthetic search response, no network.
// Run: node --test mobile/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createYouTubeSearch, parseMusicSearch } from '../src/standalone/youtubeSearch.js';
import { parseMusicSearch as serverParse } from '../../server/youtube.js';

const run = (text) => ({ text });
function item(id, title, subtitle, plays) {
  return {
    musicResponsiveListItemRenderer: {
      playlistItemData: { videoId: id },
      flexColumns: [
        { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [run(title)] } } },
        { musicResponsiveListItemFlexColumnRenderer: { text: { runs: subtitle.flatMap((s, i) => (i ? [run(' • '), run(s)] : [run(s)])) } } },
        ...(plays ? [{ musicResponsiveListItemFlexColumnRenderer: { text: { runs: [run(plays)] } } }] : []),
      ],
      thumbnail: { musicThumbnailRenderer: { thumbnail: { thumbnails: [{ url: 'https://i.ytimg.test/a=w60-h60-l90-rj', width: 60, height: 60 }] } } },
    },
  };
}
const RESPONSE = {
  contents: {
    tabbedSearchResultsRenderer: {
      tabs: [{ shelf: [
        item('aaaaaaaaaaa', 'Song One', ['Song', 'Artist A', 'Album A', '4:05'], '1.2M plays'),
        item('bbbbbbbbbbb', 'Too Short', ['Song', 'Artist B', '0:45']),
        item('aaaaaaaaaaa', 'Song One (dup)', ['Song', 'Artist A', '4:05']),
        item('ccccccccccc', 'Song Three', ['Artist C', '6:30']),
      ] }],
    },
  },
};

test('the phone parses YouTube Music results like the desktop server', () => {
  const phone = parseMusicSearch(RESPONSE);
  assert.deepEqual(phone, serverParse(RESPONSE));
  assert.deepEqual(phone.map((r) => r.id), ['aaaaaaaaaaa', 'ccccccccccc']);
  assert.equal(phone[0].artist, 'Artist A');
  assert.equal(phone[0].duration, 245);
});

test('search posts to YouTube Music once per query and caches the answer', async () => {
  const calls = [];
  const search = createYouTubeSearch({
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => RESPONSE };
    },
  });
  const first = await search.search('deep house', 10);
  await search.search('Deep House', 10);
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/music\.youtube\.com\/youtubei\/v1\/search/);
  assert.equal(calls[0].body.query, 'deep house');
  assert.equal(first.length, 2);
  await assert.rejects(search.search('', 5), /1-200 characters/);
  const failing = createYouTubeSearch({ fetchImpl: async () => ({ ok: false, status: 429 }) });
  await assert.rejects(failing.search('x'), /HTTP 429/);
});
