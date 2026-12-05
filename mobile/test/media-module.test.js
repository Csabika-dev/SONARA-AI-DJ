// Run: node --test mobile/test/
// Static checks of the local native module modules/sonara-media (Kotlin is compiled only in CI) and of the
// JS bridge files around it. No React Native or Expo import here.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MOBILE = join(dirname(fileURLToPath(import.meta.url)), '..');
const MOD = join(MOBILE, 'modules', 'sonara-media');
const KT_DIR = join(MOD, 'android', 'src', 'main', 'java', 'expo', 'modules', 'sonaramedia');
const read = (...p) => readFileSync(join(...p), 'utf8');

const KT_FILES = ['SonaraMediaModule.kt', 'SonaraMediaService.kt', 'SonaraMediaBus.kt', 'RearActivity.kt', 'RearDisplays.kt'];
const kotlin = Object.fromEntries(KT_FILES.map((f) => [f, read(KT_DIR, f)]));
const manifest = read(MOD, 'android', 'src', 'main', 'AndroidManifest.xml');
const gradle = read(MOD, 'android', 'build.gradle');
const indexJs = read(MOD, 'index.js');

describe('modules/sonara-media layout', () => {
  test('expo-module.config.json names the Android module', () => {
    const cfg = JSON.parse(read(MOD, 'expo-module.config.json'));
    assert.deepEqual(cfg.platforms, ['android']);
    assert.deepEqual(cfg.android.modules, ['expo.modules.sonaramedia.SonaraMediaModule']);
    assert.equal('publication' in cfg.android, false);
  });

  test('package.json is minimal and private', () => {
    const pkg = JSON.parse(read(MOD, 'package.json'));
    assert.equal(pkg.name, 'sonara-media');
    assert.equal(pkg.main, 'index.js');
    assert.equal(pkg.private, true);
    assert.equal('dependencies' in pkg, false);
  });

  test('build.gradle follows the Expo module template without extra dependencies', () => {
    assert.match(gradle, /id 'com\.android\.library'/);
    assert.match(gradle, /id 'expo-module-gradle-plugin'/);
    assert.match(gradle, /namespace "expo\.modules\.sonaramedia"/);
    assert.doesNotMatch(gradle, /dependencies\s*\{/);
    assert.doesNotMatch(gradle, /publication/);
  });

  test('exactly the expected Kotlin files, all in the module package', () => {
    const found = readdirSync(KT_DIR).filter((f) => f.endsWith('.kt')).sort();
    assert.deepEqual(found, [...KT_FILES].sort());
    for (const [f, src] of Object.entries(kotlin)) {
      assert.match(src, /^package expo\.modules\.sonaramedia$/m, `${f} package`);
    }
  });
});

describe('AndroidManifest.xml', () => {
  test('declares the permissions, the media service and the rear activity', () => {
    for (const p of ['FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_MEDIA_PLAYBACK', 'POST_NOTIFICATIONS']) {
      assert.match(manifest, new RegExp(`android:name="android\\.permission\\.${p}"`), p);
    }
    assert.match(manifest, /android:name="expo\.modules\.sonaramedia\.SonaraMediaService"/);
    assert.match(manifest, /foregroundServiceType="mediaPlayback"/);
    assert.match(manifest, /android:name="expo\.modules\.sonaramedia\.RearActivity"/);
    assert.match(manifest, /android:name="miui\.rear\.policy"/);
  });

  test('has no package attribute (namespace comes from gradle)', () => {
    assert.doesNotMatch(manifest, /<manifest[^>]*\bpackage=/);
  });

  test('the service is not exported', () => {
    const service = manifest.match(/<service[\s\S]*?\/>/);
    assert.ok(service);
    assert.match(service[0], /android:exported="false"/);
  });

  test('the rear activity is not exported (only the app itself launches it)', () => {
    const activity = manifest.match(/<activity[\s\S]*?>/);
    assert.ok(activity);
    assert.match(activity[0], /android:exported="false"/);
  });
});

describe('Kotlin sources', () => {
  const all = Object.values(kotlin).join('\n');

  test('no Presentation, overlay windows, focus notifications or androidx media', () => {
    for (const [f, src] of Object.entries(kotlin)) {
      assert.doesNotMatch(src, /Presentation\(/, f);
      assert.doesNotMatch(src, /TYPE_APPLICATION_OVERLAY/, f);
      assert.doesNotMatch(src, /miui\.focus/, f);
      assert.doesNotMatch(src, /androidx\.media|media3|androidx\.appcompat|androidx\.compose/, f);
      assert.doesNotMatch(src, /getType\(\)|\.type\b.*Display|Class\.forName|getDeclaredMethod/, `${f}: hidden API or reflection`);
    }
  });

  test('the module exposes the agreed name, events and functions', () => {
    const m = kotlin['SonaraMediaModule.kt'];
    assert.match(m, /Name\("SonaraMedia"\)/);
    assert.match(m, /Events\("onVolume", "onTransport", "onRear"\)/);
    for (const fn of ['start', 'stop', 'showOnRearScreen', 'hideRearScreen']) {
      assert.match(m, new RegExp(`AsyncFunction\\("${fn}"\\)`), fn);
    }
    for (const fn of ['update', 'setVolumeKeysEnabled', 'getRearDisplay']) {
      assert.match(m, new RegExp(`\\bFunction\\("${fn}"\\)`), fn);
    }
  });

  test('every PendingIntent is immutable', () => {
    const calls = all.match(/PendingIntent\.get(Service|Activity|Broadcast)\([\s\S]*?\)\n/g) || [];
    assert.ok(calls.length >= 2, 'expected PendingIntents for actions and the session activity');
    for (const c of calls) assert.match(c, /FLAG_IMMUTABLE/, c);
  });

  test('API-level calls are guarded', () => {
    const svc = kotlin['SonaraMediaService.kt'];
    assert.match(svc, /SDK_INT >= 29\)[\s\S]{0,80}FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK/);
    assert.match(svc, /SDK_INT < 26\) return[\s\S]{0,200}NotificationChannel\(/);
    const rear = kotlin['RearActivity.kt'];
    assert.match(rear, /SDK_INT >= 27\)[\s\S]{0,60}setShowWhenLocked/);
    const m = kotlin['SonaraMediaModule.kt'];
    assert.match(m, /SDK_INT < 26\)[\s\S]{0,400}setLaunchDisplayId/);
  });

  test('session: callback before active, remote absolute volume, no previous or mute action', () => {
    const svc = kotlin['SonaraMediaService.kt'];
    assert.ok(svc.indexOf('setCallback(') < svc.indexOf('isActive = true'), 'callback is set first');
    assert.match(svc, /VOLUME_CONTROL_ABSOLUTE/);
    assert.match(svc, /setPlaybackToRemote\(/);
    assert.match(svc, /setPlaybackToLocal\(/);
    assert.match(svc, /STATE_PLAYING/);
    assert.match(svc, /STATE_PAUSED/);
    assert.match(svc, /STATE_STOPPED/);
    assert.doesNotMatch(all, /ACTION_SKIP_TO_PREVIOUS|ADJUST_TOGGLE_MUTE|ADJUST_MUTE/);
    assert.match(svc, /START_NOT_STICKY/);
    assert.match(svc, /setMediaSession\(/);
  });

  test('the service is stopped through the bus, never with stopService before startForeground', () => {
    assert.doesNotMatch(all, /stopService\(/);
    const m = kotlin['SonaraMediaModule.kt'];
    assert.match(m, /stopRequested = false[\s\S]{0,200}startForegroundService/);
    assert.ok((m.match(/SonaraMediaBus\.requestStop\(\)/g) || []).length >= 2, 'stop and OnDestroy use requestStop');
    const bus = kotlin['SonaraMediaBus.kt'];
    assert.match(bus, /fun requestStop\(\)[\s\S]{0,300}mainHandler\.post/);
    const svc = kotlin['SonaraMediaService.kt'];
    const onCreate = svc.slice(svc.indexOf('override fun onCreate()'), svc.indexOf('override fun onStartCommand('));
    assert.ok(onCreate.indexOf('startInForeground()') < onCreate.indexOf('stopRequested'), 'startForeground runs before the stop check');
    assert.match(svc, /SonaraMediaBus\.service === this\) SonaraMediaBus\.service = null/);
  });

  test('the rear display is found with public APIs and never guessed', () => {
    const r = kotlin['RearDisplays.kt'];
    assert.match(r, /DisplayManager/);
    assert.match(r, /FLAG_PRIVATE/);
    assert.match(r, /DEFAULT_DISPLAY/);
    assert.doesNotMatch(r, /displayId\s*==\s*1\b|getDisplay\(1\)/);
  });

  test('black + purple only in the rear screen (no pink)', () => {
    const rgb = [...kotlin['RearActivity.kt'].matchAll(/Color\.(?:rgb|argb)\(([^)]*)\)/g)].map((m) => m[1].split(',').map((x) => Number(x.trim())));
    assert.ok(rgb.length > 0);
    for (const parts of rgb) {
      const [r, g, b] = parts.length === 4 ? parts.slice(1) : parts;
      const max = Math.max(r, g, b) / 255;
      const min = Math.min(r, g, b) / 255;
      if (max - min < 0.05) continue; // grey / white / black
      let h;
      const d = max - min;
      if (max === r / 255) h = 60 * (((g - b) / 255 / d) % 6);
      else if (max === g / 255) h = 60 * ((b - r) / 255 / d + 2);
      else h = 60 * ((r - g) / 255 / d + 4);
      if (h < 0) h += 360;
      assert.ok(h >= 240 && h < 290, `colour ${parts} has hue ${h}`);
    }
  });
});

describe('JS bridge', () => {
  test('index.js loads the native module optionally and exports the agreed API', () => {
    assert.match(indexJs, /requireOptionalNativeModule\('SonaraMedia'\)/);
    for (const name of ['start', 'stop', 'update', 'setVolumeKeysEnabled', 'getRearDisplay', 'showOnRearScreen', 'hideRearScreen', 'addListener']) {
      assert.match(indexJs, new RegExp(`export (async )?function ${name}\\(`), name);
    }
    assert.match(indexJs, /export const isAvailable\b/);
  });

  test('media.js and MediaSettings export what the UI mounts', () => {
    const media = read(MOBILE, 'src', 'media.js');
    assert.match(media, /export function MediaBridge\(/);
    assert.match(media, /export function useMediaSettings\(/);
    assert.match(media, /POST_NOTIFICATIONS/);
    assert.doesNotMatch(media, /from '\.\/volume'/, 'B does not import A\'s volume maths');
    const settings = read(MOBILE, 'src', 'components', 'MediaSettings.js');
    assert.match(settings, /export function MediaSettings\(/);
    assert.doesNotMatch(settings, /Glass/, 'MediaSettings uses ui.js parts only');
    for (const k of ['media.section', 'media.volumeKeys', 'media.lockScreen', 'media.showRear', 'media.note', 'media.unavailable']) {
      assert.match(settings, new RegExp(`t\\('${k.replace('.', '\\.')}'\\)`), k);
    }
  });

  test('mediaMap.js stays pure (no React Native or Expo import)', () => {
    const src = read(MOBILE, 'src', 'mediaMap.js');
    assert.doesNotMatch(src, /^import /m);
  });

  test('media settings are stored under their own key', () => {
    const storage = read(MOBILE, 'src', 'storage.js');
    assert.match(storage, /'sonara\.remote\.media\.v1'/);
    assert.match(storage, /export async function loadMediaSettings\(/);
    assert.match(storage, /export async function saveMediaSettings\(/);
  });
});

describe('app config stays as it was', () => {
  test('android package unchanged and no config plugin needed for the module', () => {
    const app = JSON.parse(read(MOBILE, 'app.json')).expo;
    assert.equal(app.android.package, 'com.sonara.remote');
    const plugins = JSON.stringify(app.plugins || []);
    assert.doesNotMatch(plugins, /sonara-media/);
  });

  test('no new npm dependency for the media session', () => {
    const pkg = JSON.parse(read(MOBILE, 'package.json'));
    const deps = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) });
    for (const d of deps) assert.doesNotMatch(d, /media|track-player|music-control|androidx/i, d);
  });

  test('device notes exist', () => {
    assert.ok(existsSync(join(MOBILE, '..', 'docs', 'PHONE-MEDIA.md')));
  });
});
