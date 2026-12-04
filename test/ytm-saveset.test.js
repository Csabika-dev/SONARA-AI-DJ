// SONARA for YouTube Music: "Save set to YouTube Music" (private playlist via youtubei playlist/create) and
// "Copy as text": the request shape (fake fetch), the controller command (explicit confirmation only) and the panel.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createInnertube } from '../extension-ytm/src/ytm/innertube.js';
import { createYtmApi } from '../extension-ytm/src/ytm/api.js';
import { createApp } from '../extension-ytm/src/app/controller.js';
import { createBuilder } from '../extension-ytm/src/ui/h.js';
import { createSaveSetSection, confirmText } from '../extension-ytm/src/ui/saveSet.js';
import { createFakeDocument } from './ytm-helpers.js';

const sha1 = async (s) => createHash('sha1').update(s).digest('hex');
const flush = async (rounds = 40) => { for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r)); };
const vid = (i) => `v${String(i).padStart(10, '0')}`; // 11-character video ids

// ---------------------------------------------------------------------------------------------------------
// InnerTube request shape

function fakeWin({ loggedIn = true, cookie = 'SAPISID=AAA; __Secure-3PAPISID=CCC' } = {}) {
  const data = {
    INNERTUBE_CONTEXT: { client: { clientName: 'WEB_REMIX', clientVersion: '1.20261201.01.00', hl: 'en' } },
    INNERTUBE_CLIENT_VERSION: '1.20261201.01.00',
    INNERTUBE_CONTEXT_CLIENT_NAME: 67,
    INNERTUBE_API_KEY: 'KEY',
    LOGGED_IN: loggedIn,
    SESSION_INDEX: 0,
    DATASYNC_ID: 'USER||',
  };
  return { location: { origin: 'https://music.youtube.com' }, navigator: { language: 'en' }, document: { cookie }, ytcfg: { get: (k) => data[k] } };
}

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return handler(url, init, calls.length);
  };
  fn.calls = calls;
  return fn;
}

const okJson = (obj) => ({ ok: true, status: 200, json: async () => obj });
const timers = { setTimeout: (fn) => { setImmediate(fn); return 1; }, clearTimeout: () => {} };

function apiWith({ fetchImpl, win = fakeWin() }) {
  const innertube = createInnertube({ win, fetchImpl, sha1, timers, retryDelayMs: 0 });
  return createYtmApi({ innertube, log: () => {} });
}

