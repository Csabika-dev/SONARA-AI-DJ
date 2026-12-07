// Run: node --test mobile/modules/sonara-auto/test/
// The JS wrapper of the local SonaraAuto module (pure core, tested with a fake native module) and static checks
// of the Android side (Kotlin is compiled only in an Android build).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMMAND_TYPES,
  LABEL_KEYS,
  MAX_MOODS,
  MAX_MS,
  cleanText,
  cleanUrl,
  createSonaraAuto,
  normalizeCommand,
  normalizeLabels,
  normalizeMoods,
  normalizeNowPlaying,
  normalizePlaybackState,
  nextMoodId,
  toMs,
} from '../src/core.js';

const MOD = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => readFileSync(join(MOD, ...p), 'utf8');
const ANDROID = join(MOD, 'android', 'src', 'main');
const KT_DIR = join(ANDROID, 'java', 'expo', 'modules', 'sonaraauto');

const kt = (name) => readFileSync(join(KT_DIR, name), 'utf8');
const RES = join(ANDROID, 'res');
function resFiles() {
  const out = [];
  for (const dir of readdirSync(RES)) {
    for (const f of readdirSync(join(RES, dir))) out.push(join('android', 'src', 'main', 'res', dir, f));
  }
  return out;
}

/** Hue in degrees of a #RRGGBB / #AARRGGBB colour, or null for greys (white, black). */
function hueOf(hex) {
  const h = hex.replace('#', '');
  const rgb = h.length === 8 ? h.slice(2) : h;
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(rgb.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max - min < 0.02) return null;
  const d = max - min;
  let hue;
  if (max === r) hue = ((g - b) / d) % 6;
  else if (max === g) hue = (b - r) / d + 2;
  else hue = (r - g) / d + 4;
  return (hue * 60 + 360) % 360;
}

/** The same normalisation as SonaraAutoBus.norm (lower case, no accents, '&' as 'and', single spaces). */
function norm(s) {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Mn}+/gu, '')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function fakeNative() {
  const calls = [];
  const handlers = new Map();
  return {
    calls,
    handlers,
    setMoods: (v) => calls.push(['setMoods', v]),
    setNowPlaying: (v) => calls.push(['setNowPlaying', v]),
    setPlaybackState: (v) => calls.push(['setPlaybackState', v]),
    setLabels: (v) => calls.push(['setLabels', v]),
    setCurrentMood: (v) => calls.push(['setCurrentMood', v]),
    addListener(name, fn) {
      if (!handlers.has(name)) handlers.set(name, new Set());
      handlers.get(name).add(fn);
      return { remove: () => handlers.get(name).delete(fn) };
    },
    emit(name, body) {
      for (const fn of handlers.get(name) || []) fn(body);
    },
  };
}

