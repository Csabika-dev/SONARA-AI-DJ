// "On this phone" mode: the bridge, the api shim, the app-side server and the local hub, end to end with fakes.
// Run: node --test mobile/test/
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBridgeEndpoint, decodeMessage, encodeMessage, BridgeError } from '../src/standalone/protocol.js';
import { createBridgeApi, makeResponse } from '../standalone/apiShim.js';
import { createStandaloneCore, analysisDoc } from '../src/standalone/core.js';
import { createLocalHub, LOCAL_HOST, LOCAL_TOKEN } from '../src/standalone/localHub.js';
import { createEngineLink, injectionFor } from '../src/standalone/engineLink.js';
import { engineBaseUrl, engineDocument, engineNavigation, isEngineMessage, YOUTUBE_BASE_URL } from '../src/standalone/engineDocument.js';
import { buildTrack, nameFromUri, trackIdFor } from '../src/standalone/library.js';
import { createRemoteClient } from '../src/client.js';

const MOBILE = join(dirname(fileURLToPath(import.meta.url)), '..');

const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 10) => {
  for (let i = 0; i < n; i++) await tick();
};

/** Two endpoints wired back to back (async delivery, like the real bridge). */
function pair({ aHandlers = {}, bHandlers = {}, aEvents = () => {}, bEvents = () => {} } = {}) {
  let a;
  let b;
  a = createBridgeEndpoint({ idPrefix: 'a', post: (t) => setTimeout(() => b.receive(t), 0), handlers: aHandlers, onEvent: aEvents });
  b = createBridgeEndpoint({ idPrefix: 'b', post: (t) => setTimeout(() => a.receive(t), 0), handlers: bHandlers, onEvent: bEvents });
  return { a, b };
}

describe('bridge protocol', () => {
  test('requests are answered, errors cross as BridgeError, events arrive', async () => {
    const events = [];
    const { a, b } = pair({ bHandlers: { add: async ({ x, y }) => x + y, boom: async () => { throw new Error('nope'); } }, bEvents: (t, p) => events.push([t, p]) });
    assert.equal(await a.request('add', { x: 2, y: 3 }), 5);
    await assert.rejects(a.request('boom'), (e) => e instanceof BridgeError && e.code === 'REMOTE' && e.message === 'nope');
    await assert.rejects(a.request('missing'), /No handler for missing/);
    a.emit('hello', { n: 1 });
    await settle();
    assert.deepEqual(events, [['hello', { n: 1 }]]);
  });

  test('timeouts, size limit and close', async () => {
    const a = createBridgeEndpoint({ post: () => {} });
    await assert.rejects(a.request('x', null, { timeoutMs: 5 }), (e) => e.code === 'TIMEOUT');
    assert.throws(() => encodeMessage({ kind: 'evt', type: 'x', payload: 'y'.repeat(50) }, 40), (e) => e.code === 'TOO_LARGE');
    const p = a.request('y', null, { timeoutMs: 0 });
    a.close('gone');
    await assert.rejects(p, (e) => e.code === 'CLOSED');
    assert.equal(decodeMessage('{"not":"ours"}'), null);
    assert.equal(decodeMessage('garbage'), null);
  });

  test('injected messages are JSON string literals the page evaluates safely', () => {
    const text = `{"a":"</script>${String.fromCharCode(0x2028)}"}`;
    const code = injectionFor(text);
    assert.match(code, /^window\.__sonaraReceive&&window\.__sonaraReceive\(".*"\);true;$/);
    assert.ok(!code.includes(String.fromCharCode(0x2028)), 'line separators are escaped');
    let got = null;
    new Function('window', code)({ __sonaraReceive: (t) => { got = t; } }); // eslint-disable-line no-new-func
    assert.equal(got, text);
  });
});