describe('YT Music playlist/create request', () => {
  test('POST /youtubei/v1/playlist/create with SAPISIDHASH auth, PRIVATE, the videos in order', async () => {
    const fetchImpl = fakeFetch(() => okJson({ playlistId: 'PLsonara123' }));
    const api = apiWith({ fetchImpl });
    const r = await api.createPlaylist({ title: 'SONARA set · Club', description: 'Mixed by SONARA\n01. A - B 00:00', videoIds: [vid(1), 'bad', vid(2), vid(1)] });
    assert.deepEqual(r, { playlistId: 'PLsonara123', url: 'https://music.youtube.com/playlist?list=PLsonara123', added: 2, failed: 0 });
    assert.equal(fetchImpl.calls.length, 1);
    const [{ url, init, body }] = fetchImpl.calls;
    assert.equal(url, 'https://music.youtube.com/youtubei/v1/playlist/create?prettyPrint=false&key=KEY');
    assert.equal(init.method, 'POST');
    assert.equal(init.credentials, 'include');
    assert.match(init.headers.Authorization, /^SAPISIDHASH \d+_[0-9a-f]{40}_u SAPISID3PHASH /);
    assert.equal(init.headers['X-Origin'], 'https://music.youtube.com');
    assert.equal(init.headers['X-Goog-AuthUser'], '0');
    assert.equal(body.title, 'SONARA set · Club');
    assert.equal(body.description, 'Mixed by SONARA\n01. A - B 00:00');
    assert.equal(body.privacyStatus, 'PRIVATE');
    assert.deepEqual(body.videoIds, [vid(1), vid(2)], 'valid ids only, replays once');
    assert.equal(body.context.client.clientName, 'WEB_REMIX');
  });

  test('more than 100 tracks: the rest go through browse/edit_playlist in batches', async () => {
    const fetchImpl = fakeFetch((url) => okJson(url.includes('playlist/create') ? { playlistId: 'PLbig' } : { status: 'STATUS_SUCCEEDED' }));
    const api = apiWith({ fetchImpl });
    const ids = Array.from({ length: 230 }, (_, i) => vid(i));
    const r = await api.createPlaylist({ title: 'Long set', videoIds: ids });
    assert.equal(r.added, 230);
    assert.deepEqual(fetchImpl.calls.map((c) => new URL(c.url).pathname), [
      '/youtubei/v1/playlist/create', '/youtubei/v1/browse/edit_playlist', '/youtubei/v1/browse/edit_playlist',
    ]);
    assert.equal(fetchImpl.calls[0].body.videoIds.length, 100);
    const add = fetchImpl.calls[1].body;
    assert.equal(add.playlistId, 'PLbig');
    assert.equal(add.actions.length, 100);
    assert.deepEqual(add.actions[0], { action: 'ACTION_ADD_VIDEO', addedVideoId: vid(100) });
    assert.equal(fetchImpl.calls[2].body.actions.length, 30);
    assert.equal(fetchImpl.calls[2].body.actions.at(-1).addedVideoId, vid(229));
  });

  test('a failed batch is reported, not thrown (the playlist exists already)', async () => {
    const fetchImpl = fakeFetch((url) => (url.includes('playlist/create') ? okJson({ playlistId: 'PLx' }) : { ok: false, status: 400, json: async () => ({}) }));
    const r = await apiWith({ fetchImpl }).createPlaylist({ title: 't', videoIds: Array.from({ length: 120 }, (_, i) => vid(i)) });
    assert.deepEqual([r.added, r.failed], [100, 20]);
  });

  test('never retried: a lost answer must not create a second playlist', async () => {
    const fetchImpl = fakeFetch(() => { throw new Error('connection reset'); });
    await assert.rejects(apiWith({ fetchImpl }).createPlaylist({ title: 't', videoIds: [vid(1)] }), /Network error/);
    assert.equal(fetchImpl.calls.length, 1);
    const server = fakeFetch(() => ({ ok: false, status: 503, json: async () => ({}) }));
    await assert.rejects(apiWith({ fetchImpl: server }).createPlaylist({ title: 't', videoIds: [vid(1)] }), /HTTP 503/);
    assert.equal(server.calls.length, 1);
  });

  test('signed out, nothing to save, or no playlist id in the answer', async () => {
    const fetchImpl = fakeFetch(() => okJson({}));
    await assert.rejects(apiWith({ fetchImpl, win: fakeWin({ loggedIn: false, cookie: '' }) }).createPlaylist({ title: 't', videoIds: [vid(1)] }), (e) => e.code === 'AUTH');
    await assert.rejects(apiWith({ fetchImpl }).createPlaylist({ title: 't', videoIds: ['nope'] }), /no YouTube Music tracks/);
    assert.equal(fetchImpl.calls.length, 0);
    await assert.rejects(apiWith({ fetchImpl }).createPlaylist({ title: 't', videoIds: [vid(1)] }), (e) => e.code === 'BAD_RESPONSE');
  });
});

// ---------------------------------------------------------------------------------------------------------
// Controller: setlistInfo and saveSetToYtm

function makeTrack(id) {
  return {
    id, videoId: id, provider: 'youtube', title: `Song ${id}`, artist: `Artist ${id}`, duration: 300, genres: ['house'],
    bpm: 124, key: '8A', energy: 0.6, danceability: 0.7, popularity: 0.5, estimated: false,
    structure: { beatOffset: 0, introEnd: 16, outroStart: 240, drops: [], breakdowns: [], phraseBeats: 32 },
  };
}

