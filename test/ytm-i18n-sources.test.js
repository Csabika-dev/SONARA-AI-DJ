// Hungarian panel text for music sources, YouTube Music errors, deck names and the Save-set box: nothing generic
// from the catalog or the YTM client may reach a Hungarian panel in English.
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createYtmCatalog } from '../extension-ytm/src/catalog/catalog.js';
import { createYtmApi } from '../extension-ytm/src/ytm/api.js';
import { sourceSummary } from '../extension-ytm/src/ui/format.js';
import { confirmText } from '../extension-ytm/src/ui/saveSet.js';
import { localSetTitle } from '../extension-ytm/src/app/controller.js';
import { setLang, t, errorText } from '../extension-ytm/src/i18n/index.js';
import { HU } from '../extension-ytm/src/i18n/strings.js';

afterEach(() => setLang('en'));

const item = (videoId, title = `Song ${videoId}`) => ({ videoId, title, artists: [{ name: 'Artist', id: null }], album: null, duration: 210, thumbnail: null, videoType: 'ATV' });
const many = (n, p) => [...Array(n)].map((_, i) => item(`${p}${String(i).padStart(11 - p.length, '0')}`));

function fakeApi(overrides = {}) {
  return {
    search: async (q) => many(10, `s${q.length % 10}`),
    playlist: async () => ({ title: 'Running Mix', count: 30, items: many(30, 'pl') }),
    liked: async () => ({ title: 'Liked songs', count: 12, items: many(12, 'lk') }),
    radio: async (id) => many(25, `r${id.slice(-3)}`),
    artistSongs: async (name) => many(6, `a${name.slice(0, 3)}`),
    libraryPlaylists: async () => [],
    signedIn: () => true,
    ...overrides,
  };
}

function catalogFor(source, api = fakeApi()) {
  return createYtmCatalog({ api, taste: null, cache: null, getSource: () => source, rng: () => 0.5 });
}

describe('sourceSummary in Hungarian with the catalog\'s real titles', () => {
  test('mood search (the default source) is named in Hungarian', async () => {
    const catalog = catalogFor({ kind: 'mood' });
    setLang('hu');
    const before = sourceSummary(catalog.sourceInfo());
    assert.doesNotMatch(before, /Mood search/);
    await catalog.discover({ genres: ['house'] });
    const s = sourceSummary(catalog.sourceInfo());
    assert.match(s, /^Hangulat szerinti keresés/);
    assert.doesNotMatch(s, /Mood search/);
  });

  test('Liked songs, artists (loading and loaded), radio and real playlist titles', async () => {
    const liked = catalogFor({ kind: 'liked' });
    await liked.discover({});
    setLang('hu');
    assert.match(sourceSummary(liked.sourceInfo()), /^Kedvelt dalok, 12 dal/);

    let release;
    const slow = catalogFor({ kind: 'artists', artists: ['Bicep'] }, fakeApi({ artistSongs: () => new Promise((r) => { release = r; }) }));
    const pending = slow.refreshSource();
    assert.equal(sourceSummary(slow.sourceInfo()), 'Betöltés: Kedvenc előadóid…');
    release(many(6, 'abi'));
    await pending;
    assert.match(sourceSummary(slow.sourceInfo()), /^Bicep, 6 dal/, 'artist names stay as they are');

    const radio = catalogFor({ kind: 'link', link: 'https://music.youtube.com/watch?v=abcdefghijk' }, fakeApi({ radio: async () => [item('zzzzzzzzzzz', 'Strobe')] }));
    await radio.refreshSource();
    assert.match(sourceSummary(radio.sourceInfo()), /^Rádió: Strobe/);

    const pl = catalogFor({ kind: 'playlist', playlistId: 'PLabcdefghijkl' });
    await pl.refreshSource();
    assert.match(sourceSummary(pl.sourceInfo()), /^Running Mix, 30 dal/);
    setLang('en');
    assert.match(sourceSummary(radio.sourceInfo()), /^Radio: Strobe/);
    assert.match(sourceSummary(liked.sourceInfo()), /^Liked songs, 12 songs/);
  });

  test('generic English titles without a key are never shown as names', () => {
    setLang('hu');
    assert.equal(sourceSummary({ kind: 'mood', title: 'Mood search' }), 'Hangulat szerinti keresés: a hangulathoz illő dalokat menet közben keresem');
    assert.equal(sourceSummary({ kind: 'liked', title: 'Liked songs', count: 120, analysed: 3 }), 'Kedvelt dalok, 120 dal, 3 elemezve');
    assert.equal(sourceSummary({ kind: 'artists', title: 'Artists I like', loading: true }), 'Betöltés: Kedvenc előadóid…');
  });
});

