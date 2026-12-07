// Run: node --test mobile/test/
// The Android APK is built by .github/workflows/android.yml (no Expo Go, no Expo account). These tests check the
// workflow's structure, the app.json settings the APK depends on and the tag -> versionCode stamping.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from './yaml-lite.mjs';
import { versionFromTag, versionCodeFor, applyVersion, MAX_VERSION_CODE } from '../scripts/android-version.mjs';

const MOBILE = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = join(MOBILE, '..');
const WORKFLOW_PATH = join(ROOT, '.github', 'workflows', 'android.yml');
const workflowText = readFileSync(WORKFLOW_PATH, 'utf8');
const wf = parseYaml(workflowText);
const app = JSON.parse(readFileSync(join(MOBILE, 'app.json'), 'utf8')).expo;
const mobilePkg = JSON.parse(readFileSync(join(MOBILE, 'package.json'), 'utf8'));

const job = wf.jobs?.apk;
const steps = job?.steps ?? [];
const stepRuns = steps.map((s) => s.run ?? '').join('\n');
const findStep = (pred, what) => {
  const s = steps.find(pred);
  assert.ok(s, `workflow has a step that ${what}`);
  return s;
};

describe('yaml-lite parser', () => {
  test('parses the constructs the workflows use', () => {
    const doc = parseYaml([
      '# comment',
      'name: Demo # trailing comment',
      'on:',
      '  push:',
      "    tags: ['v*', \"x\"]",
      '  workflow_dispatch:',
      'jobs:',
      '  a:',
      '    steps:',
      '      - uses: actions/checkout@v7',
      '      - name: Run',
      '        with:',
      '          n: 22',
      '        run: |',
      '          echo "a: b # not a comment"',
      '',
      '          echo two',
      '      - plain item',
    ].join('\n'));
    assert.deepEqual(doc, {
      name: 'Demo',
      on: { push: { tags: ['v*', 'x'] }, workflow_dispatch: null },
      jobs: { a: { steps: [
        { uses: 'actions/checkout@v7' },
        { name: 'Run', with: { n: 22 }, run: 'echo "a: b # not a comment"\n\necho two\n' },
        'plain item',
      ] } },
    });
  });

  test('rejects malformed YAML instead of misreading it', () => {
    assert.throws(() => parseYaml('a:\n\tb: 1'), /tab/);
    assert.throws(() => parseYaml('a: 1\na: 2'), /duplicate/);
    assert.throws(() => parseYaml('a:\n    b: 1\n  c: 2'), /indent/);
    assert.throws(() => parseYaml('a: {b: 1}'), /unsupported/);
    assert.throws(() => parseYaml('a: b: c'), /quote it/);
  });
});

