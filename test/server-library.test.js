import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createServer } from '../server/index.js';
import { parseRange } from '../server/api.js';
import { validateAnalysis } from '../server/analysis-store.js';
import { folderGenre, metadataFromPath, normalizeKey, trackId } from '../server/library.js';
import { mp3Duration, parseFlac, parseGenres, parseId3, wavDuration } from '../server/tags.js';

const quiet = () => {};

// ---------------------------------------------------------------- synthetic tag builders

const syncsafeBytes = (n) => Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);

function frame(version, id, data) {
  const header = Buffer.alloc(10);
  header.write(id, 0, 'latin1');
  if (version === 4) syncsafeBytes(data.length).copy(header, 4);
  else header.writeUInt32BE(data.length, 4);
  return Buffer.concat([header, data]);
}

function textData(text, encoding = 0) {
  if (encoding === 1) return Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  if (encoding === 3) return Buffer.concat([Buffer.from([3]), Buffer.from(text, 'utf8')]);
  return Buffer.concat([Buffer.from([0]), Buffer.from(text, 'latin1')]);
}

function apicData(mime, pictureType, description, image) {
  return Buffer.concat([Buffer.from([0]), Buffer.from(`${mime}\0`, 'latin1'), Buffer.from([pictureType]), Buffer.from(`${description}\0`, 'latin1'), image]);
}

function id3Tag(version, frames, padding = 64) {
  const body = Buffer.concat([...frames, Buffer.alloc(padding)]);
  return Buffer.concat([Buffer.from('ID3', 'latin1'), Buffer.from([version, 0, 0]), syncsafeBytes(body.length), body]);
}

/** A CBR MPEG-1 layer III frame header (128 kbps, 44.1 kHz, stereo) followed by silence. */
function mp3Audio(frames = 40) {
  const frameLen = Math.floor((144 * 128000) / 44100); // 417 bytes
  const one = Buffer.alloc(frameLen);
  one.set([0xff, 0xfb, 0x90, 0x00]);
  return Buffer.concat(Array.from({ length: frames }, () => one));
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 0xff, 0xd9]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9]);