/** In-memory fakes of the phone: a folder tree, a JSON store, a cache. */
function fakePhone() {
  const tree = {
    'content://tree/Music': [
      { name: 'Techno', uri: 'content://tree/Music/Techno', isDirectory: true },
      { name: 'Artist - Song.mp3', uri: 'content://doc/1', isDirectory: false, size: 100, mtime: 1 },
      { name: 'notes.txt', uri: 'content://doc/2', isDirectory: false, size: 5, mtime: 1 },
    ],
    'content://tree/Music/Techno': [{ name: 'Long Set.flac', uri: 'content://doc/3', isDirectory: false, size: 9e7, mtime: 2 }],
  };
  const docs = new Map();
  const cacheFiles = new Map();
  const ops = [];
  return {
    docs,
    cacheFiles,
    ops,
    store: {
      read: async (name) => (docs.has(name) ? structuredClone(docs.get(name)) : null),
      write: async (name, v) => void docs.set(name, structuredClone(v)),
      remove: async (name) => void docs.delete(name),
    },
    fs: {
      listDir: async (uri) => tree[uri] || [],
      readHead: async () => null,
    },
    cache: {
      dir: 'file:///cache/sonara-tracks/',
      files: {
        exists: (u) => cacheFiles.has(u),
        copy: async (from, to) => {
          ops.push(['copy', from, to]);
          cacheFiles.set(to, from);
        },
        move: async (from, to) => {
          cacheFiles.set(to, cacheFiles.get(from));
          cacheFiles.delete(from);
        },
        remove: (u) => {
          ops.push(['remove', u]);
          cacheFiles.delete(u);
        },
        ensureDir: () => {},
      },
    },
  };
}

function makeCore(phone, extra = {}) {
  return createStandaloneCore({
    store: phone.store,
    fs: phone.fs,
    cache: phone.cache,
    youtube: {
      search: async (q, limit) => [{ id: 'abcdefghijk', title: q, artist: 'A', album: '', duration: 200, artwork: null, popularity: 0.5, limit }],
      radio: async (id, limit) => {
        if (id === 'failingVid1') throw new Error('HTTP 503');
        return [{ id, title: 'Seed', artist: 'A', album: '', duration: 200, artwork: null, popularity: 0.5, limit }];
      },
    },
    ...extra,
  });
}

