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
  toMs,
} from '../src/core.js';

const MOD = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (...p) => readFileSync(join(MOD, ...p), 'utf8');
const ANDROID = join(MOD, 'android', 'src', 'main');
const KT_DIR = join(ANDROID, 'java', 'expo', 'modules', 'sonaraauto');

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
    for (const name of ['isAvailable', 'setMoods', 'setNowPlaying', 'setPlaybackState', 'setLabels', 'addListener', 'dispatchCommand', 'getState']) {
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
    assert.deepEqual(keys(en), ['sonara_auto_moods', 'sonara_auto_nothing_playing', 'sonara_auto_now_playing', 'sonara_auto_open_app']);
    assert.deepEqual(keys(hu), keys(en));
    assert.match(hu, />Hangulatok</);
  });

  test('Kotlin: package, Media3 classes, forwarded commands match the JS list', () => {
    const files = readdirSync(KT_DIR).filter((f) => f.endsWith('.kt')).sort();
    assert.deepEqual(files, ['SonaraAutoBus.kt', 'SonaraAutoItems.kt', 'SonaraAutoModule.kt', 'SonaraAutoPlayer.kt', 'SonaraAutoService.kt']);
    const kt = Object.fromEntries(files.map((f) => [f, readFileSync(join(KT_DIR, f), 'utf8')]));
    for (const [f, src] of Object.entries(kt)) assert.match(src, /^package expo\.modules\.sonaraauto$/m, f);
    assert.match(kt['SonaraAutoModule.kt'], /Name\("SonaraAuto"\)/);
    assert.match(kt['SonaraAutoModule.kt'], /Events\("onCommand"\)/);
    for (const fn of ['setMoods', 'setNowPlaying', 'setPlaybackState', 'setLabels']) {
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
      join('android', 'src', 'main', 'AndroidManifest.xml'),
      ...readdirSync(KT_DIR).map((f) => join('android', 'src', 'main', 'java', 'expo', 'modules', 'sonaraauto', f)),
    ];
    for (const f of all) {
      const src = read(f);
      assert.doesNotMatch(src, /\r\n/, `${f} uses LF`);
      assert.doesNotMatch(src, /[A-Z]:\\Users\\|\/Users\/|\/home\//, `${f} has no personal path`);
    }
  });
});