describe('tag parsing', () => {
  test('ID3v2.3 text frames, UTF-16 artist, genre refs and APIC front cover', () => {
    const tag = id3Tag(3, [
      frame(3, 'TIT2', textData('Strobe')),
      frame(3, 'TPE1', textData('deadmau5 ✓', 1)),
      frame(3, 'TALB', textData('For Lack of a Better Name')),
      frame(3, 'TCON', textData('(35)Progressive House')),
      frame(3, 'TBPM', textData('128')),
      frame(3, 'TKEY', textData('Bbm')),
      frame(3, 'APIC', apicData('image/png', 0, 'other', PNG)),
      frame(3, 'APIC', apicData('image/jpeg', 3, 'cover', JPEG)),
    ]);
    const meta = parseId3(tag);
    assert.equal(meta.title, 'Strobe');
    assert.equal(meta.artist, 'deadmau5 ✓');
    assert.equal(meta.album, 'For Lack of a Better Name');
    assert.deepEqual(meta.genres, ['house', 'progressive house']);
    assert.equal(meta.bpm, 128);
    assert.equal(meta.key, 'Bbm');
    assert.equal(meta.picture.mime, 'image/jpeg');
    assert.deepEqual(meta.picture.data, JPEG);
  });

  test('ID3v2.4 syncsafe frame sizes, UTF-8 and multi-value genres', () => {
    const longTitle = 'x'.repeat(200); // > 127 bytes: syncsafe size differs from plain size
    const tag = id3Tag(4, [
      frame(4, 'TIT2', textData(longTitle, 3)),
      frame(4, 'TPE1', textData('Röyksopp', 3)),
      frame(4, 'TCON', textData('Techno\0Melodic Techno', 3)),
      frame(4, 'APIC', apicData('image/jpeg', 3, '', JPEG)),
    ]);
    const meta = parseId3(tag);
    assert.equal(meta.title, longTitle);
    assert.equal(meta.artist, 'Röyksopp');
    assert.deepEqual(meta.genres, ['techno', 'melodic techno']);
    assert.deepEqual(meta.picture.data, JPEG);
  });

  test('ID3v2.2 three-letter frames and PIC', () => {
    const f22 = (id, data) => {
      const h = Buffer.alloc(6);
      h.write(id, 0, 'latin1');
      h.writeUIntBE(data.length, 3, 3);
      return Buffer.concat([h, data]);
    };
    const pic = Buffer.concat([Buffer.from([0]), Buffer.from('PNG', 'latin1'), Buffer.from([3]), Buffer.from('\0'), PNG]);
    const tag = id3Tag(2, [f22('TT2', textData('Old School')), f22('TP1', textData('Someone')), f22('PIC', pic)]);
    const meta = parseId3(tag);
    assert.equal(meta.title, 'Old School');
    assert.equal(meta.artist, 'Someone');
    assert.equal(meta.picture.mime, 'image/png');
    assert.deepEqual(meta.picture.data, PNG);
  });

  test('non-ID3 data and genre expansion', () => {
    assert.equal(parseId3(Buffer.from('not a tag at all')), null);
    assert.deepEqual(parseGenres(['(18)']), ['techno']);
    assert.deepEqual(parseGenres(['17']), ['rock']);
    assert.deepEqual(parseGenres(['Deep House; Tech House']), ['deep house', 'tech house']);
  });

  test('FLAC STREAMINFO duration and Vorbis comments', () => {
    const streamInfo = Buffer.alloc(34);
    // 44100 Hz (20 bits) | 2 ch | 16 bit | 44100*180 total samples (36 bits)
    const rate = 44100;
    const total = rate * 180;
    streamInfo[10] = rate >> 12;
    streamInfo[11] = (rate >> 4) & 0xff;
    streamInfo[12] = ((rate & 0x0f) << 4) | (1 << 1);
    streamInfo[13] = 0xf0 | Math.floor(total / 2 ** 32);
    streamInfo.writeUInt32BE(total % 2 ** 32, 14);
    const comments = ['TITLE=Midnight City', 'ARTIST=M83', 'GENRE=Synthwave', 'BPM=105', 'INITIALKEY=11B'];
    const vendor = Buffer.from('test');
    const parts = [Buffer.alloc(4), vendor, Buffer.alloc(4)];
    parts[0].writeUInt32LE(vendor.length);
    parts[2].writeUInt32LE(comments.length);
    for (const c of comments) {
      const b = Buffer.from(c);
      const len = Buffer.alloc(4);
      len.writeUInt32LE(b.length);
      parts.push(len, b);
    }
    const vorbis = Buffer.concat(parts);
    const block = (type, data, last) => Buffer.concat([Buffer.from([(last ? 0x80 : 0) | type, data.length >> 16, (data.length >> 8) & 0xff, data.length & 0xff]), data]);
    const flac = Buffer.concat([Buffer.from('fLaC'), block(0, streamInfo, false), block(4, vorbis, true)]);
    const meta = parseFlac(flac);
    assert.equal(meta.title, 'Midnight City');
    assert.equal(meta.artist, 'M83');
    assert.deepEqual(meta.genres, ['synthwave']);
    assert.equal(meta.bpm, 105);
    assert.equal(meta.key, '11B');
    assert.equal(meta.duration, 180);
  });

  test('MP3 CBR duration and WAV duration', () => {
    const audio = mp3Audio(100);
    const expected = (audio.length * 8) / 128000;
    assert.ok(Math.abs(mp3Duration(audio, 0, audio.length) - expected) < 1e-9);

    const wav = Buffer.alloc(44);
    wav.write('RIFF', 0, 'latin1');
    wav.write('WAVE', 8, 'latin1');
    wav.write('fmt ', 12, 'latin1');
    wav.writeUInt32LE(16, 16);
    wav.writeUInt32LE(176400, 28); // byte rate: 44.1 kHz stereo 16-bit
    wav.write('data', 36, 'latin1');
    wav.writeUInt32LE(176400 * 3, 40);
    assert.equal(wavDuration(wav, 44 + 176400 * 3), 3);
  });

  test('keys, filename fallback and folder genres', () => {
    assert.equal(normalizeKey('Am'), '8A');
    assert.equal(normalizeKey('A minor'), '8A');
    assert.equal(normalizeKey('C major'), '8B');
    assert.equal(normalizeKey('Bbm'), '3A');
    assert.equal(normalizeKey('8a'), '8A');
    assert.equal(normalizeKey('nonsense'), null);

    assert.deepEqual(metadataFromPath('Daft Punk - One More Time.mp3'), { title: 'One More Time', artist: 'Daft Punk', album: null });
    assert.deepEqual(metadataFromPath(path.join('Techno', '03 - Spastik.mp3')), { title: 'Spastik', artist: null, album: null });
    assert.deepEqual(metadataFromPath(path.join('Bicep', 'Isles', '04_Apricots.flac')), { title: 'Apricots', artist: 'Bicep', album: 'Isles' });

    assert.deepEqual(folderGenre(path.join('Deep House', 'x.mp3'), { album: '', artist: 'A' }), ['deep house']);
    assert.deepEqual(folderGenre(path.join('Bicep', 'Isles', 'x.mp3'), { album: 'Isles', artist: 'Bicep' }), []);
    assert.deepEqual(folderGenre(path.join('Downloads', 'x.mp3'), { album: '', artist: '' }), []);
    assert.deepEqual(folderGenre('x.mp3', { album: '', artist: '' }), []);
  });

  test('range header parsing', () => {
    assert.deepEqual(parseRange('bytes=0-99', 1000), { start: 0, end: 99 });
    assert.deepEqual(parseRange('bytes=900-', 1000), { start: 900, end: 999 });
    assert.deepEqual(parseRange('bytes=-100', 1000), { start: 900, end: 999 });
    assert.deepEqual(parseRange('bytes=990-5000', 1000), { start: 990, end: 999 });
    assert.equal(parseRange('bytes=1000-', 1000), 'unsatisfiable');
    assert.equal(parseRange('bytes=5-2', 1000), 'unsatisfiable');
    assert.equal(parseRange('bytes=0-1,5-6', 1000), null);
    assert.equal(parseRange('items=0-1', 1000), null);
    assert.equal(parseRange(undefined, 1000), null);
  });

  test('analysis validation', () => {
    const good = {
      duration: 300, bpm: 124, bpmConfidence: 0.9, beatInterval: 0.4839, beatOffset: 0.12,
      key: { tonic: 'A', mode: 'minor', camelot: '8A', confidence: 0.7 }, energy: 0.7, danceability: 0.8,
      loudness: { rmsDb: -12, peakDb: -0.5, lufs: -9 },
      structure: { introEnd: 30, outroStart: 270, drops: [62], breakdowns: [{ start: 150, end: 180 }], phraseBeats: 32, sections: [{ start: 0, end: 30, energy: 0.4 }] },
      waveform: Array.from({ length: 200 }, (_, i) => i / 200),
      extra: 'dropped',
    };
    const ok = validateAnalysis(good);
    assert.equal(ok.ok, true);
    assert.equal(ok.value.extra, undefined);
    assert.equal(validateAnalysis({ ...good, bpm: 'fast' }).ok, false);
    assert.equal(validateAnalysis({ ...good, energy: 3 }).ok, false);
    assert.equal(validateAnalysis({ ...good, key: { ...good.key, camelot: '13C' } }).ok, false);
    assert.equal(validateAnalysis({ bpm: 120 }).ok, false); // duration required
    assert.equal(validateAnalysis({ duration: 200, bpm: null, key: null }).ok, true);
  });
});

