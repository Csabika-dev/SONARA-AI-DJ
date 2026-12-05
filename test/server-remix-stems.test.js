// Remix Studio stem cache (server/remix/stems.js): fingerprints, commit, other-version cleanup, LRU eviction.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { STEMS } from '../src/remix/recipes.js';
import { createStemCache, fingerprintFile } from '../server/remix/stems.js';

const T1 = '0123456789abcdef';
const T2 = 'fedcba9876543210';
let dir;
before(async () => { dir = await mkdtemp(path.join(os.tmpdir(), 'sonara-stems-')); });
after(async () => { await rm(dir, { recursive: true, force: true }); });

async function separate(cache, trackId, model, fp, bytes = 100) {
  const out = await cache.prepare(trackId, model, fp);
  for (const s of STEMS) await writeFile(path.join(out, `${s}.flac`), Buffer.alloc(bytes, 1));
  return cache.commit(trackId, model, fp, { sampleRate: 44100, duration: 10, device: 'cuda' });
}

describe('stem cache', () => {
  test('fingerprint follows size and modification time', async () => {
    const f = path.join(dir, 'song.mp3');
    await writeFile(f, 'abc');
    const a = await fingerprintFile(f);
    assert.match(a, /^[0-9a-z]+-[0-9a-z]+$/);
    await utimes(f, new Date(), new Date(Date.now() + 5000));
    const b = await fingerprintFile(f);
    assert.notEqual(a, b);
    await writeFile(f, 'abcd');
    assert.notEqual(await fingerprintFile(f), b);
  });

  test('lookup only finds complete entries; commit moves the scratch folder into place', async () => {
    const cache = createStemCache({ dataDir: path.join(dir, 'a') });
    assert.equal(await cache.lookup(T1, 'htdemucs', 'a-1'), null);
    const out = await cache.prepare(T1, 'htdemucs', 'a-1');
    await writeFile(path.join(out, 'vocals.flac'), 'x');
    await assert.rejects(cache.commit(T1, 'htdemucs', 'a-1'), 'a missing stem fails the commit');
    assert.equal(await cache.lookup(T1, 'htdemucs', 'a-1'), null);
    const hit = await separate(cache, T1, 'htdemucs', 'a-1');
    assert.deepEqual(Object.keys(hit.files), STEMS);
    assert.equal(hit.meta.bytes, 400);
    assert.equal(hit.meta.device, 'cuda');
    assert.ok(!existsSync(`${hit.dir}.partial`));
    assert.ok((await cache.lookup(T1, 'htdemucs', 'a-1')).meta.complete);
  });

  test('ids, models and fingerprints are validated (no path tricks)', async () => {
    const cache = createStemCache({ dataDir: path.join(dir, 'b') });
    assert.throws(() => cache.dirFor('../etc', 'htdemucs', 'a-1'));
    assert.throws(() => cache.dirFor(T1, '../x', 'a-1'));
    assert.throws(() => cache.dirFor(T1, 'htdemucs', '../../a'));
  });

  test('a new version of the same file replaces the old stems', async () => {
    const cache = createStemCache({ dataDir: path.join(dir, 'c') });
    const old = await separate(cache, T1, 'htdemucs', 'a-1');
    const ft = await separate(cache, T1, 'htdemucs_ft', 'a-1');
    await separate(cache, T1, 'htdemucs', 'b-2');
    assert.ok(!existsSync(old.dir), 'the old fingerprint is gone');
    assert.ok(existsSync(ft.dir), 'another model is kept');
  });

  test('LRU: evicts the least recently used entries past the cap, never one in use', async () => {
    let t = 1000;
    const cache = createStemCache({ dataDir: path.join(dir, 'd'), capBytes: 900, now: () => t });
    await separate(cache, T1, 'htdemucs', 'a-1'); // 400 bytes, used at 1000
    t = 2000;
    await separate(cache, T2, 'htdemucs', 'a-1'); // 400 bytes, used at 2000
    t = 3000;
    const release = await cache.acquire(T1, 'htdemucs', 'a-1'); // T1 used now (3000) and in use
    t = 4000;
    await separate(cache, T2, 'htdemucs_ft', 'a-1'); // 1200 bytes in all
    assert.equal((await cache.usage()).bytes, 1200);
    const r = await cache.prune();
    assert.equal(r.removed, 1);
    assert.equal(await cache.lookup(T2, 'htdemucs', 'a-1'), null, 'T2 (oldest use) evicted');
    assert.ok(await cache.lookup(T1, 'htdemucs', 'a-1'));
    cache.setCap(100);
    await cache.prune();
    assert.ok(await cache.lookup(T1, 'htdemucs', 'a-1'), 'in use: kept even over the cap');
    release();
    await cache.prune();
    assert.equal((await cache.usage()).entries, 0);
  });

  test('removeTrack and leftover scratch folders', async () => {
    const cache = createStemCache({ dataDir: path.join(dir, 'e') });
    const hit = await separate(cache, T1, 'htdemucs', 'a-1');
    await cache.prepare(T2, 'htdemucs', 'z-9'); // an interrupted separation
    assert.equal((await cache.entries()).length, 1);
    assert.ok(!existsSync(cache.dirFor(T2, 'htdemucs', 'z-9') + '.partial'), 'scratch folder cleaned');
    await cache.removeTrack(T1);
    assert.ok(!existsSync(hit.dir));
  });
});
