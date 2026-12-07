// Drive screen: pure helpers (src/drive.js), its i18n keys and the static wiring of src/screens/DriveScreen.js.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DRIVE_KEEP_AWAKE_TAG,
  DRIVE_MAX_FONT_SCALE,
  DRIVE_SIZE,
  createKeepAwake,
  driveBack,
  driveEnabled,
  driveLandscape,
  driveMoodCommand,
  driveMoods,
  driveNextCommand,
  driveNowPlaying,
  drivePrimary,
  drivePrimaryCommand,
} from '../src/drive.js';
import en from '../src/i18n/en.js';
import hu from '../src/i18n/hu.js';

const MOBILE = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(MOBILE, f), 'utf8');

const MOODS = [
  { id: 'club', label: 'Club', hint: 'Peak time' },
  { id: 'chill', label: 'Chill', hint: 'Easy' },
  { id: 'custom', label: 'Custom', hint: 'Your words' },
];
const IDS = driveMoods(MOODS).map((m) => m.id);

describe('drive helpers', () => {
  test('targets are huge: 96 dp minimum, 160 dp play / pause, big type', () => {
    assert.ok(DRIVE_SIZE.target >= 96);
    assert.ok(DRIVE_SIZE.bar >= DRIVE_SIZE.target);
    assert.ok(DRIVE_SIZE.play >= 160);
    assert.ok(DRIVE_SIZE.title >= 30 && DRIVE_SIZE.artist >= 22 && DRIVE_SIZE.tile >= 20);
  });

  test('moods: presets only, the custom mood stays in the Mood tab', () => {
    assert.deepEqual(IDS, ['club', 'chill']);
    assert.deepEqual(driveMoods(null), []);
  });

  test('primary button: start, pause, resume; disabled offline', () => {
    assert.deepEqual(drivePrimary({}), { kind: 'play', labelKey: 'drive.start', a11yKey: 'drive.startA11y', enabled: true });
    assert.equal(drivePrimary({ running: true }).kind, 'pause');
    assert.equal(drivePrimary({ running: true }).labelKey, 'drive.pause');
    assert.equal(drivePrimary({ running: true, paused: true }).labelKey, 'drive.resume');
    assert.equal(drivePrimary({ running: true }, false).enabled, false);
    assert.equal(drivePrimary(null).kind, 'play');
  });

  test('primary command: start with the last mood, then pause / resume', () => {
    assert.deepEqual(drivePrimaryCommand({}), { cmd: 'start', args: {} });
    assert.deepEqual(drivePrimaryCommand({ mood: { id: 'chill' } }), { cmd: 'start', args: { mood: 'chill' } });
    assert.deepEqual(drivePrimaryCommand({ mood: { id: 'custom', text: ' rain ' } }), {
      cmd: 'start',
      args: { mood: 'custom', text: 'rain' },
    });
    assert.deepEqual(drivePrimaryCommand({ mood: { id: 'custom' } }), { cmd: 'start', args: {} });
    assert.deepEqual(drivePrimaryCommand({ running: true }), { cmd: 'pause', args: undefined });
    assert.deepEqual(drivePrimaryCommand({ running: true, paused: true }), { cmd: 'resume', args: undefined });
  });

  test('next and mood use the car mapping', () => {
    assert.equal(driveNextCommand({}), null);
    assert.deepEqual(driveNextCommand({ running: true }), { cmd: 'skip', args: undefined });
    assert.deepEqual(driveMoodCommand({}, 'club', IDS), { cmd: 'start', args: { mood: 'club' } });
    assert.deepEqual(driveMoodCommand({ running: true }, 'chill', IDS), { cmd: 'setMood', args: { mood: 'chill' } });
    assert.equal(driveMoodCommand({ running: true }, 'custom', IDS), null);
    assert.equal(driveMoodCommand({ running: true }, 'nope', IDS), null);
  });

  test('now playing: track words, or the right message', () => {
    const label = (m) => (m ? m.label : null);
    const playing = { running: true, mood: { id: 'club', label: 'Club' }, track: { title: ' Song ', artist: 'Band' } };
    assert.deepEqual(driveNowPlaying(playing, { moodLabel: label }), {
      title: 'Song',
      artist: 'Band',
      mood: 'Club',
      titleKey: null,
      artistKey: null,
    });
    assert.equal(driveNowPlaying({ running: true, track: { artist: 'Band' } }).titleKey, 'drive.unknownTitle');
    assert.equal(driveNowPlaying({ running: true }).titleKey, 'drive.gettingReady');
    assert.equal(driveNowPlaying({}).titleKey, 'drive.nothing');
    assert.equal(driveNowPlaying({}).artistKey, 'drive.pressStart');
    assert.equal(driveNowPlaying(playing, { live: false }).titleKey, 'drive.offline');
    assert.equal(driveNowPlaying(playing, { live: false }).title, '');
  });

  test('back: closes the mood grid first, then leaves Drive', () => {
    assert.equal(driveBack(true), 'closeGrid');
    assert.equal(driveBack(false), 'exit');
  });

  test('enabled controls: all off offline, Next only while a set runs', () => {
    assert.deepEqual(driveEnabled({}, true), { primary: true, mood: true, next: false, tiles: true });
    assert.deepEqual(driveEnabled({ running: true }, true), { primary: true, mood: true, next: true, tiles: true });
    assert.deepEqual(driveEnabled({ running: true }, false), { primary: false, mood: false, next: false, tiles: false });
    assert.equal(driveEnabled(null).next, false);
  });

  test('keep-awake: on / off with the Drive tag, harmless without the native module or on errors', async () => {
    const calls = [];
    const native = {
      activate: (tag) => {
        calls.push(['activate', tag]);
        return Promise.reject(new Error('no activity'));
      },
      deactivate: (tag) => {
        calls.push(['deactivate', tag]);
        throw new Error('gone');
      },
    };
    const keep = createKeepAwake(native);
    assert.doesNotThrow(() => keep.on());
    assert.doesNotThrow(() => keep.off());
    await new Promise((r) => setImmediate(r)); // the rejected promise is handled
    assert.deepEqual(calls, [
      ['activate', DRIVE_KEEP_AWAKE_TAG],
      ['deactivate', DRIVE_KEEP_AWAKE_TAG],
    ]);
    for (const n of [null, undefined, {}]) {
      const k = createKeepAwake(n);
      assert.doesNotThrow(() => (k.on(), k.off()));
    }
  });

  test('font scale is capped for the already huge texts', () => {
    assert.ok(DRIVE_MAX_FONT_SCALE > 1 && DRIVE_MAX_FONT_SCALE <= 1.5);
  });

  test('landscape when wider than tall', () => {
    assert.equal(driveLandscape(800, 400), true);
    assert.equal(driveLandscape(400, 800), false);
    assert.equal(driveLandscape(NaN, 1), false);
  });
});

