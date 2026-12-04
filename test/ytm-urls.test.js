import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSourceUrl } from '../extension-ytm/src/ytm/urls.js';

const PL = 'PLFgquLnL59alCl_2TQvOiD5Vgm1hCaGSI';
const ALBUM = 'OLAK5uy_kHhdGt7cbNqGXIy6dRA3hNdYAa8nm1Jms';
const CURATED = 'RDCLAK5uy_n4fqxTQ9pFE7-cv4fo2I8UpndDN8feM1s';

test('playlist links from music.youtube.com, youtube.com, m.youtube.com, youtu.be', () => {
  assert.deepEqual(parseSourceUrl(`https://music.youtube.com/playlist?list=${PL}`), { kind: 'playlist', id: PL });
  assert.deepEqual(parseSourceUrl(`https://music.youtube.com/playlist?list=${PL}&si=abc`), { kind: 'playlist', id: PL });
  assert.deepEqual(parseSourceUrl(`https://www.youtube.com/playlist?list=${PL}`), { kind: 'playlist', id: PL });
  assert.deepEqual(parseSourceUrl(`m.youtube.com/playlist?list=${PL}`), { kind: 'playlist', id: PL });
  assert.deepEqual(parseSourceUrl(`https://youtu.be/dQw4w9WgXcQ?list=${PL}`), { kind: 'playlist', id: PL });
  assert.deepEqual(parseSourceUrl(`https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=${PL}`), { kind: 'playlist', id: PL });
  assert.deepEqual(parseSourceUrl(`  https://music.youtube.com/playlist?list=${ALBUM}  `), { kind: 'playlist', id: ALBUM });
  assert.deepEqual(parseSourceUrl(`https://music.youtube.com/browse/VL${CURATED}`), { kind: 'playlist', id: CURATED });
});

test('bare ids', () => {
  assert.deepEqual(parseSourceUrl(PL), { kind: 'playlist', id: PL });
  assert.deepEqual(parseSourceUrl(`VL${PL}`), { kind: 'playlist', id: PL });
  assert.deepEqual(parseSourceUrl(ALBUM), { kind: 'playlist', id: ALBUM });
  assert.deepEqual(parseSourceUrl(CURATED), { kind: 'playlist', id: CURATED });
  assert.deepEqual(parseSourceUrl('LM'), { kind: 'liked' });
  assert.deepEqual(parseSourceUrl('VLLM'), { kind: 'liked' });
});

test('liked songs links', () => {
  assert.deepEqual(parseSourceUrl('https://music.youtube.com/playlist?list=LM'), { kind: 'liked' });
  assert.deepEqual(parseSourceUrl('https://www.youtube.com/playlist?list=LL'), { kind: 'liked' });
  assert.deepEqual(parseSourceUrl('https://music.youtube.com/browse/VLLM'), { kind: 'liked' });
});

test('watch links and auto mixes become video (radio) sources', () => {
  assert.deepEqual(parseSourceUrl('https://music.youtube.com/watch?v=dQw4w9WgXcQ'), { kind: 'video', id: 'dQw4w9WgXcQ' });
  assert.deepEqual(parseSourceUrl('https://youtu.be/dQw4w9WgXcQ'), { kind: 'video', id: 'dQw4w9WgXcQ' });
  assert.deepEqual(parseSourceUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=RDdQw4w9WgXcQ&start_radio=1'), { kind: 'video', id: 'dQw4w9WgXcQ' });
  assert.deepEqual(parseSourceUrl('https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RDAMVMdQw4w9WgXcQ'), { kind: 'video', id: 'dQw4w9WgXcQ' });
  assert.deepEqual(parseSourceUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ'), { kind: 'video', id: 'dQw4w9WgXcQ' });
});

test('rejects other hosts, junk and bad ids', () => {
  assert.equal(parseSourceUrl(''), null);
  assert.equal(parseSourceUrl(null), null);
  assert.equal(parseSourceUrl('hello world'), null);
  assert.equal(parseSourceUrl(`https://evil.example/playlist?list=${PL}`), null);
  assert.equal(parseSourceUrl(`https://youtube.com.evil.example/playlist?list=${PL}`), null);
  assert.equal(parseSourceUrl('https://music.youtube.com/watch?v=short'), null);
  assert.equal(parseSourceUrl('https://music.youtube.com/'), null);
  assert.equal(parseSourceUrl('https://music.youtube.com/playlist?list=xyz'), null);
  assert.equal(parseSourceUrl('javascript:alert(1)'), null);
  assert.equal(parseSourceUrl('x'.repeat(5000)), null);
});