describe('normalisers', () => {
  test('cleanText trims, collapses whitespace, drops control characters and cuts long text', () => {
    assert.equal(cleanText('  Deep \n\t House  '), 'Deep House');
    assert.equal(cleanText('a\u0000b'), 'a b');
    assert.equal(cleanText(42), '42');
    assert.equal(cleanText(NaN), '');
    assert.equal(cleanText(null), '');
    assert.equal(cleanText({}), '');
    assert.equal(cleanText('x'.repeat(500)).length, 200);
    assert.equal(cleanText('abcdef', 3), 'abc');
  });

  test('cleanUrl keeps http(s) only', () => {
    assert.equal(cleanUrl('https://i.ytimg.com/vi/x/hq.jpg'), 'https://i.ytimg.com/vi/x/hq.jpg');
    assert.equal(cleanUrl(' http://192.168.1.5:4870/art/1 '), 'http://192.168.1.5:4870/art/1');
    for (const bad of ['javascript:alert(1)', 'file:///sdcard/a.jpg', 'content://x', 'data:image/png;base64,AA', 'https://a b', '', 3, null]) {
      assert.equal(cleanUrl(bad), '', String(bad));
    }
    assert.equal(cleanUrl('https://a/' + 'x'.repeat(3000)), '');
  });

  test('toMs prefers milliseconds, accepts seconds, clamps', () => {
    assert.equal(toMs(1500, 99), 1500);
    assert.equal(toMs(undefined, 2.5), 2500);
    assert.equal(toMs(-1, 3), 0);
    assert.equal(toMs(NaN, NaN), 0);
    assert.equal(toMs(Infinity), 0);
    assert.equal(toMs(MAX_MS * 10), MAX_MS);
  });

  test('normalizeMoods accepts the app MOODS shape (label/hint), dedupes and caps the list', () => {
    const moods = normalizeMoods([
      { id: 'chill', label: 'Chill', hint: 'Laid back' },
      { id: 'chill', label: 'Duplicate' },
      { id: 'party', name: 'Party', subtitle: 'Peak time', artworkUrl: 'javascript:x' },
      { label: 'no id' },
      null,
      'focus',
      { id: 'focus' },
    ]);
    assert.deepEqual(moods, [
      { id: 'chill', name: 'Chill', subtitle: 'Laid back', artworkUrl: '' },
      { id: 'party', name: 'Party', subtitle: 'Peak time', artworkUrl: '' },
      { id: 'focus', name: 'focus', subtitle: '', artworkUrl: '' },
    ]);
    assert.equal(normalizeMoods(Array.from({ length: 80 }, (_, i) => ({ id: `m${i}` }))).length, MAX_MOODS);
    assert.deepEqual(normalizeMoods('nope'), []);
  });

  test('normalizeNowPlaying maps seconds and ms, needs a title or an artist', () => {
    assert.deepEqual(
      normalizeNowPlaying({ title: 'Song', artist: 'Band', artworkUrl: 'https://x/y.jpg', duration: 200.4 }),
      { id: 'Song—Band', title: 'Song', artist: 'Band', album: '', artworkUrl: 'https://x/y.jpg', durationMs: 200400 }
    );
    assert.equal(normalizeNowPlaying({ id: 't1', title: 'A', durationMs: 1000, duration: 5 }).durationMs, 1000);
    assert.equal(normalizeNowPlaying({ title: 'A', artwork: 'https://x/a.png' }).artworkUrl, 'https://x/a.png');
    assert.equal(normalizeNowPlaying({ title: '  ', artist: '' }), null);
    assert.equal(normalizeNowPlaying(null), null);
    assert.equal(normalizeNowPlaying([]), null);
  });

  test('normalizePlaybackState', () => {
    assert.deepEqual(normalizePlaybackState({ playing: true, position: 12.5 }), { playing: true, positionMs: 12500 });
    assert.deepEqual(normalizePlaybackState({ playing: 'yes', positionMs: 10 }), { playing: false, positionMs: 10 });
    assert.deepEqual(normalizePlaybackState(undefined), { playing: false, positionMs: 0 });
  });

  test('normalizeCommand accepts the five command types only', () => {
    assert.deepEqual([...COMMAND_TYPES].sort(), ['mood', 'next', 'pause', 'play', 'previous']);
    for (const type of ['play', 'pause', 'next', 'previous']) assert.deepEqual(normalizeCommand({ type }), { type });
    assert.deepEqual(normalizeCommand({ type: 'mood', moodId: ' chill ' }), { type: 'mood', moodId: 'chill' });
    assert.equal(normalizeCommand({ type: 'mood' }), null);
    assert.equal(normalizeCommand({ type: 'stop' }), null);
    assert.equal(normalizeCommand({ type: 'play', moodId: 'x' }).moodId, undefined);
    assert.equal(normalizeCommand('play'), null);
  });

  test('normalizeLabels keeps known, non-empty keys', () => {
    assert.deepEqual(normalizeLabels({ moods: 'Hangulatok', nowPlaying: 'Most szól', extra: 'x', openApp: '' }), {
      moods: 'Hangulatok',
      nowPlaying: 'Most szól',
    });
    assert.deepEqual(normalizeLabels(null), {});
    assert.deepEqual(normalizeLabels({ changeMood: ' Hangulatváltás ' }), { changeMood: 'Hangulatváltás' });
    assert.deepEqual([...LABEL_KEYS], ['moods', 'nowPlaying', 'nothingPlaying', 'openApp', 'changeMood']);
  });
});

describe('Change mood: the next mood', () => {
  const ids = ['club', 'chill', 'focus'];
  test('moves on from the current mood (reported by JS), even when it was not picked in the car', () => {
    assert.equal(nextMoodId(ids, 'club', null), 'chill');
    assert.equal(nextMoodId(ids, 'focus', null), 'club', 'wraps around');
    assert.equal(nextMoodId(ids, 'chill', 'club'), 'focus', 'the current mood beats a stale car pick');
  });
  test('falls back to the last car pick, then the first mood; never the mood that is on', () => {
    assert.equal(nextMoodId(ids, null, 'chill'), 'focus');
    assert.equal(nextMoodId(ids, null, null), 'club');
    assert.equal(nextMoodId(ids, 'custom', null), 'club', 'a mood the car does not list');
    assert.equal(nextMoodId(['club'], 'club', null), null);
    assert.equal(nextMoodId([], 'club', null), null);
    assert.equal(nextMoodId(null), null);
  });
  test('setCurrentMood forwards a clean id or null', () => {
    const n = fakeNative();
    const auto = createSonaraAuto(n);
    assert.equal(auto.setCurrentMood(' chill '), 'chill');
    assert.equal(auto.setCurrentMood(''), null);
    assert.equal(auto.setCurrentMood({}), null);
    assert.deepEqual(n.calls, [
      ['setCurrentMood', 'chill'],
      ['setCurrentMood', null],
      ['setCurrentMood', null],
    ]);
    assert.equal(createSonaraAuto(null).setCurrentMood('club'), 'club', 'fallback keeps it');
  });
});