describe('.github/workflows/android.yml', () => {
  test('is plain YAML without tabs or personal data', () => {
    assert.doesNotMatch(workflowText, /\t/);
    assert.doesNotMatch(workflowText, /C:\\+Users|\/Users\/[a-z]|\/home\/[a-z]|@[a-z0-9-]+\.(com|net|org)\b/i);
    assert.equal(wf.name, 'Android APK');
  });

  test('runs on v* tags and by hand', () => {
    assert.deepEqual(wf.on.push.tags, ['v*']);
    assert.ok('workflow_dispatch' in wf.on);
    assert.equal(wf.on.push.branches, undefined, 'does not build on every push');
  });

  test('least privilege: read by default, write only for the release upload job', () => {
    assert.deepEqual(wf.permissions, { contents: 'read' });
    assert.deepEqual(job.permissions, { contents: 'write' });
    assert.equal(job['runs-on'], 'ubuntu-latest');
    assert.ok(job['timeout-minutes'] > 0);
  });

  test('every action is pinned to a current major version', () => {
    const expected = {
      'actions/checkout': 'v7',
      'actions/setup-node': 'v7',
      'actions/setup-java': 'v6',
      'android-actions/setup-android': 'v4',
      'actions/upload-artifact': 'v7',
    };
    const used = steps.filter((s) => s.uses).map((s) => s.uses);
    for (const u of used) {
      const [name, ref] = u.split('@');
      assert.ok(name in expected, `unexpected action ${u}`);
      assert.equal(ref, expected[name], `${name} pinned to ${expected[name]}`);
    }
    assert.deepEqual(used.map((u) => u.split('@')[0]).sort(), Object.keys(expected).sort());
  });

  test('sets up Node 22, JDK 17 and the Android SDK', () => {
    const node = findStep((s) => s.uses?.startsWith('actions/setup-node@'), 'sets up Node');
    assert.equal(node.with['node-version'], 22);
    assert.equal(node.with['cache-dependency-path'], 'mobile/package-lock.json');
    const java = findStep((s) => s.uses?.startsWith('actions/setup-java@'), 'sets up Java');
    assert.equal(String(java.with['java-version']), '17');
    assert.equal(java.with.distribution, 'temurin');
    findStep((s) => s.uses?.startsWith('android-actions/setup-android@'), 'sets up the Android SDK');
  });

  test('installs, tests, stamps the version, prebuilds and assembles in mobile/', () => {
    assert.equal(job.defaults.run['working-directory'], 'mobile');
    assert.equal(job.defaults.run.shell, 'bash');
    const order = [
      /^npm ci$/m,
      /node --test /,
      /node scripts\/android-version\.mjs "\$GITHUB_REF_NAME"/,
      /npx expo prebuild --platform android --no-install/,
      /\(assembleRelease /,
    ].map((re) => steps.findIndex((s) => re.test(s.run ?? '')));
    for (const i of order) assert.ok(i >= 0, 'all build steps are present');
    assert.deepEqual([...order].sort((a, b) => a - b), order, 'build steps run in order');
    const stamp = steps[order[2]];
    assert.equal(stamp.if, "github.ref_type == 'tag'");
    const gradle = steps[order[4]];
    assert.equal(gradle['working-directory'], 'mobile/android');
    assert.match(gradle.run, /\.\/gradlew "\$\{args\[@\]\}"/);
  });

  test('the prebuild flags exist in this Expo SDK', () => {
    // `expo prebuild --help` (SDK 58): --no-install, --clean is the default, -p/--platform <all|android|ios>.
    assert.match(mobilePkg.dependencies.expo, /^~58\./);
    assert.match(stepRuns, /expo prebuild --platform android --no-install --clean/);
  });

  test('signs with the keystore secrets when present, else the debug keystore', () => {
    const secrets = ['ANDROID_KEYSTORE_BASE64', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD'];
    const prep = findStep((s) => s.name === 'Prepare signing', 'prepares signing');
    for (const name of secrets) assert.equal(prep.env[name], `\${{ secrets.${name} }}`);
    assert.match(prep.run, /if \[ -n "\$ANDROID_KEYSTORE_BASE64" \]/);
    assert.match(prep.run, /base64 --decode > "\$RUNNER_TEMP\/sonara-release\.jks"/);
    assert.match(prep.run, /SIGNING=release/);
    assert.match(prep.run, /SIGNING=debug/);
    const build = findStep((s) => /assembleRelease/.test(s.run ?? ''), 'builds');
    for (const p of ['store.file', 'store.password', 'key.alias', 'key.password']) {
      assert.ok(build.run.includes(`-Pandroid.injected.signing.${p}=`), `passes ${p}`);
    }
    assert.match(build.run, /if \[ "\$SIGNING" = "release" \]/);
    // Secrets never reach a ${{ }} inside a shell script (no script injection), only env.
    for (const s of steps) assert.doesNotMatch(s.run ?? '', /\$\{\{/, `step "${s.name ?? s.uses}" interpolates in run`);
    // The decoded keystore is removed and never uploaded.
    assert.match(stepRuns, /rm -f "\$RUNNER_TEMP\/sonara-release\.jks"/);
  });

  test('verifies the signature and uploads a stable asset name', () => {
    assert.equal(job.env.APK_NAME, 'sonara-remote.apk');
    assert.match(stepRuns, /apksigner" verify --print-certs/);
    assert.match(stepRuns, /CN=Android Debug/);
    const art = findStep((s) => s.uses?.startsWith('actions/upload-artifact@'), 'uploads the artifact');
    assert.equal(art.with.name, 'sonara-remote-apk');
    assert.match(art.with.path, /mobile\/dist\/sonara-remote\.apk$/m);
    assert.equal(art.with['if-no-files-found'], 'error');
  });

  test('uploads to the GitHub Release for tags with GITHUB_TOKEN', () => {
    const rel = findStep((s) => /gh release upload/.test(s.run ?? ''), 'uploads to the release');
    assert.equal(rel.if, "github.ref_type == 'tag'");
    assert.equal(rel.env.GH_TOKEN, '${{ github.token }}');
    assert.equal(rel.env.TAG, '${{ github.ref_name }}');
    assert.match(rel.run, /gh release create "\$TAG"/);
    assert.match(rel.run, /gh release upload "\$TAG" "dist\/\$APK_NAME" "dist\/\$APK_NAME\.sha256" --clobber/);
    const last = steps.at(-1);
    assert.equal(last, rel, 'release upload is the last step');
  });
});

describe('app.json for the APK', () => {
  test('package, versionCode and version agree', () => {
    assert.equal(app.android.package, 'com.sonara.remote');
    assert.ok(Number.isInteger(app.android.versionCode) && app.android.versionCode >= 1);
    assert.equal(app.android.versionCode, versionCodeFor(app.version));
  });

  test('registers the sonara:// scheme the QR /link page opens (Expo adds the Android intent filter)', async () => {
    assert.equal(app.scheme, 'sonara');
    const { buildDeepLink } = await import('../src/pairLink.js');
    const { appDeepLink, androidIntentUrl, APP_PACKAGE } = await import('../../web/ui/pairLink.js');
    assert.ok(buildDeepLink('192.168.1.20:4870', '123456').startsWith(`${app.scheme}://`));
    assert.ok(appDeepLink('192.168.1.20:4870', '123456').startsWith(`${app.scheme}://`));
    const intent = androidIntentUrl('192.168.1.20:4870', '123456');
    assert.ok(intent.includes(`;scheme=${app.scheme};`), intent);
    assert.ok(intent.includes(`;package=${app.android.package};`), intent);
    assert.equal(APP_PACKAGE, app.android.package);
  });

  test('allows cleartext ws:// and http:// to the computer on the LAN', () => {
    const plugin = app.plugins.find((p) => (Array.isArray(p) ? p[0] : p) === 'expo-build-properties');
    assert.ok(plugin, 'expo-build-properties plugin configured');
    assert.equal(plugin[1].android.usesCleartextTraffic, true);
    assert.ok(mobilePkg.dependencies['expo-build-properties'], 'expo-build-properties is a dependency');
  });

  test('packs only the llama.rn CPU variants a phone can pick, plus the generic fallback', () => {
    const plugin = app.plugins.find((p) => (Array.isArray(p) ? p[0] : p) === 'expo-build-properties');
    const excluded = plugin[1].android.packagingOptions.exclude;
    for (const v of ['v8', 'v8_2', 'v8_2_i8mm']) {
      assert.ok(excluded.includes(`**/librnllama_${v}.so`), v);
      assert.ok(excluded.includes(`**/librnllama_jni_${v}.so`), v);
    }
    // RNLlama.java ends with System.loadLibrary("rnllama_jni") and ("rnllama"): the generic build must stay, and so
    // must the variants modern phones load (dotprod, dotprod+i8mm, the Hexagon/OpenCL one).
    for (const keep of ['', '_v8_2_dotprod', '_v8_2_dotprod_i8mm', '_v8_2_dotprod_i8mm_hexagon_opencl']) {
      assert.ok(!excluded.some((e) => e === `**/librnllama${keep}.so` || e === `**/librnllama_jni${keep}.so`), keep || 'generic');
    }
  });

  test('uses the black-and-purple icons that exist in assets/', () => {
    assert.equal(app.backgroundColor, '#000000');
    assert.equal(app.android.adaptiveIcon.backgroundColor, '#000000');
    const files = [app.icon, ...['foregroundImage', 'backgroundImage', 'monochromeImage'].map((k) => app.android.adaptiveIcon[k])];
    for (const f of files) {
      assert.match(f, /^\.\/assets\/.+\.png$/);
      assert.ok(existsSync(join(MOBILE, f)), `${f} exists`);
    }
  });

  test('native folders and signing material stay out of git', () => {
    const ignore = readFileSync(join(MOBILE, '.gitignore'), 'utf8');
    for (const line of ['/android', '*.jks', '*.keystore', 'dist/']) assert.ok(ignore.split(/\r?\n/).includes(line), line);
  });
});

describe('android-version.mjs', () => {
  test('derives version and versionCode from tags', () => {
    assert.deepEqual(versionFromTag('v0.1.0'), { version: '0.1.0', versionCode: 1000, prerelease: false });
    assert.deepEqual(versionFromTag('v1.2.3'), { version: '1.2.3', versionCode: 1_002_003, prerelease: false });
    assert.deepEqual(versionFromTag('refs/tags/v0.2.0-beta.1'), { version: '0.2.0-beta.1', versionCode: 2000, prerelease: true });
    assert.equal(versionFromTag('2.0.0').versionCode, 2_000_000);
  });

  test('later tags always get a higher versionCode', () => {
    const tags = ['v0.0.1', 'v0.1.0', 'v0.1.9', 'v0.2.0', 'v0.10.0', 'v0.999.999', 'v1.0.0', 'v1.0.1', 'v2.0.0', 'v10.0.0'];
    const codes = tags.map((t) => versionFromTag(t).versionCode);
    for (let i = 1; i < codes.length; i++) assert.ok(codes[i] > codes[i - 1], `${tags[i]} > ${tags[i - 1]}`);
    assert.ok(versionFromTag('v2100.0.0').versionCode <= MAX_VERSION_CODE);
  });

  test('rejects tags it cannot map', () => {
    for (const t of ['', 'main', 'v1', 'v1.2', 'v1.2.3.4', 'v1.1000.0', 'v0.0.0', 'v2101.0.0']) {
      assert.throws(() => versionFromTag(t), undefined, t);
    }
  });

  test('applyVersion changes only version fields', () => {
    const next = applyVersion({ expo: app }, versionFromTag('v3.4.5'));
    assert.equal(next.expo.version, '3.4.5');
    assert.equal(next.expo.android.versionCode, 3_004_005);
    assert.equal(next.expo.android.package, app.android.package);
    assert.deepEqual(next.expo.plugins, app.plugins);
    assert.equal(app.android.versionCode, versionCodeFor(app.version), 'input not mutated');
  });
});
