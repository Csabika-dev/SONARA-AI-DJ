// POST /api/setlist/paths: absolute file paths for the "Save this set" .m3u8 (host only).

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createServer } from '../server/index.js';

describe('POST /api/setlist/paths', () => {
  let root;
  let music;
  let app;
  let tracks;

  before(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'sonara-setlist-'));
    music = path.join(root, 'music');
    await mkdir(path.join(music, 'House'), { recursive: true });
    await writeFile(path.join(music, 'House', 'Kerri Chandler - Rain.wav'), Buffer.from('RIFF....WAVE'));
    await writeFile(path.join(music, 'Bicep - Glue.wav'), Buffer.from('RIFF....WAVE'));
    app = await createServer({ port: 0, host: '127.0.0.1', dataDir: path.join(root, 'data'), musicDir: music, log: () => {} });
    await app.ready;
    const res = await fetch(`${app.url}/api/library`, { headers: { Authorization: `Bearer ${app.auth.hostToken}` } });
    tracks = (await res.json()).tracks;
  });

  after(async () => {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });

  const post = (body, token = app.auth.hostToken) => fetch(`${app.url}/api/setlist/paths`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

  test('returns the absolute paths of known ids; unknown and malformed ids are left out', async () => {
    assert.equal(tracks.length, 2);
    const rain = tracks.find((t) => t.title === 'Rain');
    const glue = tracks.find((t) => t.title === 'Glue');
    const res = await post({ ids: [rain.id, glue.id, rain.id, 'ffffffffffffffff', '../../etc', 42] });
    assert.equal(res.status, 200);
    const { paths } = await res.json();
    assert.deepEqual(Object.keys(paths).sort(), [rain.id, glue.id].sort());
    assert.equal(paths[rain.id], path.join(music, 'House', 'Kerri Chandler - Rain.wav'));
    assert.ok(path.isAbsolute(paths[glue.id]));
  });

  test('needs the host token', async () => {
    assert.equal((await post({ ids: [] }, null)).status, 401);
    assert.equal((await post({ ids: [] }, 'nope')).status, 401);
  });

  test('validates the body', async () => {
    assert.equal((await post({ ids: 'x' })).status, 400);
    assert.equal((await post({ ids: Array.from({ length: 1001 }, () => 'a') })).status, 400);
    assert.equal((await post('[1,2]')).status, 400);
    assert.equal((await post({ ids: [] })).status, 200);
  });

  test('GET is not allowed', async () => {
    const res = await fetch(`${app.url}/api/setlist/paths`, { headers: { Authorization: `Bearer ${app.auth.hostToken}` } });
    assert.equal(res.status, 405);
  });
});
