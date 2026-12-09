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

// ---------------------------------------------------------------- YouTube Music radio ("up next" for a seed song)
// test/fixtures/yt-radio.json is a saved youtubei/v1/next answer for a RDAMVM<id> radio (the seed is the first row).
import { readFileSync } from 'node:fs';
import { parseMusicRadio, radioRequestBody } from '../src/standalone/youtubeSearch.js';
import { parseMusicRadio as serverParseRadio, radioRequestBody as serverRadioBody } from '../../server/youtube.js';

const RADIO = JSON.parse(readFileSync(new URL('../../test/fixtures/yt-radio.json', import.meta.url), 'utf8'));

test('the phone parses a YouTube Music radio like the desktop server', () => {
  const phone = parseMusicRadio(RADIO);
  assert.deepEqual(phone, serverParseRadio(RADIO));
  assert.deepEqual(serverRadioBody('dQw4w9WgXcQ'), radioRequestBody('dQw4w9WgXcQ'));
  assert.equal(phone[0].id, 'dQw4w9WgXcQ', 'the seed comes first');
  assert.equal(phone.length, 6);
  const first = phone[0];
  assert.equal(first.title, 'Never Gonna Give You Up');
  assert.equal(first.artist, 'Rick Astley');
  assert.equal(first.album, '', 'view and like counts are not an album');
  assert.equal(first.duration, 214);
  assert.ok(first.popularity > 0.9, 'views give a popularity');
  assert.match(first.artwork, /^https:\/\/i\.ytimg\.com\/vi\/dQw4w9WgXcQ\/hq720\.jpg/, 'the largest thumbnail');
  assert.deepEqual(phone.map((r) => r.id).slice(1, 3), ['yPYZpwSpKmA', 'dCfYh10G1BA']);
});

test('radio rows: songs keep their album, wrapper rows count once, unplayable and odd rows are dropped', () => {
  const row = (videoId, title, byline, length = '3:30') => ({ playlistPanelVideoRenderer: {
    videoId, title: { runs: [{ text: title }] }, lengthText: { runs: [{ text: length }] },
    longBylineText: { runs: byline.flatMap((s, i) => (i ? [{ text: ' • ' }, { text: s }] : [{ text: s }])) },
  } });
  const json = { contents: { playlistPanelRenderer: { contents: [
    row('aaaaaaaaaaa', 'Song A', ['Artist A', 'Album A', '2019']),
    { playlistPanelVideoWrapperRenderer: {
      primaryRenderer: row('bbbbbbbbbbb', 'Song B', ['Artist B', 'Album B']),
      counterpart: [{ counterpartRenderer: row('ccccccccccc', 'Song B (video)', ['Artist B', '1M views']) }],
    } },
    { playlistPanelVideoRenderer: { ...row('ddddddddddd', 'Gone', ['X']).playlistPanelVideoRenderer, unplayableText: { runs: [{ text: 'Unavailable' }] } } },
    row('eeeeeeeeeee', 'Too short', ['Y'], '0:40'),
    row('bad', 'Bad id', ['Z']),
    row('aaaaaaaaaaa', 'Song A again', ['Artist A']),
  ] } } };
  const out = parseMusicRadio(json);
  assert.deepEqual(out, serverParseRadio(json));
  assert.deepEqual(out.map((r) => [r.id, r.artist, r.album]), [['aaaaaaaaaaa', 'Artist A', 'Album A'], ['bbbbbbbbbbb', 'Artist B', 'Album B']]);
  assert.deepEqual(parseMusicRadio({}), []);
});

test('radio posts the RDAMVM playlist to the next endpoint once per seed and checks the id', async () => {
  const calls = [];
  const yt = createYouTubeSearch({
    fetchImpl: async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return { ok: true, status: 200, json: async () => RADIO };
    },
  });
  const first = await yt.radio('dQw4w9WgXcQ', 50);
  const again = await yt.radio('dQw4w9WgXcQ', 3);
  assert.equal(calls.length, 1, 'cached');
  assert.match(calls[0].url, /^https:\/\/music\.youtube\.com\/youtubei\/v1\/next/);
  assert.equal(calls[0].body.videoId, 'dQw4w9WgXcQ');
  assert.equal(calls[0].body.playlistId, 'RDAMVMdQw4w9WgXcQ');
  assert.equal(calls[0].body.context.client.clientName, 'WEB_REMIX');
  assert.equal(first.length, 6);
  assert.equal(again.length, 3);
  await assert.rejects(yt.radio('not-an-id'), /video id/);
  const failing = createYouTubeSearch({ fetchImpl: async () => ({ ok: false, status: 503 }) });
  await assert.rejects(failing.radio('dQw4w9WgXcQ'), /HTTP 503/);
});
