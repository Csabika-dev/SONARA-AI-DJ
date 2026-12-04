import test from 'node:test';
import assert from 'node:assert/strict';
import { createApi } from '../src/providers/api.js';

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  fn.calls = calls;
  return fn;
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

test('api: get sends the bearer token and parses JSON', async () => {
  const fetch = fakeFetch(() => json({ tracks: [] }));
  const api = createApi({ base: 'http://host:4870/', token: 'secret', fetch });
  assert.deepEqual(await api.get('/api/library'), { tracks: [] });
  assert.equal(fetch.calls[0].url, 'http://host:4870/api/library');
  assert.equal(fetch.calls[0].init.headers.Authorization, 'Bearer secret');
  assert.equal(fetch.calls[0].init.method, 'GET');
});

test('api: put/post send a JSON body', async () => {
  const fetch = fakeFetch(() => new Response(null, { status: 204 }));
  const api = createApi({ token: 't', fetch });
  assert.equal(await api.put('/api/analysis/x', { bpm: 128 }), null);
  await api.post('/api/plan', { moodId: 'techno' });
  assert.equal(fetch.calls[0].init.method, 'PUT');
  assert.equal(fetch.calls[0].init.body, '{"bpm":128}');
  assert.equal(fetch.calls[0].init.headers['Content-Type'], 'application/json');
  assert.equal(fetch.calls[0].init.headers.Authorization, 'Bearer t');
  assert.equal(fetch.calls[1].init.method, 'POST');
});

test('api: no Authorization header without a token', async () => {
  const fetch = fakeFetch(() => json({ ok: true }));
  await createApi({ fetch }).get('/api/health');
  assert.equal('Authorization' in fetch.calls[0].init.headers, false);
});

test('api: HTTP errors reject with status and server message', async () => {
  const fetch = fakeFetch(() => json({ error: 'nope' }, 401));
  const api = createApi({ token: 'bad', fetch });
  await assert.rejects(api.get('/api/library'), (err) => err.status === 401 && err.code === 'HTTP_ERROR' && /nope/.test(err.message));
});

test('api: withToken appends the token for media URLs', () => {
  const api = createApi({ token: 'a b', fetch: () => {} });
  assert.equal(api.withToken('/api/track/1'), '/api/track/1?token=a%20b');
  assert.equal(api.withToken('/api/artwork/1?s=1'), '/api/artwork/1?s=1&token=a%20b');
});

test('api: JSON requests time out', async () => {
  const fetch = (url, init) =>
    new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  const api = createApi({ token: 't', fetch, timeoutMs: 20 });
  await assert.rejects(api.get('/api/slow'), (err) => err.code === 'TIMEOUT');
});

test('api: raw returns the Response for binary downloads', async () => {
  const fetch = fakeFetch(() => new Response(new Uint8Array([1, 2, 3])));
  const res = await createApi({ token: 't', fetch }).raw('/api/track/1');
  assert.equal((await res.arrayBuffer()).byteLength, 3);
  assert.equal(fetch.calls[0].init.headers.Authorization, 'Bearer t');
});
