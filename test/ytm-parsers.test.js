import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  findFirst,
  findAll,
  textOf,
  parseDuration,
  parseSongItem,
  parsePanelItem,
  parseSearch,
  parseSearchPage,
  parseSearchContinuation,
  parsePlaylistPage,
  parsePlaylistContinuation,
  parseNext,
  parseNextContinuation,
  parseLibraryPlaylists,
} from '../extension-ytm/src/ytm/parsers.js';

const fixture = (name) => JSON.parse(readFileSync(new URL(`../extension-ytm/fixtures/${name}`, import.meta.url), 'utf8'));

test('parseDuration handles m:ss, h:mm:ss and junk', () => {
  assert.equal(parseDuration('4:01'), 241);
  assert.equal(parseDuration('1:02:03'), 3723);
  assert.equal(parseDuration(' 0:59 '), 59);
  assert.equal(parseDuration('1.8B views'), null);
  assert.equal(parseDuration(''), null);
  assert.equal(parseDuration(null), null);
});

test('textOf reads runs, simpleText and content', () => {
  assert.equal(textOf({ runs: [{ text: 'a' }, { text: 'b' }] }), 'ab');
  assert.equal(textOf({ simpleText: 'x' }), 'x');
  assert.equal(textOf({ content: 'y' }), 'y');
  assert.equal(textOf(null), '');
});

test('findFirst / findAll search depth-first in document order', () => {
  const o = { a: [{ k: 1 }, { b: { k: 2 } }], c: { k: 3 } };
  assert.equal(findFirst(o, 'k'), 1);
  assert.deepEqual(findAll(o, 'k'), [1, 2, 3]);
  assert.equal(findFirst(o, 'missing'), undefined);
});

test('parsePlaylistPage: header title/count, rows, continuation token', () => {
  const page = parsePlaylistPage(fixture('playlist.json'));
  assert.equal(page.count, 182);
  assert.ok(page.title.length > 0);
  assert.equal(page.items.length, 6);
  const first = page.items[0];
  assert.equal(first.videoId, 'fOT0BUpITw8');
  assert.equal(first.title, 'BELLAKEO');
  assert.deepEqual(first.artists.map((a) => a.name), ['Peso Pluma', 'Anitta']);
  assert.ok(first.artists[0].id.startsWith('UC'));
  assert.equal(first.duration, 235);
  assert.equal(first.videoType, 'OMV');
  assert.ok(first.thumbnail.startsWith('https://'));
  assert.ok(first.setVideoId);
  const atv = page.items.find((i) => i.videoId === 's6cdjJvGM2o');
  assert.equal(atv.album, 'La Diabla');
  assert.equal(atv.videoType, 'ATV');
  const three = page.items.find((i) => i.videoId === '8c7KOGxeY3w');
  assert.deepEqual(three.artists.map((a) => a.name), ['Becky G', 'Leonardo Aguilar', 'Ángela Aguilar']);
  assert.equal(typeof page.continuation, 'string');
  assert.ok(page.continuation.length > 20);
});

test('parsePlaylistPage: short playlist has no continuation', () => {
  const page = parsePlaylistPage(fixture('playlist-short.json'));
  assert.equal(page.count, 48);
  assert.equal(page.continuation, null);
  assert.equal(page.items[0].title, 'Shape of You');
  assert.equal(page.items[0].artists[0].name, 'Ed Sheeran');
});

test('parsePlaylistPage: editable header and legacy shelf continuation', () => {
  const json = {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { content: { sectionListRenderer: { contents: [{ musicEditablePlaylistDetailHeaderRenderer: { header: { musicResponsiveHeaderRenderer: { title: { runs: [{ text: 'Mine' }] }, secondSubtitle: { runs: [{ text: '1,204 tracks' }] } } } } }] } } } }],
        secondaryContents: { sectionListRenderer: { contents: [{ musicPlaylistShelfRenderer: { contents: fixture('playlist-short.json').contents.twoColumnBrowseResultsRenderer.secondaryContents.sectionListRenderer.contents[0].musicPlaylistShelfRenderer.contents, continuations: [{ nextContinuationData: { continuation: 'LEGACY' } }] } }] } },
      },
    },
  };
  const page = parsePlaylistPage(json);
  assert.equal(page.title, 'Mine');
  assert.equal(page.count, 1204);
  assert.equal(page.continuation, 'LEGACY');
});

test('parsePlaylistContinuation: appendContinuationItemsAction and legacy shape', () => {
  const page = parsePlaylistContinuation(fixture('playlist-cont.json'));
  assert.equal(page.items.length, 6);
  assert.equal(page.items[0].videoId, '1STyaZA7-BY');
  assert.equal(page.items[0].artists.length, 3);
  const legacy = parsePlaylistContinuation({ continuationContents: { musicPlaylistShelfContinuation: { contents: [{ musicResponsiveListItemRenderer: fixture('playlist-cont.json').onResponseReceivedActions[0].appendContinuationItemsAction.continuationItems[1].musicResponsiveListItemRenderer }], continuations: [{ nextContinuationData: { continuation: 'N2' } }] } } });
  assert.equal(legacy.items[0].videoId, 'Ke9A6XV2H38');
  assert.equal(legacy.continuation, 'N2');
  assert.deepEqual(parsePlaylistContinuation({}), { items: [], continuation: null });
});

