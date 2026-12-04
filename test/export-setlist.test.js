// src/export/setlist.js: tracklist text, .m3u8, .json, YouTube watch_videos links and YT Music request bodies.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  formatStamp, formatLine, normalizeSetlist, toText, toM3u8, toJson, youtubeVideoIds, watchVideosLinks,
  setlistFilename, setTitle, ytmCreatePlaylistBody, ytmAddVideosBody, ytmDescription, isVideoId, videoIdOf,
  WATCH_VIDEOS_MAX, YTM_CREATE_MAX, SETLIST_FORMAT,
} from '../src/export/setlist.js';

const STARTED = new Date(2026, 11, 4, 21, 30, 0).getTime(); // local time: filenames/titles use the local clock

const sample = () => ({
  startedAt: STARTED,
  running: false,
  provider: 'local',
  mood: { id: 'club', label: 'Club' },
  journey: 'Club night',
  elapsed: 900,
  tracks: [
    { id: 'aaaaaaaaaaaaaaaa', provider: 'local', title: 'Strobe', artist: 'deadmau5', bpm: 126.4, key: '8A', energy: 0.7, duration: 600.4, at: 0, transition: 'blend' },
    { id: 'bbbbbbbbbbbbbbbb', provider: 'local', title: 'Glue', artist: 'Bicep', bpm: 124, key: '9A', duration: 270, at: 312.4, transition: 'bassSwap' },
    { id: 'dQw4w9WgXcQ', provider: 'youtube', title: 'Never\nGonna', artist: 'Rick', at: 3725, transition: 'echoOut' },
  ],
});

describe('formatting', () => {
  test('timestamps', () => {
    assert.equal(formatStamp(0), '00:00');
    assert.equal(formatStamp(5.9), '00:05');
    assert.equal(formatStamp(312.6), '05:12');
    assert.equal(formatStamp(3725), '1:02:05');
    assert.equal(formatStamp(-3), '00:00');
    assert.equal(formatStamp(NaN), '00:00');
  });

  test('one line per track: "01. Artist - Title (126 BPM, 8A) 00:00", then how it was mixed in', () => {
    const set = normalizeSetlist(sample());
    assert.equal(formatLine(set.tracks[0]), '01. deadmau5 - Strobe (126 BPM, 8A) 00:00');
    assert.equal(formatLine(set.tracks[1]), '02. Bicep - Glue (124 BPM, 9A) 05:12 [Bass swap]');
    assert.equal(formatLine(set.tracks[2]), '03. Rick - Never Gonna 1:02:05 [Echo out]', 'no meta, control characters flattened');
    assert.equal(formatLine(set.tracks[1], { transitions: false }), '02. Bicep - Glue (124 BPM, 9A) 05:12');
    assert.equal(formatLine({ ...set.tracks[0], n: 7 }, { width: 3 }), '007. deadmau5 - Strobe (126 BPM, 8A) 00:00');
  });

  test('normalize: the first track has no transition, played = time until the next one', () => {
    const set = normalizeSetlist(sample());
    assert.equal(set.tracks[0].transition, null);
    assert.deepEqual(set.tracks.map((t) => t.played), [312, 3413, null], 'the last one has no end before elapsed');
    assert.deepEqual(set.tracks.map((t) => t.n), [1, 2, 3]);
    assert.equal(set.tracks[2].videoId, 'dQw4w9WgXcQ');
    assert.equal(set.tracks[0].videoId, null);
    assert.deepEqual(normalizeSetlist(null).tracks, []);
    assert.deepEqual(normalizeSetlist({ tracks: [null, 4, { title: '' }] }).tracks.map((t) => `${t.artist}|${t.title}`), ['Unknown artist|Unknown title']);
  });

  test('normalize: times are shifted so the first track starts at 00:00 (YouTube chapters need it)', () => {
    const set = normalizeSetlist({
      elapsed: 406,
      tracks: [{ title: 'A', artist: 'X', at: 6 }, { title: 'B', artist: 'Y', at: 206 }],
    });
    assert.deepEqual(set.tracks.map((t) => t.at), [0, 200]);
    assert.equal(set.elapsed, 400);
    assert.deepEqual(set.tracks.map((t) => t.played), [200, 200]);
    assert.match(toText(set), /^01\. X - A 00:00$/m);
  });

  test('text export with a title line', () => {
    const text = toText(sample());
    const lines = text.trimEnd().split('\n');
    assert.equal(lines[0], 'SONARA set · Club · 4 Dec 2026');
    assert.equal(lines[1], '');
    assert.equal(lines[2], '01. deadmau5 - Strobe (126 BPM, 8A) 00:00');
    assert.equal(lines.length, 5);
    assert.ok(text.endsWith('\n'));
    assert.equal(toText(sample(), { header: false }).split('\n')[0], '01. deadmau5 - Strobe (126 BPM, 8A) 00:00');
  });

  test('titles: custom moods use the vibe text, a given title wins', () => {
    assert.equal(setTitle({ startedAt: STARTED, mood: { id: 'custom', label: 'x', text: 'sunset melodic' } }), 'SONARA set · sunset melodic · 4 Dec 2026');
    assert.equal(setTitle({ title: 'My set' }), 'My set');
    assert.equal(setTitle({}), 'SONARA set');
  });

  test('tracks numbered with as many digits as needed', () => {
    const many = { tracks: Array.from({ length: 120 }, (_, i) => ({ title: `T${i}`, artist: 'A', at: i * 60 })) };
    const lines = toText(many, { header: false }).trimEnd().split('\n');
    assert.match(lines[0], /^001\. A - T0 00:00$/);
    assert.match(lines[119], /^120\. A - T119 1:59:00$/);
  });
});