describe('drive i18n', () => {
  const keys = Object.keys(en).filter((k) => k.startsWith('drive.'));

  test('every drive key exists in English and Hungarian', () => {
    assert.ok(keys.length >= 20);
    for (const k of keys) {
      assert.ok(typeof hu[k] === 'string' && hu[k].trim(), `hu missing ${k}`);
      assert.notEqual(hu[k], en[k], `${k} is not translated`);
    }
  });

  test('every key the screen and helpers name exists', () => {
    const src = read('src/screens/DriveScreen.js') + read('src/drive.js') + read('src/components/Header.js');
    for (const m of src.matchAll(/'(drive\.[A-Za-z0-9.]+)'/g)) assert.ok(m[1] in en, `unknown key ${m[1]}`);
  });

  test('no bare apostrophes in the drive strings', () => {
    for (const d of [en, hu]) for (const k of keys) assert.doesNotMatch(d[k], /'/, `${k} has a bare apostrophe`);
  });
});

describe('drive screen wiring', () => {
  const screen = read('src/screens/DriveScreen.js');

  test('every control carries a role and a label', () => {
    const pressables = [...screen.matchAll(/<PressableScale\b[\s\S]*?\n\s*>/g)].map((m) => m[0]);
    assert.ok(pressables.length >= 3);
    for (const p of pressables) {
      assert.match(p, /accessibilityRole="button"/);
      assert.match(p, /accessibilityLabel=\{/);
    }
    for (const m of screen.matchAll(/<DriveButton\b[\s\S]*?\/>/g)) assert.match(m[0], /accessibilityLabel=\{t\('drive\./);
  });

  test('uses the shared glass, i18n and the same commands as the other screens', () => {
    assert.match(screen, /useT\(\)/);
    assert.match(screen, /from '\.\.\/components\/Glass'/);
    assert.match(screen, /GlassSurface/);
    assert.match(screen, /useCommand\(\)/);
    assert.match(screen, /isLiveLink\(snapshot\)/);
    assert.match(screen, /hardwareBackPress/);
  });

  test('no previous button, no new dependencies, the screen stays on while Drive is open', () => {
    assert.doesNotMatch(screen, /PrevGlyph|'previous'|drive\.previous/);
    for (const f of [screen, read('src/drive.js')]) assert.doesNotMatch(f, /expo-haptics|from 'expo-keep-awake'/);
    const pkg = JSON.parse(read('package.json'));
    assert.equal('expo-haptics' in pkg.dependencies, false);
    assert.equal('expo-keep-awake' in pkg.dependencies, false, 'keep-awake comes with expo itself');
    // Expo's keep-awake native module (shipped with expo), held only while DriveScreen is mounted.
    assert.match(screen, /requireOptionalNativeModule\('ExpoKeepAwake'\)/);
    assert.match(screen, /createKeepAwake\(KeepAwakeNative\)[\s\S]*?keep\.on\(\);\s*return keep\.off;/);
    // Every text in Drive caps the system font scale; the layout scrolls if it still does not fit.
    const texts = [...screen.matchAll(/<Text\b[^>]*>/g)];
    assert.ok(texts.length >= 8);
    for (const m of texts) assert.match(m[0], /\{\.\.\.FONT\}/, m[0]);
    assert.match(screen, /contentContainerStyle=\{\[styles\.page, styles\.fill\]\}/);
  });

  test('opened from the header, closed with Exit, the bridges stay mounted', () => {
    const app = read('App.js');
    assert.match(app, /<DriveScreen onExit=\{closeDrive\} \/>/);
    assert.match(app, /<Header onDrive=\{openDrive\} \/>/);
    const main = app.slice(app.indexOf('function Main('), app.indexOf('function Root('));
    const bridges = main.indexOf('<CarBridge />');
    assert.ok(bridges > 0 && bridges < main.indexOf('<DriveScreen'), 'CarBridge renders whether or not Drive is open');
    assert.match(read('src/components/Header.js'), /t\('drive\.openA11y'\)/);
  });
});
