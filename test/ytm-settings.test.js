import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  SETTINGS_KEY, defaultSettings, defaultSource, clampSettings, clampSource, cleanArtists, isPlaylistId,
  sourceFromLink, loadSettings, saveSettings, sameSettings, MAX_ARTISTS,
} from '../extension-ytm/src/app/settings.js';
import { defaultSound } from '../src/audio/profiles.js';

class MapStorage {
  map = new Map();
  get(k) { return this.map.has(k) ? this.map.get(k) : null; }
  set(k, v) { this.map.set(k, v); }
}

// Mirrors B2's parseSourceUrl contract (urls.js) for the cases settings cares about.
function fakeParse(text) {
  if (/list=LM\b/.test(text) || text === 'LM') return { kind: 'liked' };
  const m = /list=([A-Za-z0-9_-]+)/.exec(text);
  if (m) return { kind: 'playlist', id: m[1] };
  const v = /[?&]v=([A-Za-z0-9_-]{11})/.exec(text);
  if (v) return { kind: 'video', id: v[1] };
  return null;
}

describe('ytm settings: defaults and clamping', () => {
  test('defaults: mood search, similar mode, default sound, club, intensity 0.5, mix tab', () => {
    const s = defaultSettings();
    assert.equal(s.v, 1);
    assert.deepEqual(s.source, defaultSource());
    assert.equal(s.source.kind, 'mood');
    assert.equal(s.source.mode, 'similar');
    assert.deepEqual(s.sound, defaultSound());
    assert.equal(s.mood, 'club');
    assert.equal(s.intensity, 0.5);
    assert.equal(s.text, '');
    assert.deepEqual(s.ui, { tab: 'mix', lang: 'auto' });
  });

  test('ui.lang: auto (browser language) by default; en / hu kept; anything else falls back to auto', () => {
    assert.equal(clampSettings({}).ui.lang, 'auto');
    assert.equal(clampSettings({ ui: { lang: 'hu' } }).ui.lang, 'hu');
    assert.equal(clampSettings({ ui: { lang: 'en', tab: 'music' } }).ui.lang, 'en');
    for (const bad of ['de', 'HU', 42, null, '']) assert.equal(clampSettings({ ui: { lang: bad } }).ui.lang, 'auto', String(bad));
  });

  test('clampSettings repairs garbage and keeps valid values', () => {
    const s = clampSettings({ mood: 'nope', intensity: 7, text: 42, ui: { tab: 'evil' }, sound: { volume: 9, eq: { bass: 40, mid: -40, treble: 3 } } });
    assert.equal(s.mood, 'club');
    assert.equal(s.intensity, 1);
    assert.equal(s.text, '');
    assert.equal(s.ui.tab, 'mix');
    assert.equal(s.sound.volume, 1);
    assert.equal(s.sound.eq.bass, 12);
    assert.equal(s.sound.eq.mid, -12);
    assert.equal(s.sound.eq.treble, 3);
    const ok = clampSettings({ mood: 'techno', intensity: 0.3, text: '  dark warehouse  ', ui: { tab: 'sound' } });
    assert.equal(ok.mood, 'techno');
    assert.equal(ok.intensity, 0.3);
    assert.equal(ok.text, 'dark warehouse');
    assert.equal(ok.ui.tab, 'sound');
    assert.deepEqual(clampSettings(null), clampSettings({}));
    assert.equal(clampSettings({ intensity: NaN }).intensity, 0.5);
  });

  test('text is capped at 300 characters', () => {
    assert.equal(clampSettings({ text: 'x'.repeat(1000) }).text.length, 300);
  });
});