describe('YouTube Music errors in Hungarian', () => {
  const innertube = (json = {}, loggedIn = true) => ({ call: async () => json, config: () => ({ loggedIn }) });

  test('a private playlist link: the Music tab shows the Hungarian reason', async () => {
    const real = createYtmApi({ innertube: innertube({}) });
    const catalog = catalogFor({ kind: 'link', link: 'https://music.youtube.com/playlist?list=PLabcdefghijklmnop' }, fakeApi({ playlist: real.playlist }));
    await catalog.discover({});
    const info = catalog.sourceInfo();
    assert.match(info.error, /empty or private/, 'English stays for the log');
    setLang('hu');
    assert.equal(sourceSummary(info), 'Nem sikerült betölteni (Beillesztett lista): Ez a lista üres vagy privát');
  });

  test('bad links, artists without songs, Liked songs signed out', async () => {
    setLang('hu');
    const bad = catalogFor({ kind: 'link', link: 'https://example.com/nope' });
    await assert.rejects(bad.refreshSource());
    assert.match(sourceSummary(bad.sourceInfo()), /Ez a link nem YouTube Music-lista vagy -dal$/);

    const offline = Object.assign(new Error('Network error (search): failed to fetch'), { code: 'NETWORK' });
    const none = catalogFor({ kind: 'artists', artists: ['Nobody'] }, fakeApi({ artistSongs: async () => { throw offline; } }));
    await assert.rejects(none.refreshSource());
    assert.equal(sourceSummary(none.sourceInfo()), `Nem sikerült betölteni (Kedvenc előadóid): ${HU['err.ytm.network']}`);

    const out = createYtmApi({ innertube: innertube({}, false) });
    await assert.rejects(out.liked(), (e) => errorText(e) === HU['err.ytm.signInLiked']);
  });

  test('Save set errors are translated; English keeps its text', async () => {
    const api = createYtmApi({ innertube: innertube({}) });
    setLang('hu');
    await assert.rejects(api.createPlaylist({ title: 'x', videoIds: [] }), (e) => errorText(e) === HU['err.ytm.nothingToSave']);
    await assert.rejects(api.createPlaylist({ title: 'x', videoIds: ['abcdefghijk'] }), (e) => errorText(e) === HU['err.ytm.notCreated']);
    const refusing = createYtmApi({ innertube: { call: async () => { throw Object.assign(new Error('HTTP 401'), { code: 'AUTH' }); }, config: () => ({ loggedIn: true }) } });
    await assert.rejects(refusing.createPlaylist({ title: 'x', videoIds: ['abcdefghijk'] }), (e) => errorText(e) === HU['err.ytm.refusedSave']);
    const signedOut = createYtmApi({ innertube: innertube({}, false) });
    await assert.rejects(signedOut.createPlaylist({ title: 'x', videoIds: ['abcdefghijk'] }), (e) => errorText(e) === HU['err.signInSave']);
    setLang('en');
    await assert.rejects(api.createPlaylist({ title: 'x', videoIds: [] }), (e) => errorText(e) === 'This set has no YouTube Music tracks to save');
  });

  test('client errors with only a code are translated outside English', () => {
    const e = Object.assign(new Error('YouTube Music did not answer (search)'), { code: 'TIMEOUT' });
    assert.equal(errorText(e), 'YouTube Music did not answer (search)');
    setLang('hu');
    assert.equal(errorText(e), HU['err.ytm.timeout']);
    assert.equal(errorText(new Error('plain')), 'plain');
    assert.equal(errorText('already text'), 'already text');
  });
});

describe('Hungarian wording', () => {
  test('deck names read as names, not "the deck"', () => {
    setLang('hu');
    for (const [key, vars] of [['mix.deck', {}], ['mix.deckRole', { role: 'Élő' }], ['deck.overlayTitle', {}], ['notice.tapDeck', {}], ['notice.safeMode', {}]]) {
      const s = t(key, { deck: 'A', ...vars });
      assert.match(s, /Deck A/, key);
      assert.doesNotMatch(s, /(^|[\s:])A deck/, key);
    }
  });

  test('artists card description', () => {
    assert.equal(HU['music.artists.desc'], 'Ezeknek az előadóknak a dalai (a „Forrás + hasonlók” beállítással a hozzájuk hasonlók is).');
    assert.ok(HU['music.artists.desc'].includes(HU['music.similar']));
  });

  test('save confirmation has no nested parentheses', () => {
    setLang('hu');
    const s = confirmText({ youtube: 12, count: 14, repeats: 1, missing: 1 });
    assert.equal(s, 'Létrehozzak egy privát listát a YouTube Music-könyvtáradban? Tartalma: 12 szám (az újra lejátszott 1 szám csak egyszer kerül bele; 1 szám YouTube Music-azonosító nélkül kimarad).');
    assert.doesNotMatch(s, /\([^)]*\(/);
  });

  test('the pre-filled playlist name is Hungarian with the translated mood', () => {
    const set = { startedAt: new Date(2026, 11, 4, 22, 0).getTime(), mood: { id: 'late-night', label: 'Late Night' }, tracks: [] };
    assert.equal(localSetTitle(set), 'SONARA set · Late Night · 4 Dec 2026', 'English is unchanged');
    setLang('hu');
    const hu = localSetTitle(set);
    assert.match(hu, /^SONARA szett · Késő este · 2026/);
    assert.doesNotMatch(hu, /Late Night|Dec/);
    assert.equal(localSetTitle({ ...set, title: 'Péntek' }), 'Péntek');
    assert.match(localSetTitle({ mood: { id: 'custom', text: 'naplemente' } }), /^SONARA szett · naplemente$/);
  });
});