describe('library over HTTP', () => {
  let app;
  let root;
  let music;
  let auth;
  let tracks;
  const audioBody = mp3Audio(60);

  before(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'sonara-lib-'));
    music = path.join(root, 'music');
    await mkdir(path.join(music, 'Deep House'), { recursive: true });
    await mkdir(path.join(music, 'Bicep', 'Isles'), { recursive: true });
    await mkdir(path.join(music, '.hidden'), { recursive: true });
    const tagged = Buffer.concat([id3Tag(3, [
      frame(3, 'TIT2', textData('Glue')),
      frame(3, 'TPE1', textData('Bicep')),
      frame(3, 'TALB', textData('Bicep')),
      frame(3, 'TCON', textData('Electronic')),
      frame(3, 'TKEY', textData('F#m')),
      frame(3, 'APIC', apicData('image/jpeg', 3, '', JPEG)),
    ]), audioBody]);
    await writeFile(path.join(music, 'Deep House', 'glue.mp3'), tagged);
    await writeFile(path.join(music, 'Bicep', 'Isles', '01 - Atlas.mp3'), audioBody);
    await writeFile(path.join(music, 'Bicep', 'Isles', 'cover.jpg'), PNG);
    await writeFile(path.join(music, 'Kerri Chandler - Rain.wav'), Buffer.from('RIFF....WAVE'));
    await writeFile(path.join(music, 'notes.txt'), 'not audio');
    await writeFile(path.join(music, '.hidden', 'secret.mp3'), audioBody);
    app = await createServer({ port: 0, host: '127.0.0.1', dataDir: path.join(root, 'data'), musicDir: music, log: quiet });
    await app.ready;
    auth = { Authorization: `Bearer ${app.auth.hostToken}` };
    const res = await fetch(`${app.url}/api/library`, { headers: auth });
    tracks = (await res.json()).tracks;
  });

  after(async () => {
    await app.close();
    await rm(root, { recursive: true, force: true });
  });

  const byTitle = (t) => tracks.find((x) => x.title === t);

  test('scans audio files with tags, filename fallback and folder genres', () => {
    assert.equal(tracks.length, 3);
    const glue = byTitle('Glue');
    assert.equal(glue.id, trackId(path.join('Deep House', 'glue.mp3')));
    assert.match(glue.id, /^[0-9a-f]{16}$/);
    assert.equal(glue.provider, 'local');
    assert.equal(glue.artist, 'Bicep');
    assert.deepEqual(glue.genres, ['electronic', 'deep house']);
    assert.equal(glue.key, '11A');
    assert.equal(glue.artwork, `/api/artwork/${glue.id}`);
    assert.ok(Math.abs(glue.duration - (audioBody.length * 8) / 128000) < 0.01);
    assert.equal(glue.analyzed, false);

    const atlas = byTitle('Atlas');
    assert.equal(atlas.artist, 'Bicep');
    assert.equal(atlas.album, 'Isles');
    assert.deepEqual(atlas.genres, []);
    assert.equal(atlas.artwork, `/api/artwork/${atlas.id}`);

    const rain = byTitle('Rain');
    assert.equal(rain.artist, 'Kerri Chandler');
    assert.equal(rain.artwork, null);
  });

  test('streams tracks with Range support', async () => {
    const glue = byTitle('Glue');
    const file = await readFile(path.join(music, 'Deep House', 'glue.mp3'));
    const full = await fetch(`${app.url}/api/track/${glue.id}`, { headers: auth });
    assert.equal(full.status, 200);
    assert.equal(full.headers.get('accept-ranges'), 'bytes');
    assert.equal(full.headers.get('content-type'), 'audio/mpeg');
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), file);

    const part = await fetch(`${app.url}/api/track/${glue.id}?token=${app.auth.hostToken}`, { headers: { Range: 'bytes=100-1099' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 100-1099/${file.length}`);
    assert.equal(part.headers.get('content-length'), '1000');
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), file.subarray(100, 1100));

    const tail = await fetch(`${app.url}/api/track/${glue.id}`, { headers: { ...auth, Range: 'bytes=-10' } });
    assert.equal(tail.status, 206);
    assert.deepEqual(Buffer.from(await tail.arrayBuffer()), file.subarray(file.length - 10));

    const open = await fetch(`${app.url}/api/track/${glue.id}`, { headers: { ...auth, Range: `bytes=${file.length - 5}-` } });
    assert.deepEqual(Buffer.from(await open.arrayBuffer()), file.subarray(file.length - 5));

    const bad = await fetch(`${app.url}/api/track/${glue.id}`, { headers: { ...auth, Range: `bytes=${file.length}-` } });
    assert.equal(bad.status, 416);
    assert.equal(bad.headers.get('content-range'), `bytes */${file.length}`);

    const head = await fetch(`${app.url}/api/track/${glue.id}`, { method: 'HEAD', headers: auth });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), String(file.length));
  });

  test('tracks are reachable only by id', async () => {
    for (const p of ['/api/track/..%2f..%2fdata%2ftokens.json', '/api/track/glue.mp3', '/api/track/ffffffffffffffff', '/api/track/%2e%2e', '/api/artwork/..%2fcover.jpg']) {
      const res = await fetch(`${app.url}${p}`, { headers: auth });
      assert.equal(res.status, 404, p);
    }
    const hidden = tracks.find((t) => t.title === 'secret');
    assert.equal(hidden, undefined);
  });

  test('serves embedded APIC art and folder covers', async () => {
    const glue = await fetch(`${app.url}/api/artwork/${byTitle('Glue').id}?token=${app.auth.hostToken}`);
    assert.equal(glue.status, 200);
    assert.equal(glue.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(Buffer.from(await glue.arrayBuffer()), JPEG);

    const atlas = await fetch(`${app.url}/api/artwork/${byTitle('Atlas').id}`, { headers: auth });
    assert.equal(atlas.status, 200);
    assert.deepEqual(Buffer.from(await atlas.arrayBuffer()), PNG);

    const none = await fetch(`${app.url}/api/artwork/${byTitle('Rain').id}`, { headers: auth });
    assert.equal(none.status, 404);
    assert.equal((await fetch(`${app.url}/api/artwork/${byTitle('Glue').id}`)).status, 401);
  });

  test('analysis cache: validation, size limit and merge into the library', async () => {
    const id = byTitle('Atlas').id;
    const url = `${app.url}/api/analysis/${id}`;
    const put = (body, headers = {}) => fetch(url, { method: 'PUT', headers: { ...auth, 'Content-Type': 'application/json', ...headers }, body });

    assert.equal((await fetch(url, { headers: auth })).status, 404);
    assert.equal((await put(JSON.stringify({ duration: 'long' }))).status, 400);
    assert.equal((await put('[1,2,3]')).status, 400);
    assert.equal((await put('{oops')).status, 400);
    const huge = JSON.stringify({ duration: 100, waveform: Array.from({ length: 60_000 }, () => 0.123456) });
    assert.ok(huge.length > 256 * 1024);
    assert.equal((await put(huge)).status, 413);
    const unknown = await fetch(`${app.url}/api/analysis/0000000000000000`, { method: 'PUT', headers: auth, body: JSON.stringify({ duration: 10 }) });
    assert.equal(unknown.status, 404);

    const analysis = {
      duration: 61.5, bpm: 122, bpmConfidence: 0.92, beatInterval: 60 / 122, beatOffset: 0.21,
      key: { tonic: 'F#', mode: 'minor', camelot: '11A', confidence: 0.8 }, energy: 0.66, danceability: 0.81,
      loudness: { rmsDb: -11, peakDb: -0.3, lufs: -8.5 },
      structure: { introEnd: 15.7, outroStart: 47.2, drops: [31.5], breakdowns: [{ start: 20, end: 30 }], phraseBeats: 32, sections: [] },
      waveform: [0.1, 0.5, 0.9],
    };
    assert.equal((await put(JSON.stringify(analysis))).status, 200);
    const stored = await (await fetch(url, { headers: auth })).json();
    assert.equal(stored.bpm, 122);
    assert.deepEqual(stored.waveform, [0.1, 0.5, 0.9]);

    const lib = await (await fetch(`${app.url}/api/library`, { headers: auth })).json();
    const atlas = lib.tracks.find((t) => t.id === id);
    assert.equal(atlas.bpm, 122);
    assert.equal(atlas.key, '11A');
    assert.equal(atlas.energy, 0.66);
    assert.equal(atlas.duration, 61.5);
    assert.equal(atlas.analyzed, true);
    assert.equal(atlas.estimated, false);
    assert.deepEqual(atlas.structure, {
      beatOffset: 0.21, beatInterval: analysis.beatInterval, introEnd: 15.7, outroStart: 47.2, drops: [31.5],
      breakdowns: [{ start: 20, end: 30 }], phraseBeats: 32, sections: [],
    });
    assert.equal(atlas.analysisVersion, 1, 'an entry without a version is version 1');
    assert.equal(atlas.meter, 4);

    // Vocal regions (from a Remix Studio vocal stem) survive a browser re-analysis that can't measure them.
    const vocalRegions = [{ start: 5, end: 12.5, confidence: 0.9 }];
    assert.equal((await put(JSON.stringify({ ...analysis, version: 2, vocalRegions }))).status, 200);
    assert.equal((await put(JSON.stringify({ ...analysis, version: 2, meter: { beats: 4, confidence: 0.4 } }))).status, 200);
    const kept = await (await fetch(url, { headers: auth })).json();
    assert.deepEqual(kept.vocalRegions, vocalRegions);
    assert.deepEqual(kept.meter, { beats: 4, confidence: 0.4 });
  });

  test('analysis cache accepts yt-<videoId> ids from capture mode and rejects malformed ones', async () => {
    const ytUrl = `${app.url}/api/analysis/yt-dQw4w9WgXcQ`;
    const putJson = (url, body) => fetch(url, { method: 'PUT', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal((await fetch(ytUrl, { headers: auth })).status, 404);
    assert.equal((await putJson(ytUrl, { duration: 212.4, bpm: 124 })).status, 200);
    const stored = await (await fetch(ytUrl, { headers: auth })).json();
    assert.equal(stored.bpm, 124);
    assert.equal((await fetch(ytUrl)).status, 401);
    for (const bad of ['yt-short', 'yt-dQw4w9WgXcQx', 'yt-dQw4w9WgX.Q', 'yt-..%2F..%2Fx']) {
      assert.equal((await putJson(`${app.url}/api/analysis/${bad}`, { duration: 10 })).status, 404, bad);
    }
    const lib = await (await fetch(`${app.url}/api/library`, { headers: auth })).json();
    assert.ok(!lib.tracks.some((t) => t.id.startsWith('yt-')));
  });

  test('changing the music folder is host-only and rescans', async () => {
    const other = path.join(root, 'other');
    await mkdir(other, { recursive: true });
    await writeFile(path.join(other, 'Solomun - Customer Is King.mp3'), audioBody);

    const notAbsolute = await fetch(`${app.url}/api/library/path`, { method: 'POST', headers: auth, body: JSON.stringify({ path: 'relative/dir' }) });
    assert.equal(notAbsolute.status, 400);
    const missing = await fetch(`${app.url}/api/library/path`, { method: 'POST', headers: auth, body: JSON.stringify({ path: path.join(root, 'nope') }) });
    assert.equal(missing.status, 400);

    const res = await fetch(`${app.url}/api/library/path`, { method: 'POST', headers: auth, body: JSON.stringify({ path: other }) });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { musicDir: other, tracks: 1 });
    const config = JSON.parse(await readFile(path.join(root, 'data', 'config.json'), 'utf8'));
    assert.equal(config.musicDir, other);
    const lib = await (await fetch(`${app.url}/api/library`, { headers: auth })).json();
    assert.deepEqual(lib.tracks.map((t) => [t.artist, t.title]), [['Solomun', 'Customer Is King']]);
  });
});
