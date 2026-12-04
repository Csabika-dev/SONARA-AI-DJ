// GET / PUT /api/taste: the taste profile in data/taste.json (host token, this computer only).

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createServer } from '../server/index.js';
import { createTasteFile } from '../server/taste.js';

describe('/api/taste', () => {
  let root;
  let app;
  let dataDir;

  before(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'sonara-taste-'));
    const music = path.join(root, 'music');
    await mkdir(music, { recursive: true });
    dataDir = path.join(root, 'data');
    app = await createServer({ port: 0, host: '127.0.0.1', dataDir, musicDir: music, log: () => {} });
    await app.ready;
  });

  after(async () => {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });

  const call = (method, body, token = app.auth.hostToken) => fetch(`${app.url}/api/taste`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
  });

  test('starts empty, stores a sanitised document and reads it back', async () => {
    let res = await call('GET');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { version: 1, updatedAt: 0, tracks: {}, artists: {}, genres: {} });

    res = await call('PUT', {
      updatedAt: 42,
      tracks: {
        abc: { rating: 1, title: 'Glue', artist: 'Bicep', genres: ['Electronica'], at: 7, extra: 'dropped' },
        bad: { rating: 'x' },
      },
      artists: { forged: 1 },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, tracks: 1, updatedAt: 42 });

    const onDisk = JSON.parse(await readFile(path.join(dataDir, 'taste.json'), 'utf8'));
    assert.deepEqual(Object.keys(onDisk.tracks), ['abc']);
    assert.equal(onDisk.tracks.abc.extra, undefined);
    assert.equal(onDisk.artists.forged, undefined, 'aggregates are recomputed, not trusted');
    assert.ok(onDisk.artists.bicep > 0);

    res = await call('GET');
    const doc = await res.json();
    assert.equal(doc.tracks.abc.rating, 1);
    assert.deepEqual(doc.tracks.abc.genres, ['electronica']);
  });

  test('needs the host token', async () => {
    assert.equal((await call('GET', undefined, null)).status, 401);
    assert.equal((await call('PUT', { tracks: {} }, 'nope')).status, 401);
  });

  test('validates the body', async () => {
    assert.equal((await call('PUT', '[1]')).status, 400);
    assert.equal((await call('PUT', 'not json')).status, 400);
    assert.equal((await call('PUT', { tracks: [] })).status, 400);
    assert.equal((await call('DELETE')).status, 405);
  });

  test('a corrupt file reads as empty, but is kept aside so the next save does not destroy it', async () => {
    const dir = path.join(root, 'other');
    const file = createTasteFile({ dataDir: dir });
    await mkdir(dir, { recursive: true });
    await writeFile(file.file, '{ broken');
    assert.deepEqual((await file.load()).tracks, {});
    const aside = (await readdir(dir)).filter((n) => n.startsWith('taste.json.corrupt-'));
    assert.equal(aside.length, 1, 'the damaged file is kept');
    assert.equal(await readFile(path.join(dir, aside[0]), 'utf8'), '{ broken');
    await file.save({ tracks: { x: { rating: -1, at: 1 } } });
    assert.equal((await file.load()).tracks.x.rating, -1);
  });

  test('a file that exists but cannot be read is a 503, not an empty profile', async () => {
    const dir = path.join(root, 'unreadable');
    await mkdir(dir, { recursive: true });
    const file = createTasteFile({ dataDir: dir });
    await mkdir(file.file); // reading a directory fails with EISDIR (stands in for EACCES / EBUSY)
    await assert.rejects(file.load(), (e) => e.status === 503);
    // Through the API: the real data dir with an unreadable taste.json.
    const real = path.join(dataDir, 'taste.json');
    await rm(real, { force: true });
    await mkdir(real);
    try {
      const res = await call('GET');
      assert.equal(res.status, 503);
    } finally {
      await rm(real, { recursive: true, force: true });
    }
  });
});