test('parseSearch / parseSearchPage: songs shelf with artist, album, duration and continuation', () => {
  const json = fixture('search.json');
  const items = parseSearch(json);
  assert.equal(items.length, 6);
  const first = items[0];
  assert.equal(first.videoId, 'rcd4aROKcO4');
  assert.deepEqual(first.artists.map((a) => a.name), ['Deep Vocallo']);
  assert.ok(first.album.startsWith('Deep House Mix 2025'));
  assert.equal(first.duration, 29 * 60 + 19);
  assert.equal(first.videoType, 'ATV');
  const page = parseSearchPage(json);
  assert.equal(page.items.length, 6);
  assert.ok(page.continuation);
  const cont = parseSearchContinuation(fixture('search-cont.json'));
  assert.equal(cont.items.length, 6);
  assert.equal(cont.items[0].title, 'Will You Mary Me');
  assert.equal(cont.items[0].duration, 432);
  assert.ok(cont.continuation);
});

test('parseNext / parseNextContinuation: radio queue rows', () => {
  const page = parseNext(fixture('next.json'));
  assert.equal(page.items.length, 6);
  const first = page.items[0];
  assert.equal(first.videoId, 'dQw4w9WgXcQ');
  assert.equal(first.title, 'Never Gonna Give You Up');
  assert.deepEqual(first.artists.map((a) => a.name), ['Rick Astley']);
  assert.equal(first.duration, 214);
  assert.equal(first.videoType, 'OMV');
  assert.ok(page.continuation);
  const cont = parseNextContinuation(fixture('next-cont.json'));
  assert.equal(cont.items.length, 6);
  const multi = cont.items.find((i) => i.videoId === 'qeMFqkcPYcg');
  assert.deepEqual(multi.artists.map((a) => a.name), ['Eurythmics', 'Annie Lennox', 'Dave Stewart']);
  assert.ok(cont.continuation);
  assert.deepEqual(parseNext({}), { items: [], continuation: null });
});

test('parsePanelItem: wrapper renderer, album segment and unplayable rows', () => {
  const base = fixture('next.json');
  const raw = findAll(base, 'playlistPanelVideoRenderer')[0];
  const wrapped = parsePanelItem({ playlistPanelVideoWrapperRenderer: { primaryRenderer: { playlistPanelVideoRenderer: raw } } });
  assert.equal(wrapped.videoId, 'dQw4w9WgXcQ');
  const withAlbum = parsePanelItem({
    videoId: 'abcdefghijk',
    title: { runs: [{ text: 'Song' }] },
    longBylineText: { runs: [{ text: 'Artist', navigationEndpoint: { browseEndpoint: { browseId: 'UC1', browseEndpointContextSupportedConfigs: { browseEndpointContextMusicConfig: { pageType: 'MUSIC_PAGE_TYPE_ARTIST' } } } } }, { text: ' • ' }, { text: 'Album', navigationEndpoint: { browseEndpoint: { browseId: 'MPRE1', browseEndpointContextSupportedConfigs: { browseEndpointContextMusicConfig: { pageType: 'MUSIC_PAGE_TYPE_ALBUM' } } } } }, { text: ' • ' }, { text: '2019' }] },
    lengthText: { runs: [{ text: '3:00' }] },
  });
  assert.deepEqual(withAlbum.artists, [{ name: 'Artist', id: 'UC1' }]);
  assert.equal(withAlbum.album, 'Album');
  assert.equal(withAlbum.duration, 180);
  assert.equal(parsePanelItem({ videoId: 'abcdefghijk', title: { runs: [{ text: 'x' }] }, unplayableText: { runs: [{ text: 'Unavailable' }] } }), null);
  assert.equal(parsePanelItem({ videoId: 'bad', title: { runs: [{ text: 'x' }] } }), null);
});

test('parseSongItem: greyed-out, missing ids and unlinked artist names', () => {
  assert.equal(parseSongItem({ musicItemRendererDisplayPolicy: 'MUSIC_ITEM_RENDERER_DISPLAY_POLICY_GREY_OUT', playlistItemData: { videoId: 'abcdefghijk' } }), null);
  assert.equal(parseSongItem({ flexColumns: [] }), null);
  const item = parseSongItem({
    playlistItemData: { videoId: 'abcdefghijk' },
    flexColumns: [
      { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Title' }] } } },
      { musicResponsiveListItemFlexColumnRenderer: { text: { runs: [{ text: 'Song' }, { text: ' • ' }, { text: 'A, B & C' }, { text: ' • ' }, { text: '2:05' }] } } },
    ],
  });
  assert.deepEqual(item.artists.map((a) => a.name), ['A', 'B', 'C']);
  assert.equal(item.duration, 125);
  assert.equal(item.videoType, null);
});

test('parseLibraryPlaylists: VL items only, counts parsed, create-playlist skipped', () => {
  const list = parseLibraryPlaylists(fixture('library.json'));
  const ids = list.map((p) => p.id);
  assert.ok(ids.includes('LM'));
  assert.ok(ids.includes('RDCLAK5uy_n4fqxTQ9pFE7-cv4fo2I8UpndDN8feM1s'));
  assert.ok(!ids.some((id) => id.startsWith('VL')));
  assert.equal(list.length, 5);
  const p = list.find((x) => x.id === 'RDCLAK5uy_n4fqxTQ9pFE7-cv4fo2I8UpndDN8feM1s');
  assert.equal(p.title, 'Hits of 2026');
  assert.equal(p.count, 87);
  assert.ok(p.thumbnail.startsWith('https://'));
  const big = list.find((x) => x.count === 1204);
  assert.ok(big);
  const home = parseLibraryPlaylists(fixture('home.json'));
  assert.ok(home.length >= 5);
  assert.ok(home.every((x) => !('count' in x) || Number.isFinite(x.count)));
});
