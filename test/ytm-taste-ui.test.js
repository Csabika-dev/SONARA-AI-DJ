// Taste learning in SONARA for YouTube Music: the opt-in YouTube Music like request, the taste options in settings,
// and the pure helpers behind the Mix tab ("Listening ahead", panel shortcuts, learned counts, AI planner heading).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createInnertube } from '../extension-ytm/src/ytm/innertube.js';
import { createYtmApi } from '../extension-ytm/src/ytm/api.js';
import {
  aheadText, learnedText, matchShortcut, PANEL_SHORTCUTS, SHORTCUTS,
} from '../extension-ytm/src/ui/format.js';
import { aiSummary } from '../extension-ytm/src/ui/aiSection.js';
import {
  defaultSettings, clampSettings, clampTasteOptions, loadSettings, saveSettings, SETTINGS_KEY,
} from '../extension-ytm/src/app/settings.js';

const sha1 = async (s) => createHash('sha1').update(s).digest('hex');
const VID = 'abcdefghijk';

function fakeWin({ loggedIn = true, cookie = 'SAPISID=AAA; __Secure-3PAPISID=CCC' } = {}) {
  const data = {
    INNERTUBE_CONTEXT: { client: { clientName: 'WEB_REMIX', clientVersion: '1.20261201.01.00', hl: 'en' } },
    INNERTUBE_CLIENT_VERSION: '1.20261201.01.00',
    INNERTUBE_CONTEXT_CLIENT_NAME: 67,
    INNERTUBE_API_KEY: 'KEY',
    LOGGED_IN: loggedIn,
    SESSION_INDEX: 0,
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
const apiWith = ({ fetchImpl, win = fakeWin() }) => createYtmApi({ innertube: createInnertube({ win, fetchImpl, sha1, timers, retryDelayMs: 0 }), log: () => {} });

describe('YT Music like/like request (opt-in "Also like it on YouTube Music")', () => {
  test('POST /youtubei/v1/like/like with the video id and SAPISIDHASH auth', async () => {
    const fetchImpl = fakeFetch(() => okJson({}));
    const r = await apiWith({ fetchImpl }).likeSong(VID);
    assert.deepEqual(r, { ok: true });
    assert.equal(fetchImpl.calls.length, 1);
    const [{ url, init, body }] = fetchImpl.calls;
    assert.equal(url, 'https://music.youtube.com/youtubei/v1/like/like?prettyPrint=false&key=KEY');
    assert.equal(init.method, 'POST');
    assert.match(init.headers.Authorization, /^SAPISIDHASH /);
    assert.deepEqual(body.target, { videoId: VID });
    assert.equal(body.context.client.clientName, 'WEB_REMIX');
  });

  test('signed out or a bad id: no request; failures are never retried', async () => {
    const fetchImpl = fakeFetch(() => okJson({}));
    await assert.rejects(apiWith({ fetchImpl, win: fakeWin({ loggedIn: false, cookie: '' }) }).likeSong(VID), (e) => e.code === 'AUTH');
    await assert.rejects(apiWith({ fetchImpl }).likeSong('nope'), /Invalid video id/);
    assert.equal(fetchImpl.calls.length, 0);
    const server = fakeFetch(() => ({ ok: false, status: 503, json: async () => ({}) }));
    await assert.rejects(apiWith({ fetchImpl: server }).likeSong(VID), /HTTP 503/);
    assert.equal(server.calls.length, 1, 'not retried');
  });
});

describe('ytm settings: taste options', () => {
  test('"Also like it on YouTube Music" is off by default and only true when set to exactly true', () => {
    assert.deepEqual(defaultSettings().taste, { likeOnYtm: false });
    assert.deepEqual(clampSettings({}).taste, { likeOnYtm: false });
    assert.deepEqual(clampTasteOptions({ likeOnYtm: 'yes' }), { likeOnYtm: false });
    assert.deepEqual(clampTasteOptions(null), { likeOnYtm: false });
    assert.deepEqual(clampTasteOptions({ likeOnYtm: true, extra: 1 }), { likeOnYtm: true });
    const map = new Map();
    const storage = { get: (k) => map.get(k) ?? null, set: (k, v) => map.set(k, v) };
    saveSettings(storage, { ...defaultSettings(), taste: { likeOnYtm: true } });
    assert.equal(JSON.parse(map.get(SETTINGS_KEY)).taste.likeOnYtm, true);
    assert.equal(loadSettings(storage).taste.likeOnYtm, true);
  });
});

describe('ytm format: listening ahead', () => {
  test('every phase reads in plain words', () => {
    assert.deepEqual(aheadText(null), { text: '', fraction: null, busy: false });
    assert.deepEqual(aheadText({ phase: 'idle' }), { text: '', fraction: null, busy: false });
    assert.deepEqual(aheadText({ phase: 'choosing' }), { text: 'Choosing the next track', fraction: null, busy: true });
    assert.deepEqual(aheadText({ phase: 'listening', fraction: 0.426, title: 'Opus' }), { text: 'Listening ahead to "Opus" · 43 %', fraction: 0.426, busy: true });
    assert.equal(aheadText({ phase: 'listening', fraction: 7 }).fraction, 1, 'clamped');
    assert.equal(aheadText({ phase: 'listening' }).text, 'Listening ahead · 0 %');
    assert.match(aheadText({ phase: 'analysing', title: 'Opus' }).text, /working out the beat and key/);
    assert.deepEqual(aheadText({ phase: 'ready', bpm: 126.2, key: '8A' }), { text: 'Ready: 126 BPM · 8A', fraction: 1, busy: false });
    assert.equal(aheadText({ phase: 'ready', bpm: 126, key: '8A', partial: true }).text, 'Ready: 126 BPM · 8A (partly listened)');
    assert.equal(aheadText({ phase: 'ready' }).text, 'Ready');
    assert.deepEqual(aheadText({ phase: 'estimated', bpm: 126, key: '8A' }), { text: 'Estimated: ~126 BPM · 8A', fraction: null, busy: false });
    assert.equal(aheadText({ phase: 'estimated' }).text, 'Estimated (not listened ahead)');
    assert.equal(aheadText({ phase: 'live', fraction: 0.5 }).text, 'Listening to the end of this track · 50 %');
  });
});

describe('ytm format: panel shortcuts and learned counts', () => {
  const ev = (o) => ({ altKey: false, shiftKey: false, ctrlKey: false, metaKey: false, repeat: false, ...o });

  test('L / D / X / N only while the open panel has focus, without modifiers, never while typing', () => {
    assert.deepEqual(PANEL_SHORTCUTS.map((s) => s.cmd), ['like', 'dislike', 'ban', 'skip']);
    const on = { panelOpen: true, panelFocused: true };
    assert.equal(matchShortcut(ev({ key: 'l', code: 'KeyL' }), on), 'like');
    assert.equal(matchShortcut(ev({ key: 'D', code: 'KeyD' }), on), 'dislike');
    assert.equal(matchShortcut(ev({ key: 'x' }), on), 'ban');
    assert.equal(matchShortcut(ev({ key: 'n', code: 'KeyN' }), on), 'skip');
    assert.equal(matchShortcut(ev({ key: 'q', code: 'KeyQ' }), on), null);
    assert.equal(matchShortcut(ev({ key: 'l', code: 'KeyL' })), null, 'page focus');
    assert.equal(matchShortcut(ev({ key: 'l', code: 'KeyL' }), { panelOpen: false, panelFocused: true }), null, 'closed panel');
    assert.equal(matchShortcut(ev({ key: 'l', code: 'KeyL' }), { ...on, typing: true }), null, 'typing');
    assert.equal(matchShortcut(ev({ key: 'l', code: 'KeyL', ctrlKey: true }), on), null, 'Ctrl+L is the browser\'s');
    assert.equal(matchShortcut(ev({ key: 'l', code: 'KeyL', repeat: true }), on), null, 'held key');
    // Alt+Shift shortcuts still work with the panel focused.
    assert.equal(matchShortcut(ev({ key: 'D', code: 'KeyD', altKey: true, shiftKey: true }), on), 'togglePanel');
    assert.equal(matchShortcut(ev({ key: 'Escape' }), on), 'closePanel');
    assert.equal(SHORTCUTS.length, 5, 'the page-wide shortcuts are unchanged');
  });

  test('learnedText', () => {
    assert.match(learnedText(null), /Nothing yet/);
    assert.match(learnedText({ liked: 0, disliked: 0, banned: 0 }), /Nothing yet/);
    assert.equal(learnedText({ liked: 2, disliked: 0, banned: 1 }), '2 liked · 1 never play');
  });

  test('aiSummary: one short status for the collapsed AI planner heading', () => {
    assert.equal(aiSummary({}), '');
    assert.equal(aiSummary({ provider: 'builtin' }), 'Built-in (no AI)');
    assert.equal(aiSummary({ provider: 'auto', permission: false }), 'Not allowed yet');
    assert.equal(aiSummary({ provider: 'auto', detecting: true }), 'Looking for local AI…');
    assert.equal(aiSummary({ provider: 'auto', selected: { backend: 'ollama', model: 'qwen3:8b' } }), 'Local AI: qwen3:8b');
    assert.equal(aiSummary({ provider: 'auto', model: 'llama3.1:8b', selected: { backend: 'ollama', model: 'qwen3:8b' } }), 'Local AI: llama3.1:8b');
    assert.equal(aiSummary({ provider: 'auto', status: { ollama: { running: false } } }), 'Free AI not set up yet (built-in planner)');
    assert.equal(aiSummary({ provider: 'auto', setup: 'checking', status: { ollama: { running: false } } }), 'Looking for local AI…');
    assert.equal(aiSummary({ provider: 'auto', testing: true }), 'Testing…');
    assert.equal(aiSummary({ provider: 'local' }), 'Local AI');
  });
});