class FakePerformer {
  capabilities = { tempo: true, eq: true, fx: true };
  decks = { A: { track: null, pos: 0, playing: false }, B: { track: null, pos: 0, playing: false } };
  async load(deck, track, { cue = 0 } = {}) { this.decks[deck] = { track, pos: cue, playing: false }; }
  play(deck) { this.decks[deck].playing = true; }
  pause() {}
  resume() {}
  stop(deck) { this.decks[deck].playing = false; }
  position(deck) { return this.decks[deck].pos; }
  duration(deck) { return this.decks[deck].track?.duration ?? 0; }
  isPlaying(deck) { return this.decks[deck].playing; }
  async runTransition(plan, { from, to }) { this.decks[to].playing = true; this.decks[to].pos = plan.inCue; this.decks[from].playing = false; }
  automate() {}
  onError() {}
  onEnded() {}
  setSound() {}
  setVolume() {}
  deckInfo(deck) { return { videoId: this.decks[deck].track?.videoId ?? null, rate: 1, playing: this.decks[deck].playing }; }
}

function makeEnv({ signedIn = true } = {}) {
  let t = 1_000_000;
  const jobs = [];
  const made = { performers: [], creates: [], uis: [] };
  const env = { signedIn, made };
  const storageMap = new Map();
  const deps = {
    now: () => t,
    setTimeout: (fn, ms) => { jobs.push({ fn, at: t + ms }); return jobs.length; },
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    console: { debug() {}, warn() {} },
    createStorageClient: () => ({
      ready: async () => ({ extBase: null, version: '0' }),
      get: (k) => storageMap.get(k) ?? null, set: (k, v) => storageMap.set(k, v),
      getAsync: async (k) => storageMap.get(k) ?? null, setAsync: async (k, v) => storageMap.set(k, v), remove: async () => {},
    }),
    makeSecret: () => '0123456789abcdef0123456789abcdef',
    mountUi: (opts) => {
      const ui = { opts, states: [], update(s) { this.states.push(s); }, setOpen() {}, showDock() {}, deckMount: () => ({}), hiddenMount: () => ({}), destroy() {} };
      made.uis.push(ui);
      return ui;
    },
    createInnertube: () => ({}),
    createYtmApi: () => ({
      signedIn: () => env.signedIn,
      libraryPlaylists: async () => [],
      createPlaylist: async (args) => {
        made.creates.push(args);
        return { playlistId: 'PLnew', url: 'https://music.youtube.com/playlist?list=PLnew', added: args.videoIds.length, failed: 0 };
      },
    }),
    createTasteStore: () => ({ feedback() {}, setSeeds() {}, decay() {}, async flush() {} }),
    createAnalysisCache: () => ({ get: async () => null }),
    createYtmCatalog: () => {
      const pool = Array.from({ length: 10 }, (_, i) => makeTrack(vid(i)));
      return {
        id: 'youtube-music',
        capabilities: { tempo: true, eq: true, fx: true },
        discover: async (target, { exclude }) => pool.filter((x) => !exclude.has(x.id)).map((x) => ({ ...x })),
        prepare: async (track) => ({ ...track }),
        sourceInfo: () => ({ kind: 'mood', title: null, count: 10, loading: false, error: null }),
      };
    },
    createPrelistener: () => ({ analyze: async () => null }),
    createDeckController: () => ({ init: async () => {}, resumeAudio: async () => ({ A: 'running', B: 'running' }), on: () => () => {}, state: () => ({}), dispose() {} }),
    createYtmPerformer: () => { const p = new FakePerformer(); made.performers.push(p); return p; },
    createHostGuard: () => ({ engage() {}, release() {} }),
    createAnalyzerClient: () => ({}),
  };
  env.app = createApp({ win: { addEventListener() {}, removeEventListener() {} }, doc: {}, deps });
  env.advance = (ms) => { t += ms; };
  return env;
}

async function playing(opts) {
  const env = makeEnv(opts);
  await env.app.init();
  await env.app.dispatch('openPanel');
  await flush();
  await env.app.dispatch('start', { mood: 'house' });
  await flush();
  // Mix into a second track.
  env.advance(200_000);
  const p = env.made.performers.at(-1);
  const live = ['A', 'B'].find((d) => p.decks[d].playing);
  p.decks[live].pos = 295;
  env.app._internals().tick();
  await flush();
  return env;
}