describe('files', () => {
  test('.m3u8: local paths from the server, YouTube watch URLs, missing files left out', () => {
    const m3u = toM3u8(sample(), { locations: { aaaaaaaaaaaaaaaa: 'D:\\Music\\Strobe.flac' } });
    assert.equal(m3u.count, 2);
    assert.equal(m3u.skipped, 1);
    assert.equal(m3u.text, [
      '#EXTM3U',
      '#PLAYLIST:SONARA set · Club · 4 Dec 2026',
      '#EXTINF:600,deadmau5 - Strobe',
      'D:\\Music\\Strobe.flac',
      '#EXTINF:-1,Rick - Never Gonna',
      'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
      '',
    ].join('\n'));
    const viaMap = toM3u8(sample(), { locations: new Map([['bbbbbbbbbbbbbbbb', '/music/glue.mp3']]) });
    assert.match(viaMap.text, /#EXTINF:270,Bicep - Glue\n\/music\/glue\.mp3\n/);
  });

  test('.json: a stable, documented shape that reads back', () => {
    const j = toJson(sample());
    assert.equal(j.format, SETLIST_FORMAT);
    assert.equal(j.version, 1);
    assert.equal(j.title, 'SONARA set · Club · 4 Dec 2026');
    assert.equal(j.startedAt, new Date(STARTED).toISOString());
    assert.equal(j.durationS, 900);
    assert.deepEqual(j.tracks[1], {
      n: 2, at: 312, stamp: '05:12', played: 3413, transition: 'bassSwap', artist: 'Bicep', title: 'Glue', album: null,
      bpm: 124, key: '9A', energy: null, estimated: false, duration: 270, provider: 'local', id: 'bbbbbbbbbbbbbbbb', videoId: null,
    });
    const back = normalizeSetlist(JSON.parse(JSON.stringify(j)));
    assert.equal(back.startedAt, STARTED);
    assert.equal(back.elapsed, 900);
    assert.equal(toText(back), toText(j));
  });

  test('download names are safe', () => {
    assert.equal(setlistFilename(sample(), 'm3u8'), 'sonara-set-2026-12-04-2130.m3u8');
    assert.equal(setlistFilename({}, '../x'), 'sonara-set.x');
    assert.equal(setlistFilename({}, ''), 'sonara-set.txt');
  });
});

describe('YouTube', () => {
  test('video ids: only valid ids, in order, replays once', () => {
    assert.equal(isVideoId('dQw4w9WgXcQ'), true);
    assert.equal(isVideoId('dQw4w9WgXc'), false);
    assert.equal(videoIdOf({ provider: 'local', id: 'dQw4w9WgXcQ' }), null, 'a local id that looks like one is not');
    assert.equal(videoIdOf({ provider: 'youtube-music', id: 'x', videoId: '9bZkp7q19f0' }), '9bZkp7q19f0');
    const set = { tracks: [
      { provider: 'youtube', id: 'dQw4w9WgXcQ' }, { provider: 'local', id: 'aaaaaaaaaaaaaaaa' },
      { provider: 'youtube', id: '9bZkp7q19f0' }, { provider: 'youtube', id: 'dQw4w9WgXcQ' }, { provider: 'youtube', id: 'bad' },
    ] };
    assert.deepEqual(youtubeVideoIds(set), ['dQw4w9WgXcQ', '9bZkp7q19f0']);
  });

  test('watch_videos links: one per 50 videos', () => {
    assert.deepEqual(watchVideosLinks([]), []);
    const one = watchVideosLinks(['dQw4w9WgXcQ', '9bZkp7q19f0', 'nope']);
    assert.deepEqual(one, [{ url: 'https://www.youtube.com/watch_videos?video_ids=dQw4w9WgXcQ,9bZkp7q19f0', from: 1, to: 2, count: 2 }]);
    const ids = Array.from({ length: 120 }, (_, i) => `vid${String(i).padStart(8, '0')}`);
    const links = watchVideosLinks(ids);
    assert.equal(WATCH_VIDEOS_MAX, 50);
    assert.deepEqual(links.map((l) => [l.from, l.to, l.count]), [[1, 50, 50], [51, 100, 50], [101, 120, 20]]);
    assert.equal(links[2].url.split('=')[1].split(',').length, 20);
    assert.equal(watchVideosLinks(ids, { max: 500 })[0].count, 50, 'never more than 50 per link');
  });

  test('playlist/create body: always PRIVATE, clean title and description, ≤ 100 ids', () => {
    const ids = Array.from({ length: 130 }, (_, i) => `vid${String(i).padStart(8, '0')}`);
    const body = ytmCreatePlaylistBody({ title: '  <b>My</b> set\n', description: 'a <script> b', videoIds: ['bad', ...ids] });
    assert.deepEqual(Object.keys(body), ['title', 'description', 'privacyStatus', 'videoIds']);
    assert.equal(body.privacyStatus, 'PRIVATE');
    assert.equal(body.title, 'bMy/b set');
    assert.equal(body.description, 'a script b');
    assert.equal(body.videoIds.length, YTM_CREATE_MAX);
    assert.equal(body.videoIds[0], ids[0]);
    assert.equal(ytmCreatePlaylistBody({ title: 'x'.repeat(400) }).title.length, 150);
    assert.equal(ytmCreatePlaylistBody({}).title, 'SONARA set');
    assert.equal('videoIds' in ytmCreatePlaylistBody({ title: 't' }), false);
  });

  test('edit_playlist body adds videos in order', () => {
    assert.deepEqual(ytmAddVideosBody('VLPLabc', ['dQw4w9WgXcQ', 'bad', '9bZkp7q19f0']), {
      playlistId: 'PLabc',
      actions: [{ action: 'ACTION_ADD_VIDEO', addedVideoId: 'dQw4w9WgXcQ' }, { action: 'ACTION_ADD_VIDEO', addedVideoId: '9bZkp7q19f0' }],
    });
  });

  test('description: the tracklist, no angle brackets, ≤ 5000 characters', () => {
    const d = ytmDescription(sample());
    assert.match(d, /^Mixed by SONARA/);
    assert.match(d, /02\. Bicep - Glue \(124 BPM, 9A\) 05:12 \[Bass swap\]/);
    const long = ytmDescription({ tracks: Array.from({ length: 400 }, (_, i) => ({ title: `<Title ${i}>`, artist: 'Artist name here', at: i })) });
    assert.equal(long.length, 5000);
    assert.ok(!/[<>]/.test(long));
  });
});