describe('ytm settings: sources', () => {
  test('cleanArtists trims, collapses spaces, de-dupes case-insensitively and caps the list', () => {
    assert.deepEqual(cleanArtists([' Daft  Punk ', 'daft punk', '', null, 'Bicep', 42]), ['Daft Punk', 'Bicep']);
    const many = Array.from({ length: 40 }, (_, i) => `Artist ${i}`);
    assert.equal(cleanArtists(many).length, MAX_ARTISTS);
    assert.deepEqual(cleanArtists('nope'), []);
  });

  test('isPlaylistId', () => {
    assert.equal(isPlaylistId('PLx0sYbCqOb8TBPRdmBHs5Iftvv9TPboYG'), true);
    assert.equal(isPlaylistId('OLAK5uy_kXyz-123'), true);
    assert.equal(isPlaylistId('LM'), true);
    assert.equal(isPlaylistId('a'), false);
    assert.equal(isPlaylistId('PL<script>'), false);
    assert.equal(isPlaylistId(null), false);
  });

  test('clampSource falls back to mood search when a source lacks what it needs', () => {
    assert.equal(clampSource({ kind: 'playlist' }).kind, 'mood');
    assert.equal(clampSource({ kind: 'playlist', playlistId: 'PLabc123', playlistTitle: 'Run' }).kind, 'playlist');
    assert.equal(clampSource({ kind: 'link', link: 'x' }).kind, 'mood');
    assert.equal(clampSource({ kind: 'link', link: 'https://x?list=PLabc', playlistId: 'PLabc' }).kind, 'link');
    assert.equal(clampSource({ kind: 'artists', artists: [] }).kind, 'mood');
    assert.equal(clampSource({ kind: 'artists', artists: ['Bicep'] }).kind, 'artists');
    assert.equal(clampSource({ kind: 'liked' }).kind, 'liked');
    assert.equal(clampSource({ kind: 'weird' }).kind, 'mood');
    assert.equal(clampSource({ mode: 'stick' }).mode, 'stick');
    assert.equal(clampSource({ mode: 'other' }).mode, 'similar');
    assert.equal(clampSource({ playlistId: 'bad id!', playlistTitle: 'T' }).playlistTitle, null);
  });

  test('clampSource keeps fields of other kinds (switching back restores them)', () => {
    const s = clampSource({ kind: 'mood', artists: ['Bicep'], playlistId: 'PLabc123', playlistTitle: 'Run', link: 'https://l' });
    assert.deepEqual(s.artists, ['Bicep']);
    assert.equal(s.playlistId, 'PLabc123');
    assert.equal(s.link, 'https://l');
  });

  test('sourceFromLink: playlist, liked, single song, garbage, empty', () => {
    const pl = sourceFromLink('https://music.youtube.com/playlist?list=PLabc_123', fakeParse);
    assert.equal(pl.source.kind, 'link');
    assert.equal(pl.source.playlistId, 'PLabc_123');
    assert.equal(pl.source.link, 'https://music.youtube.com/playlist?list=PLabc_123');
    const liked = sourceFromLink('https://music.youtube.com/playlist?list=LM', fakeParse);
    assert.equal(liked.source.kind, 'liked');
    assert.match(sourceFromLink('https://www.youtube.com/watch?v=dQw4w9WgXcQ', fakeParse).error, /single song/);
    assert.match(sourceFromLink('hello', fakeParse).error, /doesn't look like/);
    assert.match(sourceFromLink('   ', fakeParse).error, /Paste/);
    assert.match(sourceFromLink('https://x?list=PLabc', () => { throw new Error('boom'); }).error, /doesn't look like/);
    assert.match(sourceFromLink('https://x?list=PLabc', null).error, /doesn't look like/);
  });

  test('sourceFromLink keeps the current mode and artists', () => {
    const cur = clampSource({ mode: 'stick', artists: ['Bicep'] });
    const r = sourceFromLink('https://music.youtube.com/playlist?list=PLabc_123', fakeParse, cur);
    assert.equal(r.source.mode, 'stick');
    assert.deepEqual(r.source.artists, ['Bicep']);
  });
});

describe('ytm settings: persistence', () => {
  test('save then load round-trips through a JSON string', () => {
    const st = new MapStorage();
    const s = { ...defaultSettings(), mood: 'house', intensity: 0.8, source: { kind: 'artists', artists: ['Bicep'], mode: 'stick' } };
    const saved = saveSettings(st, s);
    assert.equal(typeof st.get(SETTINGS_KEY), 'string');
    const back = loadSettings(st);
    assert.deepEqual(back, saved);
    assert.equal(back.mood, 'house');
    assert.equal(back.source.kind, 'artists');
    assert.ok(sameSettings(back, saved));
  });

  test('load tolerates missing, corrupt, object values and throwing storage', () => {
    assert.deepEqual(loadSettings(new MapStorage()), defaultSettings());
    const st = new MapStorage();
    st.set(SETTINGS_KEY, '{not json');
    assert.deepEqual(loadSettings(st), defaultSettings());
    st.set(SETTINGS_KEY, { mood: 'chill' });
    assert.equal(loadSettings(st).mood, 'chill');
    assert.deepEqual(loadSettings({ get() { throw new Error('x'); } }), defaultSettings());
    assert.deepEqual(loadSettings(null), defaultSettings());
  });

  test('save never throws when storage fails', () => {
    const s = saveSettings({ set() { throw new Error('quota'); } }, { mood: 'edm' });
    assert.equal(s.mood, 'edm');
  });
});

describe('ytm settings: AI planner (local AI)', () => {
  test('defaults: auto provider, automatic backend and model; version stays 1', async () => {
    const { defaultAi, clampAi, AI_PROVIDERS, AI_BACKENDS } = await import('../extension-ytm/src/app/settings.js');
    assert.deepEqual(defaultSettings().ai, { provider: 'auto', backend: 'auto', model: null });
    assert.deepEqual(defaultAi(), defaultSettings().ai);
    assert.equal(defaultSettings().v, 1);
    assert.deepEqual(AI_PROVIDERS, ['auto', 'local', 'builtin']);
    assert.deepEqual(AI_BACKENDS, ['auto', 'ollama', 'lmstudio']);
    assert.deepEqual(clampAi({ provider: 'local', backend: 'lmstudio', model: '  mistral-7b-instruct ' }), { provider: 'local', backend: 'lmstudio', model: 'mistral-7b-instruct' });
    assert.deepEqual(clampAi({ provider: 'claude', backend: 'openai', model: 'x'.repeat(201) }), defaultAi());
    assert.deepEqual(clampAi({ model: 42 }), defaultAi());
    assert.deepEqual(clampAi(null), defaultAi());
    assert.equal(clampAi({ model: '\u0000' }).model, null);
  });

  test('clampSettings keeps a valid ai block, repairs garbage, and old saved settings get the default', () => {
    assert.deepEqual(clampSettings({ ai: { provider: 'builtin', backend: 'ollama', model: 'qwen3:8b' } }).ai, { provider: 'builtin', backend: 'ollama', model: 'qwen3:8b' });
    assert.deepEqual(clampSettings({ ai: 'nope' }).ai, { provider: 'auto', backend: 'auto', model: null });
    const storage = new MapStorage();
    storage.set(SETTINGS_KEY, JSON.stringify({ v: 1, mood: 'techno' })); // saved before local AI existed
    assert.deepEqual(loadSettings(storage).ai, { provider: 'auto', backend: 'auto', model: null });
    const saved = saveSettings(storage, { ...defaultSettings(), ai: { provider: 'local', backend: 'auto', model: null } });
    assert.equal(JSON.parse(storage.get(SETTINGS_KEY)).ai.provider, 'local');
    assert.equal(saved.ai.provider, 'local');
  });
});