describe('createSonaraAuto with a native module', () => {
  test('pushes normalised values and skips unchanged mood lists', () => {
    const n = fakeNative();
    const auto = createSonaraAuto(n);
    assert.equal(auto.isAvailable(), true);
    auto.setMoods([{ id: 'chill', label: 'Chill' }]);
    auto.setMoods([{ id: 'chill', label: 'Chill' }]);
    auto.setMoods([{ id: 'chill', label: 'Chill out' }]);
    assert.deepEqual(
      n.calls.filter((c) => c[0] === 'setMoods').map((c) => c[1][0].name),
      ['Chill', 'Chill out']
    );
  });

  test('setNowPlaying forwards playback fields and clears playback on null', () => {
    const n = fakeNative();
    const auto = createSonaraAuto(n);
    auto.setNowPlaying({ title: 'Song', artist: 'Band', duration: 100, playing: true, position: 150 });
    assert.deepEqual(n.calls[0], ['setNowPlaying', { id: 'Song—Band', title: 'Song', artist: 'Band', album: '', artworkUrl: '', durationMs: 100000 }]);
    assert.deepEqual(n.calls[1], ['setPlaybackState', { playing: true, positionMs: 100000 }], 'position clamped to duration');
    auto.setNowPlaying({ title: 'Other' });
    assert.equal(n.calls.length, 3, 'no playback push without playback fields');
    auto.setNowPlaying(null);
    assert.deepEqual(n.calls.slice(-2), [
      ['setNowPlaying', null],
      ['setPlaybackState', { playing: false, positionMs: 0 }],
    ]);
    assert.equal(auto.getState().nowPlaying, null);
  });

  test("addListener('command') receives validated native events and remove() detaches", () => {
    const n = fakeNative();
    const auto = createSonaraAuto(n);
    const got = [];
    const sub = auto.addListener('command', (c) => got.push(c));
    n.emit('onCommand', { type: 'next' });
    n.emit('onCommand', { type: 'mood', moodId: 'party' });
    n.emit('onCommand', { type: 'explode' });
    n.emit('onCommand', null);
    assert.deepEqual(got, [{ type: 'next' }, { type: 'mood', moodId: 'party' }]);
    sub.remove();
    sub.remove();
    n.emit('onCommand', { type: 'play' });
    assert.equal(got.length, 2);
    assert.equal(n.handlers.get('onCommand').size, 0);
  });

  test('a throwing native module never throws to the app', () => {
    const boom = () => {
      throw new Error('native gone');
    };
    const auto = createSonaraAuto({ setMoods: boom, setNowPlaying: boom, setPlaybackState: boom, setLabels: boom, addListener: boom });
    assert.doesNotThrow(() => {
      auto.setMoods([{ id: 'a' }]);
      auto.setNowPlaying({ title: 'x', playing: true });
      auto.setPlaybackState({ playing: false });
      auto.setLabels({ moods: 'M' });
      auto.addListener('command', () => {}).remove();
    });
    assert.equal(auto.getState().moods.length, 1);
  });

  test('a listener that throws does not break the event path', () => {
    const n = fakeNative();
    const auto = createSonaraAuto(n);
    auto.addListener('command', () => {
      throw new Error('handler bug');
    });
    assert.doesNotThrow(() => n.emit('onCommand', { type: 'pause' }));
  });
});

describe('pure JS fallback (no native module)', () => {
  test('keeps state, ignores other events, dispatchCommand reaches listeners', () => {
    const auto = createSonaraAuto(null);
    assert.equal(auto.isAvailable(), false);
    auto.setMoods([{ id: 'chill', label: 'Chill' }]);
    auto.setNowPlaying({ title: 'Song', artist: 'Band', durationMs: 5000 });
    auto.setPlaybackState({ playing: true, position: 2 });
    auto.setLabels({ moods: 'Moods' });
    const s = auto.getState();
    assert.equal(s.moods[0].id, 'chill');
    assert.equal(s.nowPlaying.title, 'Song');
    assert.deepEqual(s.playback, { playing: true, positionMs: 2000 });
    assert.deepEqual(s.labels, { moods: 'Moods' });
    s.moods[0].id = 'changed';
    assert.equal(auto.getState().moods[0].id, 'chill', 'getState returns a copy');

    const got = [];
    const sub = auto.addListener('command', (c) => got.push(c));
    assert.equal(auto.addListener('onVolume', () => {}).remove(), undefined);
    assert.equal(auto.addListener('command', 'not a function').remove(), undefined);
    assert.equal(auto.dispatchCommand({ type: 'mood', moodId: 'chill' }), true);
    assert.equal(auto.dispatchCommand({ type: 'bogus' }), false);
    sub.remove();
    auto.dispatchCommand({ type: 'play' });
    assert.deepEqual(got, [{ type: 'mood', moodId: 'chill' }]);
  });

  test('non-object natives count as missing', () => {
    assert.equal(createSonaraAuto(undefined).isAvailable(), false);
    assert.equal(createSonaraAuto('x').isAvailable(), false);
  });
});