describe('standalone core (the app-side server)', () => {
  test('a picked folder is scanned, stored and served as /api/library pages', async () => {
    const phone = fakePhone();
    const core = makeCore(phone);
    await core.init();
    assert.equal(core.state().folder, null);
    await core.setFolder({ uri: 'content://tree/Music', name: 'Music' });
    assert.equal(core.state().total, 2); // notes.txt is not music
    const page = await core.handlers.api({ method: 'GET', path: '/api/library?offset=0&limit=1' });
    assert.equal(page.total, 2);
    assert.equal(page.tracks.length, 1);
    assert.equal(page.musicDir, 'Music');
    const titles = core.tracks().map((t) => `${t.artist} / ${t.title}`).sort();
    assert.deepEqual(titles, ['Artist / Song', 'Unknown artist / Long Set']);
    assert.deepEqual(core.tracks().find((t) => t.title === 'Long Set').genres, ['techno']);
    // Survives a restart.
    const again = makeCore(phone);
    await again.init();
    assert.equal(again.state().total, 2);
  });

  test('state() is the same object until something changes (useSyncExternalStore needs that, or it loops forever)', async () => {
    const phone = fakePhone();
    const core = makeCore(phone);
    const fresh = core.state();
    assert.equal(core.state(), fresh, 'before init');
    await core.init();
    const empty = core.state();
    assert.equal(core.state(), empty);
    const seen = [];
    core.subscribe((s) => seen.push(s));
    await core.setFolder({ uri: 'content://tree/Music', name: 'Music' });
    const scanned = core.state();
    assert.notEqual(scanned, empty, 'a change gives a new object');
    assert.equal(scanned.total, 2);
    assert.equal(core.state(), scanned, 'and then stays the same');
    assert.equal(seen.at(-1), scanned, 'listeners get the same object the hook reads');
    await core.forgetFolder();
    assert.equal(core.state().folder, null);
    assert.equal(core.state(), core.state());
  });

  test('analyses and taste are stored on the phone; the library list gains the analysis fields', async () => {
    const phone = fakePhone();
    const core = makeCore(phone);
    await core.setFolder({ uri: 'content://tree/Music', name: 'Music' });
    const id = trackIdFor('Artist - Song.mp3');
    await assert.rejects(core.handlers.api({ method: 'GET', path: `/api/analysis/${id}` }), /HTTP 404/);
    const analysis = { version: 3, duration: 200, bpm: 124, key: { camelot: '8A' }, energy: 0.7, beatOffset: 0.1, structure: { introEnd: 16 } };
    assert.deepEqual(await core.handlers.api({ method: 'PUT', path: `/api/analysis/${id}`, body: analysis }), { ok: true });
    assert.equal((await core.handlers.api({ method: 'GET', path: `/api/analysis/${id}` })).bpm, 124);
    assert.ok(phone.docs.has(analysisDoc(id)));
    const t = core.tracks().find((x) => x.id === id);
    assert.equal(t.analyzed, true);
    assert.equal(t.key, '8A');
    assert.equal(core.state().analysed, 1);
    await assert.rejects(core.handlers.api({ method: 'PUT', path: `/api/analysis/${id}`, body: { duration: -1 } }), /HTTP 400/);
    // YouTube analyses are kept too (the YouTube catalog caches them).
    await core.handlers.api({ method: 'PUT', path: '/api/analysis/yt-abcdefghijk', body: { duration: 180, bpm: 120 } });
    assert.equal((await core.handlers.api({ method: 'GET', path: '/api/analysis/yt-abcdefghijk' })).bpm, 120);
    // Taste.
    assert.equal(await core.handlers.api({ method: 'GET', path: '/api/taste' }), null);
    await core.handlers.api({ method: 'PUT', path: '/api/taste', body: { version: 1, tracks: { [id]: { liked: true } } } });
    assert.equal((await core.handlers.api({ method: 'GET', path: '/api/taste' })).tracks[id].liked, true);
    await core.flush();
    assert.equal(phone.docs.get('fields')[id].bpm, 124);
  });

  test('tracks reach the page as cached file copies, never through the bridge', async () => {
    const phone = fakePhone();
    const core = makeCore(phone);
    await core.setFolder({ uri: 'content://tree/Music', name: 'Music' });
    const id = trackIdFor('Techno/Long Set.flac');
    const { url } = await core.handlers['track.prepare']({ id, purpose: 'analysis' });
    assert.equal(url, `file:///cache/sonara-tracks/${id}.flac`);
    assert.deepEqual(phone.ops[0], ['copy', 'content://doc/3', `file:///cache/sonara-tracks/${id}.part`]);
    await core.handlers['track.release']({ id });
    assert.equal(phone.cacheFiles.has(url), false); // analysis done: the copy is gone
    await assert.rejects(core.handlers['track.prepare']({ id: 'ffffffffffffffff' }), /Unknown track/);
  });

  test('YouTube search, the planner slot and unknown routes', async () => {
    const phone = fakePhone();
    let asked = null;
    const core = makeCore(phone, { planner: () => ({ plan: async (r) => { asked = r; return { spec: { label: 'x' }, source: 'local' }; } }) });
    const yt = await core.handlers.api({ method: 'GET', path: '/api/yt/search?q=deep%20house&limit=5' });
    assert.equal(yt[0].title, 'deep house');
    assert.deepEqual(await core.handlers.api({ method: 'POST', path: '/api/plan', body: { moodId: 'club', text: 't' } }), { spec: { label: 'x' }, source: 'local' });
    assert.deepEqual(asked, { moodId: 'club', text: 't' });
    const none = makeCore(phone, { planner: () => ({ plan: async () => null }) });
    assert.deepEqual(await none.handlers.api({ method: 'POST', path: '/api/plan', body: {} }), { spec: null, source: null });
    await assert.rejects(core.handlers.api({ method: 'GET', path: '/api/remix/jobs' }), /HTTP 404/);
  });

  test('YouTube Music radio: GET /api/yt/radio checks the id and reports failures as 502', async () => {
    const core = makeCore(fakePhone());
    const radio = await core.handlers.api({ method: 'GET', path: '/api/yt/radio?id=dQw4w9WgXcQ&limit=7' });
    assert.deepEqual([radio[0].id, radio[0].limit], ['dQw4w9WgXcQ', 7]);
    await assert.rejects(core.handlers.api({ method: 'GET', path: '/api/yt/radio?id=nope' }), /HTTP 400/);
    await assert.rejects(core.handlers.api({ method: 'GET', path: '/api/yt/radio?id=failingVid1' }), /HTTP 502/);
  });
});

