import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { createServer } from '../server/index.js';
import {
  cleanTitle, createYouTubeSearch, parseClock, parseCount, parseDataApiVideo, parseIsoDuration,
  parseMusicSearch, pickArtwork, popularityFromCount,
} from '../server/youtube.js';

const fixture = async (name) => JSON.parse(await readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

/** A fetch fake that records calls and answers from a handler. */
function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const { status = 200, body } = await handler(String(url), init);
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  fn.calls = calls;
  return fn;
}

describe('YouTube Music web search parser', () => {
  test('parses a real search response (songs filter)', async () => {
    const results = parseMusicSearch(await fixture('yt-search.json'));
    assert.ok(results.length >= 8);
    const [first] = results;
    assert.deepEqual(Object.keys(first).sort(), ['album', 'artist', 'artwork', 'duration', 'id', 'popularity', 'title']);
    assert.equal(first.id, 'JMYbg0icTEs');
    assert.equal(first.title, 'Sexy Magic');
    assert.equal(first.artist, 'CA7RIEL & Paco Amoroso, PinkPantheress, Fred again.. & Etienne De Crécy');
    assert.equal(first.album, 'Grand Theft Auto VI: The Album');
    assert.equal(first.duration, 196);
    assert.match(first.artwork, /^https:\/\/yt3\.googleusercontent\.com\/.+=w544-h544/);
    assert.equal(first.popularity, popularityFromCount(10e6));
    for (const r of results) {
      assert.match(r.id, /^[\w-]{11}$/);
      assert.ok(r.title && r.artist, JSON.stringify(r));
      assert.ok(r.duration >= 90 && r.duration <= 720);
      assert.ok(r.popularity >= 0 && r.popularity <= 1);
    }
    assert.equal(new Set(results.map((r) => r.id)).size, results.length);
  });

  test('drops DJ mixes longer than 12 minutes', async () => {
    const json = await fixture('yt-search-mixes.json');
    const results = parseMusicSearch(json);
    // The fixture holds 10 items, most of them hour-long mixes.
    assert.ok(results.length > 0 && results.length < 10);
    assert.ok(results.every((r) => r.duration <= 720));
    assert.ok(results.some((r) => r.title === 'Losing Control' && r.duration === 106));
  });

  test('handles the leading "Song" label and overlay video ids', () => {
    const runs = (texts) => ({ musicResponsiveListItemFlexColumnRenderer: { text: { runs: texts.map((text) => ({ text })) } } });
    const item = {
      musicResponsiveListItemRenderer: {
        flexColumns: [runs(['Strobe']), runs(['Song', ' • ', 'deadmau5', ' • ', 'For Lack of a Better Name', ' • ', '10:37'])],
        overlay: { musicItemThumbnailOverlayRenderer: { content: { musicPlayButtonRenderer: { playNavigationEndpoint: { watchEndpoint: { videoId: 'tKi9Z-f6qX4' } } } } } },
        thumbnail: { musicThumbnailRenderer: { thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/a.jpg', width: 60, height: 60 }, { url: 'https://i.ytimg.com/b.jpg', width: 120, height: 120 }] } } },
      },
    };
    const tooShort = structuredClone(item);
    tooShort.musicResponsiveListItemRenderer.flexColumns[1] = runs(['Intro', ' • ', 'A', ' • ', '0:45']);
    tooShort.musicResponsiveListItemRenderer.overlay.musicItemThumbnailOverlayRenderer.content.musicPlayButtonRenderer.playNavigationEndpoint.watchEndpoint.videoId = 'shortvideo1';
    const results = parseMusicSearch({ contents: [item, tooShort] });
    assert.deepEqual(results, [{
      id: 'tKi9Z-f6qX4', title: 'Strobe', artist: 'deadmau5', album: 'For Lack of a Better Name', duration: 637, artwork: 'https://i.ytimg.com/b.jpg', popularity: null,
    }]);
  });

  test('helpers', () => {
    assert.equal(parseClock('3:45'), 225);
    assert.equal(parseClock('1:02:03'), 3723);
    assert.equal(parseClock('USB'), null);
    assert.equal(parseIsoDuration('PT4M13S'), 253);
    assert.equal(parseIsoDuration('PT1H'), 3600);
    assert.equal(parseIsoDuration('nope'), null);
    assert.equal(parseCount('1.2M plays'), 1_200_000);
    assert.equal(parseCount('350K views'), 350_000);
    assert.equal(parseCount('12,345'), 12_345);
    assert.equal(popularityFromCount(1000), 0);
    assert.equal(popularityFromCount(1e9), 1);
    assert.equal(popularityFromCount(1e6), 0.5);
    assert.equal(popularityFromCount(0), null);
    assert.ok(popularityFromCount(2e6) > popularityFromCount(1e6));
    assert.equal(pickArtwork([]), null);
    assert.equal(cleanTitle('Bicep - Glue (Official Video)'), 'Bicep - Glue');
    assert.equal(cleanTitle('Rock &amp; Roll [Lyrics]'), 'Rock & Roll');
  });
});

describe('YouTube search service', () => {
  test('web search posts the WEB_REMIX request and caches results for an hour', async () => {
    const body = await fixture('yt-search.json');
    const fetchImpl = fakeFetch(() => ({ body }));
    let t = 0;
    const yt = createYouTubeSearch({ fetchImpl, now: () => t });
    assert.equal(yt.mode, 'music-web');
    const first = await yt.search('fred again', 5);
    assert.equal(first.length, 5);
    const call = fetchImpl.calls[0];
    assert.equal(call.url, 'https://music.youtube.com/youtubei/v1/search?prettyPrint=false');
    assert.equal(call.init.method, 'POST');
    const sent = JSON.parse(call.init.body);
    assert.deepEqual(sent.context.client, { clientName: 'WEB_REMIX', clientVersion: '1.20241127.01.00', hl: 'en', gl: 'US' });
    assert.equal(sent.params, 'EgWKAQIIAWoMEA4QChADEAQQCRAF');
    assert.equal(sent.query, 'fred again');

    await yt.search('Fred Again ', 5);
    assert.equal(fetchImpl.calls.length, 1, 'cached (case/whitespace-insensitive)');
    t = 60 * 60 * 1000 + 1;
    await yt.search('fred again', 5);
    assert.equal(fetchImpl.calls.length, 2, 'cache expired');
  });

  test('Data API v3: search.list then videos.list, filtered and ordered', async () => {
    const videos = {
      a1a1a1a1a1a: { duration: 'PT3M30S', views: '25000000', title: 'Bicep - Glue (Official Video)', channel: 'Bicep' },
      b2b2b2b2b2b: { duration: 'PT1H2M', views: '900000', title: 'Deep House Mix 2026', channel: 'Mixes' },
      c3c3c3c3c3c: { duration: 'PT5M1S', views: '3000', title: 'Apricots', channel: 'Bicep - Topic' },
      d4d4d4d4d4d: { duration: 'PT40S', views: '10', title: 'Intro', channel: 'Someone' },
    };
    const fetchImpl = fakeFetch((url) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/search')) {
        return { body: { items: Object.keys(videos).map((videoId) => ({ id: { kind: 'youtube#video', videoId } })) } };
      }
      const ids = u.searchParams.get('id').split(',');
      return {
        body: {
          items: ids.reverse().map((id) => ({
            id,
            snippet: { title: videos[id].title, channelTitle: videos[id].channel, thumbnails: { default: { url: `https://i.ytimg.com/vi/${id}/default.jpg`, width: 120, height: 90 }, high: { url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, width: 480, height: 360 } } },
            contentDetails: { duration: videos[id].duration },
            statistics: { viewCount: videos[id].views },
          })),
        },
      };
    });
    const yt = createYouTubeSearch({ fetchImpl, apiKey: 'test-key-123' });
    assert.equal(yt.mode, 'data-api');
    const results = await yt.search('bicep', 10);

    const searchUrl = new URL(fetchImpl.calls[0].url);
    assert.equal(searchUrl.origin + searchUrl.pathname, 'https://www.googleapis.com/youtube/v3/search');
    assert.equal(searchUrl.searchParams.get('type'), 'video');
    assert.equal(searchUrl.searchParams.get('videoCategoryId'), '10');
    assert.equal(searchUrl.searchParams.get('q'), 'bicep');
    assert.equal(searchUrl.searchParams.get('key'), 'test-key-123');
    const videosUrl = new URL(fetchImpl.calls[1].url);
    assert.equal(videosUrl.pathname, '/youtube/v3/videos');
    assert.equal(videosUrl.searchParams.get('part'), 'snippet,contentDetails,statistics');

    assert.deepEqual(results, [
      { id: 'a1a1a1a1a1a', title: 'Glue', artist: 'Bicep', album: '', duration: 210, artwork: 'https://i.ytimg.com/vi/a1a1a1a1a1a/hqdefault.jpg', popularity: popularityFromCount(25e6) },
      { id: 'c3c3c3c3c3c', title: 'Apricots', artist: 'Bicep', album: '', duration: 301, artwork: 'https://i.ytimg.com/vi/c3c3c3c3c3c/hqdefault.jpg', popularity: popularityFromCount(3000) },
    ]);
  });

  test('Data API errors do not leak the key', async () => {
    const fetchImpl = fakeFetch(() => ({ status: 403, body: { error: { message: 'quota' } } }));
    const yt = createYouTubeSearch({ fetchImpl, apiKey: 'secret-key-xyz' });
    await assert.rejects(yt.search('x'), (err) => {
      assert.ok(!err.message.includes('secret-key-xyz'));
      assert.equal(err.status, 403);
      return true;
    });
  });

  test('parseDataApiVideo prefers "Artist - Title" titles', () => {
    const r = parseDataApiVideo({ id: 'x', snippet: { title: 'Fisher - Losing It', channelTitle: 'Catch & Release' }, contentDetails: { duration: 'PT4M' }, statistics: {} });
    assert.equal(r.artist, 'Fisher');
    assert.equal(r.title, 'Losing It');
    assert.equal(r.popularity, null);
  });

  test('/api/yt/search route validates input and maps upstream failures to 502', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sonara-yt-'));
    let fail = false;
    const body = await fixture('yt-search.json');
    const fetchImpl = fakeFetch(() => (fail ? { status: 500, body: {} } : { body }));
    const app = await createServer({ port: 0, host: '127.0.0.1', dataDir: path.join(dir, 'data'), musicDir: dir, fetchImpl, youtubeApiKey: null, log: () => {} });
    try {
      await app.ready;
      const auth = { Authorization: `Bearer ${app.auth.hostToken}` };
      const ok = await fetch(`${app.url}/api/yt/search?q=fred%20again&limit=3`, { headers: auth });
      assert.equal(ok.status, 200);
      const list = await ok.json();
      assert.equal(list.length, 3);
      assert.equal(list[0].id, 'JMYbg0icTEs');
      assert.equal((await fetch(`${app.url}/api/yt/search?q=`, { headers: auth })).status, 400);
      assert.equal((await fetch(`${app.url}/api/yt/search?q=${'x'.repeat(201)}`, { headers: auth })).status, 400);
      fail = true;
      const bad = await fetch(`${app.url}/api/yt/search?q=something%20new`, { headers: auth });
      assert.equal(bad.status, 502);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('YouTube Music radio (desktop server)', () => {
  test('/api/yt/radio answers the seed radio from youtubei/v1/next, needs a token, validates the id, maps failures to 502', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'sonara-yt-radio-'));
    let fail = false;
    const body = await fixture('yt-radio.json');
    const fetchImpl = fakeFetch(() => (fail ? { status: 500, body: {} } : { body }));
    const app = await createServer({ port: 0, host: '127.0.0.1', dataDir: path.join(dir, 'data'), musicDir: dir, fetchImpl, youtubeApiKey: 'with-a-key-too', log: () => {} });
    try {
      await app.ready;
      const auth = { Authorization: `Bearer ${app.auth.hostToken}` };
      assert.equal((await fetch(`${app.url}/api/yt/radio?id=dQw4w9WgXcQ`)).status, 401);
      const ok = await fetch(`${app.url}/api/yt/radio?id=dQw4w9WgXcQ&limit=4`, { headers: auth });
      assert.equal(ok.status, 200);
      const list = await ok.json();
      assert.deepEqual(list.map((r) => r.id), ['dQw4w9WgXcQ', 'yPYZpwSpKmA', 'dCfYh10G1BA', 'znDgBy2mHbc']);
      const call = fetchImpl.calls.at(-1);
      assert.match(call.url, /youtubei\/v1\/next/, 'radio uses YouTube Music even with a Data API key');
      assert.equal(JSON.parse(call.init.body).playlistId, 'RDAMVMdQw4w9WgXcQ');
      assert.equal((await fetch(`${app.url}/api/yt/radio?id=bad`, { headers: auth })).status, 400);
      fail = true;
      assert.equal((await fetch(`${app.url}/api/yt/radio?id=yPYZpwSpKmA`, { headers: auth })).status, 502);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