describe('module layout and Android side (static)', () => {
  test('expo-module.config.json and package.json', () => {
    const cfg = JSON.parse(read('expo-module.config.json'));
    assert.deepEqual(cfg.platforms, ['android']);
    assert.deepEqual(cfg.android.modules, ['expo.modules.sonaraauto.SonaraAutoModule']);
    const pkg = JSON.parse(read('package.json'));
    assert.equal(pkg.name, 'sonara-auto');
    assert.equal(pkg.main, 'index.js');
    assert.equal(pkg.private, true);
    assert.equal('dependencies' in pkg, false, 'no npm dependency');
  });

  test('index.js loads the native module optionally and exports the API', () => {
    const src = read('index.js');
    assert.match(src, /requireOptionalNativeModule\('SonaraAuto'\)/);
    for (const name of ['isAvailable', 'setMoods', 'setNowPlaying', 'setPlaybackState', 'setLabels', 'setCurrentMood', 'addListener', 'dispatchCommand', 'getState']) {
      assert.match(src, new RegExp(`export const ${name} = api\\.${name};`), name);
    }
    assert.doesNotMatch(read('src', 'core.js'), /^import /m, 'core stays pure');
  });

  test('build.gradle: Expo module template plus Media3 session', () => {
    const g = read('android', 'build.gradle');
    assert.match(g, /id 'expo-module-gradle-plugin'/);
    assert.match(g, /namespace "expo\.modules\.sonaraauto"/);
    assert.match(g, /androidx\.media3:media3-session:/);
    assert.match(g, /androidx\.media3:media3-common:/);
  });

  test('manifest: exported MediaLibraryService, mediaPlayback type, Android Auto meta-data', () => {
    const m = read('android', 'src', 'main', 'AndroidManifest.xml');
    assert.match(m, /android:name="expo\.modules\.sonaraauto\.SonaraAutoService"/);
    assert.match(m, /android:exported="true"/);
    assert.match(m, /android:foregroundServiceType="mediaPlayback"/);
    for (const a of ['androidx.media3.session.MediaLibraryService', 'androidx.media3.session.MediaSessionService', 'android.media.browse.MediaBrowserService']) {
      assert.ok(m.includes(`<action android:name="${a}" />`), a);
    }
    assert.match(m, /android:name="com\.google\.android\.gms\.car\.application"\s+android:resource="@xml\/automotive_app_desc"/);
    assert.match(m, /FOREGROUND_SERVICE_MEDIA_PLAYBACK/);
    assert.match(read('android', 'src', 'main', 'res', 'xml', 'automotive_app_desc.xml'), /<uses name="media"\s*\/>/);
  });

  test('service: only the car hosts, the system and SONARA may connect (the service is exported)', () => {
    const k = read('android', 'src', 'main', 'java', 'expo', 'modules', 'sonaraauto', 'SonaraAutoService.kt');
    assert.match(k, /override fun onConnect\(/);
    assert.match(k, /MediaSession\.ConnectionResult\.reject\(\)/);
    assert.match(k, /if \(pkg !in CAR_HOSTS\) return false/);
    const m = read('android', 'src', 'main', 'AndroidManifest.xml');
    for (const pkg of ['com.google.android.projection.gearhead', 'com.google.android.carassistant', 'com.android.car.media']) {
      assert.ok(k.includes(`"${pkg}"`), pkg);
      assert.ok(m.includes(`<package android:name="${pkg}" />`), pkg);
    }
  });

  test('strings exist in English and Hungarian with the same keys', () => {
    const keys = (xml) => [...xml.matchAll(/<string name="([^"]+)">([^<]+)<\/string>/g)].map((x) => x[1]).sort();
    const en = read('android', 'src', 'main', 'res', 'values', 'strings.xml');
    const hu = read('android', 'src', 'main', 'res', 'values-hu', 'strings.xml');
    assert.deepEqual(keys(en), [
      'sonara_auto_change_mood',
      'sonara_auto_moods',
      'sonara_auto_nothing_playing',
      'sonara_auto_now_playing',
      'sonara_auto_open_app',
    ]);
    assert.deepEqual(keys(hu), keys(en));
    assert.match(hu, />Hangulatok</);
    assert.match(en, />Change mood</);
    assert.match(hu, />Hangulatváltás</);
    for (const xml of [en, hu]) assert.doesNotMatch(xml, /<string name="[^"]+">[^<]*(?<!\\)'[^<]*<\/string>/, 'apostrophes escaped');
  });

  test('Kotlin: package, Media3 classes, forwarded commands match the JS list', () => {
    const files = readdirSync(KT_DIR).filter((f) => f.endsWith('.kt')).sort();
    assert.deepEqual(files, [
      'SonaraAutoArt.kt',
      'SonaraAutoArtProvider.kt',
      'SonaraAutoBus.kt',
      'SonaraAutoItems.kt',
      'SonaraAutoModule.kt',
      'SonaraAutoPlayer.kt',
      'SonaraAutoService.kt',
    ]);
    const kt = Object.fromEntries(files.map((f) => [f, readFileSync(join(KT_DIR, f), 'utf8')]));
    for (const [f, src] of Object.entries(kt)) assert.match(src, /^package expo\.modules\.sonaraauto$/m, f);
    assert.match(kt['SonaraAutoModule.kt'], /Name\("SonaraAuto"\)/);
    assert.match(kt['SonaraAutoModule.kt'], /Events\("onCommand"\)/);
    for (const fn of ['setMoods', 'setNowPlaying', 'setPlaybackState', 'setLabels', 'setCurrentMood']) {
      assert.match(kt['SonaraAutoModule.kt'], new RegExp(`Function\\("${fn}"\\)`), fn);
    }
    assert.match(kt['SonaraAutoService.kt'], /class SonaraAutoService : MediaLibraryService\(\)/);
    assert.match(kt['SonaraAutoPlayer.kt'], /class SonaraAutoPlayer\(looper: Looper\) : SimpleBasePlayer\(looper\)/);
    assert.match(kt['SonaraAutoPlayer.kt'], /ForwardingPlayer\(player\)/);
    const set = kt['SonaraAutoBus.kt'].match(/COMMANDS = setOf\(([^)]*)\)/)[1];
    assert.deepEqual([...set.matchAll(/"([a-z]+)"/g)].map((x) => x[1]).sort(), [...COMMAND_TYPES].sort());
    assert.match(kt['SonaraAutoBus.kt'], /const val MAX_MOODS = 50/);
    assert.equal(MAX_MOODS, 50);
  });

  test('no personal paths and LF line endings', () => {
    const all = [
      'index.js',
      'package.json',
      'expo-module.config.json',
      join('src', 'core.js'),
      join('android', 'build.gradle'),
      'README.md',
      join('android', 'src', 'main', 'AndroidManifest.xml'),
      ...resFiles(),
      ...readdirSync(KT_DIR).map((f) => join('android', 'src', 'main', 'java', 'expo', 'modules', 'sonaraauto', f)),
    ];
    for (const f of all) {
      const src = read(f);
      assert.doesNotMatch(src, /\r\n/, `${f} uses LF`);
      assert.doesNotMatch(src, /[A-Z]:\\Users\\|\/Users\/|\/home\//, `${f} has no personal path`);
    }
  });
});

describe('car look and controls (static: Android Auto draws the UI, SONARA sets what media apps may)', () => {
  test('content style: Moods is a grid of large tiles, Now playing a list, root supports styles and search', () => {
    const items = kt('SonaraAutoItems.kt');
    assert.match(items, /CONTENT_STYLE_SUPPORTED = "android\.media\.browse\.CONTENT_STYLE_SUPPORTED"/);
    assert.match(items, /CONTENT_STYLE_BROWSABLE = "android\.media\.browse\.CONTENT_STYLE_BROWSABLE_HINT"/);
    assert.match(items, /CONTENT_STYLE_PLAYABLE = "android\.media\.browse\.CONTENT_STYLE_PLAYABLE_HINT"/);
    assert.match(items, /SEARCH_SUPPORTED = "android\.media\.browse\.SEARCH_SUPPORTED"/);
    assert.match(items, /const val CONTENT_STYLE_LIST = 1\b/);
    assert.match(items, /const val CONTENT_STYLE_GRID = 2\b/);
    const body = (name) => items.slice(items.indexOf(`fun ${name}(`), items.indexOf('\n  }\n', items.indexOf(`fun ${name}(`)));
    for (const name of ['rootExtras', 'moodsFolder']) {
      assert.match(body(name), /putInt\(CONTENT_STYLE_BROWSABLE, CONTENT_STYLE_GRID\)/, name);
      assert.match(body(name), /putInt\(CONTENT_STYLE_PLAYABLE, CONTENT_STYLE_GRID\)/, name);
    }
    assert.match(body('rootExtras'), /putBoolean\(CONTENT_STYLE_SUPPORTED, true\)/);
    assert.match(body('rootExtras'), /putBoolean\(SEARCH_SUPPORTED, true\)/);
    assert.match(body('nowFolder'), /putInt\(CONTENT_STYLE_PLAYABLE, CONTENT_STYLE_LIST\)/);
    assert.doesNotMatch(body('nowFolder'), /CONTENT_STYLE_GRID/);
    const svc = kt('SonaraAutoService.kt');
    assert.match(svc, /LibraryResult\.ofItem\(SonaraAutoItems\.root\(\), rootParams\(params\)\)/);
    assert.match(svc, /extras\.putAll\(SonaraAutoItems\.rootExtras\(\)\)/);
  });

  test('glass artwork: generated tiles with black, purple glow, frosted band, border; text only on the SONARA tile', () => {
    const art = kt('SonaraAutoArt.kt');
    for (const re of [
      /c\.drawColor\(Color\.BLACK\)/,
      /RadialGradient\(/,
      /LinearGradient\(/,
      /val band = RectF\(/,
      /c\.drawRoundRect\(/,
      /big\.color = Color\.WHITE/,
      /Typeface\.BOLD/,
      /Bitmap\.CompressFormat\.JPEG/,
      /LruCache<String, ByteArray>/,
      /bmp\.recycle\(\)/,
    ]) {
      assert.match(art, re, String(re));
    }
    // The car prints the mood's name under a grid tile: the mood tile itself carries no text.
    assert.match(art, /moodTile\(m: AutoMood\): ByteArray = cached\([^)]*\) \{ render\(null, null, /);
    assert.match(art, /if \(title == null\) return/);
    assert.match(art, /trackTile\(\): ByteArray = cached\("track"\) \{ render\("SONARA", /);
    const min = Number(art.match(/HUE_MIN = (\d+)/)[1]);
    const span = Number(art.match(/HUE_SPAN = (\d+)/)[1]);
    assert.ok(min >= 250 && min + span <= 289, `glow hues ${min}..${min + span} stay violet (no pink, 290-350)`);
    assert.match(art, /const val MIME = "image\/jpeg"/);
    // Mood tiles, a SONARA tile for tracks without a cover and for hints.
    const items = kt('SonaraAutoItems.kt');
    assert.match(items, /setArtworkUri\(uri\(m\.artworkUrl\) \?: SonaraAutoArt\.moodUri\(m\)\)/);
    assert.match(items, /setArtworkUri\(uri\(t\.artworkUrl\) \?: SonaraAutoArt\.trackUri\(\)\)/);
    // Tiles exist only for current moods: an unknown id or path gives no bytes.
    assert.match(art, /if \(seg\.size < 3 \|\| seg\[0\] != PATH_ROOT\) return null/);
    assert.match(art, /SonaraAutoBus\.findMood\(seg\[2\]\)/);
  });

  test('artwork provider: read-only, not exported, prefix grant to verified car hosts only', () => {
    const m = read('android', 'src', 'main', 'AndroidManifest.xml');
    const provider = m.slice(m.indexOf('<provider'), m.indexOf('</provider>'));
    assert.match(provider, /android:name="expo\.modules\.sonaraauto\.SonaraAutoArtProvider"/);
    assert.match(provider, /android:authorities="\$\{applicationId\}\.sonaraauto\.art"/);
    assert.match(provider, /android:exported="false"/);
    assert.match(provider, /android:grantUriPermissions="false"/);
    assert.match(provider, /<grant-uri-permission android:pathPrefix="\/art\/" \/>/);
    assert.doesNotMatch(provider, /android:permission=|writePermission/);
    assert.match(kt('SonaraAutoArt.kt'), /AUTHORITY_SUFFIX = "\.sonaraauto\.art"/);
    assert.match(kt('SonaraAutoArt.kt'), /PATH_ROOT = "art"/);

    const p = kt('SonaraAutoArtProvider.kt');
    assert.match(p, /class SonaraAutoArtProvider : ContentProvider\(\)/);
    assert.match(p, /if \(mode != "r"\) throw SecurityException/);
    assert.match(p, /openPipeHelper\(/);
    for (const fn of ['insert', 'update', 'delete']) {
      assert.match(p, new RegExp(`override fun ${fn}\\([^)]*\\)[^=]*=\\s*throw UnsupportedOperationException`), fn);
    }
    assert.doesNotMatch(p, /[^a-zA-Z]File\(|ParcelFileDescriptor\.open\(|openFileDescriptor|cacheDir|filesDir/, 'serves no files');

    const svc = kt('SonaraAutoService.kt');
    assert.match(svc, /if \(pkg == packageName \|\| pkg !in CAR_HOSTS\) return/);
    assert.match(svc, /Intent\.FLAG_GRANT_READ_URI_PERMISSION or Intent\.FLAG_GRANT_PREFIX_URI_PERMISSION/);
    assert.doesNotMatch(svc, /FLAG_GRANT_WRITE_URI_PERMISSION|FLAG_GRANT_PERSISTABLE_URI_PERMISSION/);
    // Granted only after onConnect accepted the controller.
    const connect = svc.slice(svc.indexOf('override fun onConnect('), svc.indexOf('override fun onGetLibraryRoot('));
    assert.ok(connect.indexOf('isTrustedController(controller)') < connect.indexOf('grantArtwork(controller.packageName)'));
  });

  test('few, big controls: play/pause, next and Change mood; no previous, shuffle, repeat or thumbs', () => {
    const player = kt('SonaraAutoPlayer.kt');
    const cmds = player.slice(player.indexOf('private val COMMANDS'), player.indexOf('.build()', player.indexOf('private val COMMANDS')));
    assert.match(cmds, /COMMAND_PLAY_PAUSE/);
    assert.match(cmds, /COMMAND_SEEK_TO_NEXT\b/);
    for (const banned of ['SEEK_TO_PREVIOUS', 'SHUFFLE', 'REPEAT', 'SEEK_IN_CURRENT', 'SEEK_BACK', 'SEEK_FORWARD', 'SET_RATING', 'SET_SPEED']) {
      assert.doesNotMatch(cmds, new RegExp(banned), banned);
    }
    const all = readdirSync(KT_DIR).map((f) => kt(f)).join('\n');
    assert.doesNotMatch(all, /HeartRating|ThumbRating|StarRating|setShuffleModeEnabled|setRepeatMode/);

    const items = kt('SonaraAutoItems.kt');
    assert.match(items, /ACTION_CHANGE_MOOD = "sonara\.auto\.CHANGE_MOOD"/);
    assert.match(items, /setCustomIconResId\(R\.drawable\.sonara_auto_change_mood\)/);
    assert.match(items, /setSlots\(CommandButton\.SLOT_BACK, CommandButton\.SLOT_OVERFLOW\)/);
    assert.match(items, /setSessionCommand\(CHANGE_MOOD_COMMAND\)/);
    const svc = kt('SonaraAutoService.kt');
    assert.match(svc, /\.setMediaButtonPreferences\(buttons\(\)\)/);
    assert.match(svc, /s\.setMediaButtonPreferences\(buttons\(\)\)/, 'relabelled when the language changes');
    assert.match(svc, /\.add\(SonaraAutoItems\.CHANGE_MOOD_COMMAND\)/);
    assert.match(svc, /customCommand\.customAction == SonaraAutoItems\.ACTION_CHANGE_MOOD/);
    assert.match(svc, /SonaraAutoBus\.changeMood\(\)/);
    assert.match(svc, /R\.string\.sonara_auto_change_mood/);
    const bus = kt('SonaraAutoBus.kt');
    assert.match(bus, /fun changeMood\(\): Boolean/);
    assert.match(bus, /command\("mood", m\.id, foldNextPlay = false\)/);
    assert.match(bus, /pick\("changeMood"\)/);
    // Change mood steps from the mood JS reports (chosen anywhere), the car's own pick only as a fallback.
    const next = bus.slice(bus.indexOf('fun nextMood()'), bus.indexOf('fun changeMood()'));
    assert.match(next, /val current = currentMoodId \?: lastMoodId/);
    assert.match(next, /if \(next\.id == current\) null else next/);
    assert.match(bus, /fun setCurrentMood\(raw: Any\?\)/);
    assert.match(kt('SonaraAutoModule.kt'), /SonaraAutoBus\.setCurrentMood\(id\)/);
    // The car's pick is remembered only once it reached JS.
    const cmd = bus.slice(bus.indexOf('fun command('), bus.indexOf('fun requestPlaying('));
    assert.ok(cmd.indexOf('lastMoodId = moodId') > cmd.indexOf('e("onCommand", body)'), 'lastMoodId after a delivered emit');
  });

  test('icons: monochrome white vector glyphs (the car tints them), colours black/white/violet only (no pink)', () => {
    const icon = read('android', 'src', 'main', 'res', 'drawable', 'sonara_auto_change_mood.xml');
    assert.match(icon, /^<\?xml[^>]*>\s*(<!--[\s\S]*?-->\s*)?<vector /);
    assert.deepEqual([...icon.matchAll(/android:fillColor="([^"]+)"/g)].map((x) => x[1]), ['#FFFFFFFF'], 'one solid white path');
    for (const name of ['sonara_auto_tab_moods', 'sonara_auto_tab_now']) {
      assert.match(read('android', 'src', 'main', 'res', 'drawable', `${name}.xml`), /<vector /, name);
      assert.match(kt('SonaraAutoItems.kt'), new RegExp(`"${name}"`), name);
    }
    const colors = read('android', 'src', 'main', 'res', 'values', 'sonara_auto_colors.xml');
    assert.match(colors, /name="sonara_auto_purple">#FF8B5CF6</);
    for (const f of resFiles()) {
      for (const [hex] of read(f).matchAll(/#[0-9A-Fa-f]{8}\b|#[0-9A-Fa-f]{6}\b/g)) {
        const h = hueOf(hex);
        assert.ok(h === null || (h >= 240 && h < 290), `${f}: ${hex} (hue ${h}) is violet, white or black`);
      }
    }
  });

  test('voice: onSearch, search results and play-from-search know every mood in English and Hungarian', () => {
    const svc = kt('SonaraAutoService.kt');
    assert.match(svc, /override fun onSearch\(/);
    assert.match(svc, /session\.notifySearchResultChanged\(browser, query, SonaraAutoBus\.searchMoods\(query\)\.size, params\)/);
    assert.match(svc, /override fun onGetSearchResult\(/);
    assert.match(svc, /!query\.isNullOrBlank\(\) -> SonaraAutoBus\.searchMood\(query\)/);

    const bus = kt('SonaraAutoBus.kt');
    const table = bus.slice(bus.indexOf('MOOD_ALIASES'), bus.indexOf('\n  )\n', bus.indexOf('MOOD_ALIASES')));
    const aliases = new Map(
      [...table.matchAll(/"([a-z-]+)" to listOf\(([^)]*)\)/g)].map((x) => [x[1], [...x[2].matchAll(/"([^"]+)"/g)].map((y) => norm(y[1]))])
    );
    const src = join(MOD, '..', '..', 'src');
    const ids = [...readFileSync(join(src, 'moods.js'), 'utf8').match(/const IDS = \[([\s\S]*?)\];/)[1].matchAll(/'([a-z-]+)'/g)]
      .map((x) => x[1])
      .filter((id) => id !== 'custom');
    assert.ok(ids.length >= 15);
    for (const lang of ['en', 'hu']) {
      const dict = readFileSync(join(src, 'i18n', `${lang}.js`), 'utf8');
      for (const id of ids) {
        const label = dict.match(new RegExp(`'mood\\.${id.replace('-', '\\-')}\\.label': '([^']+)'`));
        assert.ok(label, `${lang} label for ${id}`);
        assert.ok(aliases.get(id)?.includes(norm(label[1])), `${lang} "${label[1]}" is a spoken name of ${id}`);
      }
    }
    // Longer names win ("deep house" over "house"), accents and filler words do not matter.
    assert.match(bus, /\.maxOfOrNull \{ it\.length \}/);
    assert.match(bus, /Normalizer\.Form\.NFD/);
    assert.match(bus, /fun searchMoods\(query: String\): List<AutoMood>/);
    // Common single words ("night", "party", "festival") match only as the whole request: "play the night drive
    // playlist" must not switch to Late night. (Kotlin is not run here; this checks the rule is in place.)
    const generic = bus.slice(bus.indexOf('GENERIC_WORDS: Set<String> = setOf('), bus.indexOf(').map', bus.indexOf('GENERIC_WORDS')));
    for (const w of ['night', 'party', 'festival', 'fesztival', 'parti']) assert.ok(generic.includes(`"${w}"`), w);
    assert.ok(aliases.get('late-night').includes('night') && aliases.get('club').includes('party'));
    const score = bus.slice(bus.indexOf('private fun score('), bus.indexOf('fun searchMoods('));
    assert.match(score, /val specific = names\.filter \{ it !in GENERIC_WORDS \}/);
    assert.match(score, /val inside = specific\.filter/);
    assert.ok(score.indexOf('names.any { it == q }') < score.indexOf('val specific'), 'exact matches still use every alias');
    assert.equal(norm('Késő este'), 'keso este');
    assert.equal(norm('R&B'), 'r and b');
  });

  test('README documents what the car honours', () => {
    const md = read('README.md');
    for (const word of ['grid', 'Change mood', 'content://', 'colorPrimary', 'templates', 'Hungarian']) {
      assert.ok(md.includes(word), word);
    }
  });
});