describe('api shim (engine page side)', () => {
  test('the desktop catalogs get the whole library, analyses and plans over the bridge', async () => {
    const phone = fakePhone();
    const core = makeCore(phone);
    await core.setFolder({ uri: 'content://tree/Music', name: 'Music' });
    const { a: page } = pair({ bHandlers: core.handlers });
    const reads = [];
    const api = createBridgeApi({
      request: page.request,
      readFile: async (url) => {
        reads.push(url);
        return new Uint8Array([1, 2, 3]).buffer;
      },
    });
    const lib = await api.get('/api/library');
    assert.equal(lib.tracks.length, 2);
    const id = lib.tracks[0].id;
    // Analyzer path: raw() of /api/track/<id> reads the cached copy, then lets it go.
    const res = await api.raw(`/api/track/${id}`);
    assert.equal((await res.arrayBuffer()).byteLength, 3);
    assert.match(reads[0], /^file:\/\/\/cache\/sonara-tracks\//);
    await settle();
    assert.equal(phone.cacheFiles.size, 0);
    // Deck path: prepare first, then withToken gives the file URL synchronously.
    assert.equal(api.withToken(`/api/track/${id}`), '');
    await api.prepareTrack(id);
    assert.match(api.withToken(`/api/track/${id}`), /^file:\/\/\/cache\/sonara-tracks\/[0-9a-f]{16}\.(mp3|flac)$/);
    // Errors look like the desktop api client's (status on the error).
    await assert.rejects(api.get('/api/analysis/0000000000000000'), (e) => e.status === 404);
    assert.deepEqual(await api.post('/api/plan', { moodId: 'club' }), { spec: null, source: null });
  });

  test('makeResponse mimics fetch for JSON and bytes', async () => {
    assert.deepEqual(await makeResponse({ a: 1 }).json(), { a: 1 });
    assert.equal((await makeResponse(new ArrayBuffer(4)).arrayBuffer()).byteLength, 4);
    assert.equal(makeResponse(null, 404).ok, false);
  });
});

describe('local hub: the remote screens drive the engine page', () => {
  test('commands reach the page controller, acks and state come back; a page reload reconnects', async () => {
    const hub = createLocalHub();
    // The page side: answers commands like web/controller.js handleMessage.
    const pageGot = [];
    let pageSend = null;
    const link = createEngineLink({
      hub,
      handlers: {},
      inject: (code) => {
        // Run the injected statement against a fake window, then hand the text to the page endpoint.
        new Function('window', code)({ __sonaraReceive: (t) => setTimeout(() => pageEndpoint.receive(t), 0) }); // eslint-disable-line no-new-func
      },
    });
    const pageEndpoint = createBridgeEndpoint({
      idPrefix: 'p',
      post: (t) => setTimeout(() => link.receive(t), 0),
      onEvent: (type, msg) => {
        if (type !== 'socket') return;
        pageGot.push(msg);
        if (msg.type === 'hello') pageSend({ type: 'state', state: { running: false, volume: 0.5 } });
        if (msg.type === 'command') pageSend({ type: 'ack', id: msg.id, ok: true });
      },
    });
    pageSend = (m) => pageEndpoint.emit('socket', m);

    const client = createRemoteClient({ WebSocket: hub.WebSocket, fetch: () => Promise.reject(new Error('no')), idleProbeMs: 0, backoff: { minMs: 5, maxMs: 10, factor: 1, jitter: 0 } });
    client.connect(LOCAL_HOST, LOCAL_TOKEN);
    await settle(5);
    assert.equal(client.getSnapshot().status, 'reconnecting'); // no engine yet
    pageEndpoint.emit('ready', { source: 'local' });
    await new Promise((r) => setTimeout(r, 40));
    await settle(10);
    const snap = client.getSnapshot();
    assert.equal(snap.status, 'connected');
    assert.equal(snap.hostConnected, true);
    assert.equal(snap.state.volume, 0.5);
    const ack = await client.send('setVolume', { volume: 0.3 });
    assert.equal(ack.ok, true);
    assert.ok(pageGot.some((m) => m.type === 'command' && m.cmd === 'setVolume'));
    // The page reloads: the socket drops and comes back when the new page says ready.
    link.reset();
    await settle(3);
    assert.notEqual(client.getSnapshot().status, 'connected');
    client.disconnect();
  });
});

describe('engine page loading', () => {
  test('own music loads from the cache folder (file://), YouTube from an https origin', () => {
    assert.equal(engineBaseUrl('local', 'file:///data/cache'), 'file:///data/cache/');
    assert.equal(engineBaseUrl('youtube', 'file:///data/cache/'), YOUTUBE_BASE_URL);
    assert.match(YOUTUBE_BASE_URL, /^https:\/\//);
    assert.throws(() => engineBaseUrl('local', 'content://x'));
  });

  test('the engine page is never replaced: other top-frame loads open in the browser or are refused', () => {
    const local = 'file:///data/cache/';
    assert.equal(engineNavigation({ url: YOUTUBE_BASE_URL, isTopFrame: true }, YOUTUBE_BASE_URL), 'allow');
    assert.equal(engineNavigation({ url: 'about:blank' }, local), 'allow');
    assert.equal(engineNavigation({ url: 'https://www.youtube.com/embed/x', isTopFrame: false }, YOUTUBE_BASE_URL), 'allow');
    assert.equal(engineNavigation({ url: 'https://www.youtube.com/watch?v=x', isTopFrame: true }, YOUTUBE_BASE_URL), 'external');
    assert.equal(engineNavigation({ url: 'https://localhost/other' }, YOUTUBE_BASE_URL), 'external');
    assert.equal(engineNavigation({ url: 'file:///data/data/app/secret' }, local), 'block');
    assert.equal(engineNavigation({ url: 'intent://x#Intent;end' }, local), 'block');
    assert.equal(engineNavigation(null, local), 'block');
  });

  test('bridge messages count only from the engine page itself', () => {
    assert.equal(isEngineMessage('https://localhost', YOUTUBE_BASE_URL), true);
    assert.equal(isEngineMessage('https://localhost/', YOUTUBE_BASE_URL), true);
    assert.equal(isEngineMessage('https://www.youtube.com', YOUTUBE_BASE_URL), false);
    assert.equal(isEngineMessage('https://localhost.evil.example', YOUTUBE_BASE_URL), false);
    assert.equal(isEngineMessage('file://', 'file:///data/cache/'), true);
    assert.equal(isEngineMessage('https://www.youtube.com', 'file:///data/cache/'), false);
    assert.equal(isEngineMessage(undefined, YOUTUBE_BASE_URL), true);
  });

  test('the WebView routes navigations and messages through those checks', () => {
    const src = readFileSync(join(MOBILE, 'src', 'standalone', 'StandaloneProvider.js'), 'utf8');
    assert.match(src, /onShouldStartLoadWithRequest=\{onNavigate\}/);
    assert.match(src, /if \(isEngineMessage\(e\.nativeEvent\.url, baseUrl\)\) link\.receive/);
  });

  test('boot settings are injected first in <head>', () => {
    const doc = engineDocument('<html><head><meta charset="utf-8"></head><body></body></html>', { source: 'youtube' });
    assert.match(doc, /<head>\n<script>window\.SONARA_BOOT=\{"source":"youtube"\};<\/script><meta/);
    assert.match(engineDocument('<head></head>', { source: 'evil</script>' }), /"source":"local"/);
  });

  test('library helpers', () => {
    assert.equal(nameFromUri('content://com.android.externalstorage.documents/tree/primary%3AMusic%2FTechno'), 'Techno');
    assert.equal(nameFromUri('content://x/document/primary%3AMusic%2Fa.mp3'), 'a.mp3');
    const t = buildTrack({ relPath: 'House/Artist - Title.flac', ext: 'flac', tags: null });
    assert.equal(t.provider, 'local');
    assert.equal(t.artist, 'Artist');
    assert.match(t.id, /^[0-9a-f]{16}$/);
  });
});