describe('ytm controller: save this set', () => {
  test('setlistInfo gives the text, the title and the counts; state carries the count', async () => {
    const env = await playing();
    const r = await env.app.dispatch('setlistInfo');
    assert.equal(r.ok, true);
    assert.equal(r.count, 2);
    assert.equal(r.youtube, 2);
    assert.match(r.title, /^SONARA set · House · /);
    assert.match(r.text, /^01\. Artist v\d+ - Song v\d+ \(124 BPM, 8A\) 00:00$/m);
    assert.match(r.text, /^02\. .* 03:20 \[[A-Z][a-z ]+\]$/m);
    assert.equal(env.app.getState().setlist.count, 2);
  });

  test('nothing is created without the explicit confirmation', async () => {
    const env = await playing();
    for (const args of [{}, { confirmed: 'yes' }, { confirmed: 1 }]) {
      const r = await env.app.dispatch('saveSetToYtm', args);
      assert.equal(r.ok, false);
    }
    assert.equal(env.made.creates.length, 0);
  });

  test('confirmed: one private playlist with the set, its tracklist as description', async () => {
    const env = await playing();
    const r = await env.app.dispatch('saveSetToYtm', { title: '  Friday  ', confirmed: true });
    assert.equal(r.ok, true);
    assert.equal(r.url, 'https://music.youtube.com/playlist?list=PLnew');
    assert.equal(env.made.creates.length, 1);
    const [args] = env.made.creates;
    assert.equal(args.title, 'Friday');
    assert.equal(args.videoIds.length, 2);
    assert.match(args.description, /^Mixed by SONARA/);
    assert.match(args.description, /01\. Artist/);
    // Default title when none is given.
    await env.app.dispatch('saveSetToYtm', { confirmed: true });
    assert.match(env.made.creates[1].title, /^SONARA set · House/);
  });

  test('signed out or nothing played: a clear error, no request', async () => {
    const env = await playing({ signedIn: false });
    const r = await env.app.dispatch('saveSetToYtm', { confirmed: true });
    assert.equal(r.ok, false);
    assert.match(r.error, /Sign in/);
    const idle = makeEnv();
    await idle.app.init();
    const r2 = await idle.app.dispatch('saveSetToYtm', { confirmed: true });
    assert.match(r2.error, /Nothing to save/);
    assert.equal(env.made.creates.length + idle.made.creates.length, 0);
  });

  test('setlistInfo splits replays from missing ids', async () => {
    const env = await playing();
    const r = await env.app.dispatch('setlistInfo');
    assert.equal(r.repeats, 0);
    assert.equal(r.missing, 0);
  });

  test('saves only the tracks the user confirmed, even when more played since', async () => {
    const env = await playing();
    const info = await env.app.dispatch('setlistInfo');
    assert.equal(info.count, 2);
    // The set keeps playing while the confirmation is open: a third track starts.
    env.advance(200_000);
    const p = env.made.performers.at(-1);
    p.decks[['A', 'B'].find((d) => p.decks[d].playing)].pos = 295;
    env.app._internals().tick();
    await flush();
    assert.equal((await env.app.dispatch('setlistInfo')).count, 3);
    const r = await env.app.dispatch('saveSetToYtm', { confirmed: true, upTo: info.count });
    assert.equal(r.ok, true);
    const [args] = env.made.creates;
    assert.equal(args.videoIds.length, 2);
    assert.doesNotMatch(args.description, /^03\. /m);
    // Without upTo (older panel), the whole set goes in.
    await env.app.dispatch('saveSetToYtm', { confirmed: true });
    assert.equal(env.made.creates[1].videoIds.length, 3);
  });

  test('the tracklist survives Stop', async () => {
    const env = await playing();
    await env.app.dispatch('stop');
    assert.equal((await env.app.dispatch('setlistInfo')).count, 2);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Panel section

function section({ info, save = async () => ({ ok: true, title: 'My set', added: 3, failed: 0, url: 'https://music.youtube.com/playlist?list=PLz' }), clipboard } = {}) {
  const doc = createFakeDocument();
  const b = createBuilder(doc);
  const requests = [];
  const request = async (cmd, args) => {
    requests.push([cmd, args]);
    if (cmd === 'setlistInfo') return { ok: true, title: 'SONARA set · Club', count: 4, youtube: 3, text: '01. A - B 00:00\n', running: false, ...info };
    if (cmd === 'saveSetToYtm') return save(args);
    return { ok: false };
  };
  const s = createSaveSetSection(b, { request, clipboard });
  return { s, requests };
}

describe('panel: Save this set', () => {
  test('confirm text names the track count (and what is left out)', () => {
    assert.equal(confirmText({ youtube: 1, count: 1 }), 'Create a private playlist with 1 track in your YouTube Music library?');
    assert.match(confirmText({ youtube: 3, count: 4, repeats: 0, missing: 1 }), /with 3 tracks .*\(1 track without a YouTube Music id left out\.\)$/);
  });

  test('replays are named as replays, not as missing ids', () => {
    const t = confirmText({ youtube: 11, count: 12, repeats: 1, missing: 0 });
    assert.match(t, /with 11 tracks .*\(1 track that played again is in it once\.\)$/);
    assert.doesNotMatch(t, /YouTube Music id/);
    assert.match(confirmText({ youtube: 3, count: 6, repeats: 2, missing: 1 }),
      /\(2 tracks that played again are in it once; 1 track without a YouTube Music id left out\.\)$/);
    assert.equal(confirmText({ youtube: 2, count: 2, repeats: 0, missing: 0 }), 'Create a private playlist with 2 tracks in your YouTube Music library?');
  });

  test('buttons follow the state', () => {
    const { s } = section();
    s.update({ setlist: { count: 0 }, signedIn: true });
    assert.equal(s.copyBtn.disabled, true);
    assert.equal(s.saveBtn.disabled, true);
    s.update({ setlist: { count: 3 }, signedIn: false });
    assert.equal(s.copyBtn.disabled, false);
    assert.equal(s.saveBtn.disabled, true, 'saving needs a sign-in');
    s.update({ setlist: { count: 3, saving: true }, signedIn: true });
    assert.equal(s.saveBtn.disabled, true);
    s.update({ setlist: { count: 3 }, signedIn: true });
    assert.equal(s.saveBtn.disabled, false);
  });

  test('two clicks: the first only shows the name and count, the second saves with confirmed: true', async () => {
    const { s, requests } = section();
    s.update({ setlist: { count: 4 }, signedIn: true });
    s.saveBtn.click();
    await flush();
    assert.deepEqual(requests.map((r) => r[0]), ['setlistInfo']);
    assert.equal(s.confirmBox.hidden, false);
    assert.equal(s.nameInput.value, 'SONARA set · Club');
    assert.match(s.question.textContent, /private playlist with 3 tracks/);
    s.nameInput.value = 'Friday';
    s.createBtn.click();
    await flush();
    assert.deepEqual(requests.at(-1), ['saveSetToYtm', { title: 'Friday', confirmed: true, upTo: 4 }], 'saves the count it showed');
    assert.equal(s.confirmBox.hidden, true);
    assert.match(s.result.textContent, /Saved "My set" \(3 tracks, private\)/);
    assert.equal(s.link.hidden, false);
    assert.equal(s.link.getAttribute('href'), 'https://music.youtube.com/playlist?list=PLz');
  });

  test('cancel sends nothing', async () => {
    const { s, requests } = section();
    s.update({ setlist: { count: 4 }, signedIn: true });
    s.saveBtn.click();
    await flush();
    s.cancelBtn.click();
    assert.equal(s.confirmBox.hidden, true);
    assert.ok(!requests.some((r) => r[0] === 'saveSetToYtm'));
  });

  test('copy uses the clipboard; without one the text is shown to copy by hand', async () => {
    const written = [];
    const ok = section({ clipboard: { writeText: async (t) => { written.push(t); } } });
    ok.s.update({ setlist: { count: 4 }, signedIn: false });
    ok.s.copyBtn.click();
    await flush();
    assert.deepEqual(written, ['01. A - B 00:00\n']);
    assert.match(ok.s.result.textContent, /Copied 4 tracks/);

    const none = section({ clipboard: { writeText: async () => { throw new Error('denied'); } } });
    none.s.update({ setlist: { count: 4 }, signedIn: false });
    none.s.copyBtn.click();
    await flush();
    assert.equal(none.s.fallback.hidden, false);
    assert.equal(none.s.fallback.value, '01. A - B 00:00\n');
  });
});
