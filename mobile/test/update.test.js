// Run: node --test mobile/test/
// App update check (src/update.js): version order, the once-a-day rule, "Later" per version, the GitHub fetch with
// a fake fetch (never the network), and the wiring of the banner into the app.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APK_URL,
  CHECK_INTERVAL_MS,
  RELEASE_API,
  compareVersions,
  dismissUpdate,
  fetchLatestVersion,
  isNewer,
  normalizeUpdateState,
  normalizeVersion,
  parseRelease,
  parseVersion,
  runUpdateCheck,
  shouldCheck,
  shouldShowUpdate,
} from '../src/update.js';
import en from '../src/i18n/en.js';
import hu from '../src/i18n/hu.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (f) => readFileSync(join(root, f), 'utf8');
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 7, 12);

function fakeFetch(body, { ok = true, status = 200, fail = null } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    if (fail) throw fail;
    return { ok, status, json: async () => (typeof body === 'function' ? body() : body) };
  };
  fn.calls = calls;
  return fn;
}

describe('versions', () => {
  test('parse and normalise tags', () => {
    assert.deepEqual(parseVersion('v0.7.0'), { major: 0, minor: 7, patch: 0, pre: null });
    assert.deepEqual(parseVersion('1.2.3-beta.1'), { major: 1, minor: 2, patch: 3, pre: 'beta.1' });
    assert.equal(parseVersion('latest'), null);
    assert.equal(parseVersion(null), null);
    assert.equal(normalizeVersion('v0.7.0'), '0.7.0');
    assert.equal(normalizeVersion(' v1.0.0-rc.2+build '), '1.0.0-rc.2');
    assert.equal(normalizeVersion('7'), null);
  });

  test('semver order, numeric not alphabetic', () => {
    assert.equal(compareVersions('0.7.0', '0.6.0'), 1);
    assert.equal(compareVersions('v0.10.0', '0.9.9'), 1);
    assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
    assert.equal(compareVersions('v1.0.0', '1.0.0'), 0);
    assert.equal(compareVersions('0.6.1', '0.7.0'), -1);
    assert.equal(compareVersions('2.0.0', '10.0.0'), -1);
    // a release is newer than its pre-releases; pre-releases order by their parts
    assert.equal(compareVersions('1.0.0', '1.0.0-beta.1'), 1);
    assert.equal(compareVersions('1.0.0-beta.2', '1.0.0-beta.10'), -1);
    assert.equal(compareVersions('1.0.0-alpha', '1.0.0-beta'), -1);
    assert.equal(compareVersions('1.0.0-beta', '1.0.0-beta.1'), -1);
    // junk is never newer
    assert.equal(compareVersions('nope', '0.6.0'), 0);
    assert.equal(isNewer('garbage', '0.6.0'), false);
    assert.equal(isNewer('0.7.0', 'garbage'), false);
    assert.equal(isNewer('v0.7.0', '0.6.0'), true);
  });
});

describe('when to check and when to show', () => {
  test('at most once a day', () => {
    assert.equal(shouldCheck(0, NOW), true, 'never checked');
    assert.equal(shouldCheck(undefined, NOW), true);
    assert.equal(shouldCheck('junk', NOW), true);
    assert.equal(shouldCheck(NOW - 1000, NOW), false, 'checked a second ago');
    assert.equal(shouldCheck(NOW - DAY + 1, NOW), false);
    assert.equal(shouldCheck(NOW - DAY, NOW), true, 'a day ago');
    assert.equal(shouldCheck(NOW + 5 * DAY, NOW), true, 'clock went back: check again');
    assert.equal(CHECK_INTERVAL_MS, DAY);
  });

  test('only a newer version the user did not put off', () => {
    assert.equal(shouldShowUpdate({ current: '0.6.0', latest: '0.7.0', dismissed: null }), true);
    assert.equal(shouldShowUpdate({ current: '0.6.0', latest: '0.7.0', dismissed: '0.7.0' }), false, 'Later hides it');
    assert.equal(shouldShowUpdate({ current: '0.6.0', latest: '0.7.0', dismissed: 'v0.7.0' }), false);
    assert.equal(shouldShowUpdate({ current: '0.6.0', latest: '0.8.0', dismissed: '0.7.0' }), true, 'a newer one shows again');
    assert.equal(shouldShowUpdate({ current: '0.7.0', latest: '0.7.0' }), false, 'up to date');
    assert.equal(shouldShowUpdate({ current: '0.8.0', latest: '0.7.0' }), false, 'cached latest older than the app');
    assert.equal(shouldShowUpdate({ current: '0.6.0', latest: null }), false);
    assert.equal(shouldShowUpdate(), false);
  });

  test('stored state is normalised; Later records the version', () => {
    assert.deepEqual(normalizeUpdateState(null), { checkedAt: 0, latest: null, dismissed: null });
    assert.deepEqual(normalizeUpdateState({ checkedAt: NOW, latest: 'v0.7.0', dismissed: 'x' }), {
      checkedAt: NOW,
      latest: '0.7.0',
      dismissed: null,
    });
    assert.deepEqual(dismissUpdate({ checkedAt: NOW, latest: '0.7.0' }, 'v0.7.0'), { checkedAt: NOW, latest: '0.7.0', dismissed: '0.7.0' });
  });
});

describe('GitHub release', () => {
  test('parseRelease reads tag_name and skips drafts and pre-releases', () => {
    assert.deepEqual(parseRelease({ tag_name: 'v0.7.0', published_at: '2026-12-01T10:00:00Z' }), {
      version: '0.7.0',
      publishedAt: '2026-12-01T10:00:00Z',
    });
    assert.equal(parseRelease({ tag_name: 'v0.7.0', draft: true }), null);
    assert.equal(parseRelease({ tag_name: 'v0.8.0-beta.1', prerelease: true }), null);
    assert.equal(parseRelease({ tag_name: 'nightly' }), null);
    assert.equal(parseRelease(null), null);
    assert.equal(parseRelease('text'), null);
  });

  test('fetchLatestVersion asks the releases/latest API with the GitHub accept header', async () => {
    const f = fakeFetch({ tag_name: 'v0.7.0' });
    assert.equal(await fetchLatestVersion(f), '0.7.0');
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].url, RELEASE_API);
    assert.equal(RELEASE_API, 'https://api.github.com/repos/Csabika-dev/SONARA-AI-DJ/releases/latest');
    assert.equal(f.calls[0].init.headers.Accept, 'application/vnd.github+json');
  });

  test('failures are silent: null for a network error, an HTTP error, bad JSON or no fetch', async () => {
    assert.equal(await fetchLatestVersion(fakeFetch(null, { fail: new TypeError('Network request failed') })), null);
    assert.equal(await fetchLatestVersion(fakeFetch({ message: 'rate limited' }, { ok: false, status: 403 })), null);
    assert.equal(
      await fetchLatestVersion(
        fakeFetch(() => {
          throw new SyntaxError('Unexpected token');
        }),
      ),
      null,
    );
    assert.equal(await fetchLatestVersion(undefined), null);
  });

  test('a request that hangs is aborted after the timeout', async () => {
    const hang = (url, init) =>
      new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted'))));
    assert.equal(await fetchLatestVersion(hang, { timeoutMs: 20 }), null);
  });
});

describe('runUpdateCheck', () => {
  test('first start checks and stores the time and the latest version', async () => {
    const f = fakeFetch({ tag_name: 'v0.7.0' });
    const { state, changed } = await runUpdateCheck({ state: null, fetch: f, now: NOW });
    assert.equal(changed, true);
    assert.deepEqual(state, { checkedAt: NOW, latest: '0.7.0', dismissed: null });
  });

  test('a second start the same day does not touch the network but keeps the cached version', async () => {
    const f = fakeFetch({ tag_name: 'v0.8.0' });
    const { state, changed } = await runUpdateCheck({
      state: { checkedAt: NOW - 3600_000, latest: '0.7.0', dismissed: '0.7.0' },
      fetch: f,
      now: NOW,
    });
    assert.equal(f.calls.length, 0);
    assert.equal(changed, false);
    assert.deepEqual(state, { checkedAt: NOW - 3600_000, latest: '0.7.0', dismissed: '0.7.0' });
  });

  test('the next day it checks again; a failed check keeps the last known version and still counts', async () => {
    const offline = fakeFetch(null, { fail: new TypeError('Network request failed') });
    const { state, changed } = await runUpdateCheck({
      state: { checkedAt: NOW - DAY - 1, latest: '0.7.0', dismissed: null },
      fetch: offline,
      now: NOW,
    });
    assert.equal(offline.calls.length, 1);
    assert.equal(changed, true);
    assert.deepEqual(state, { checkedAt: NOW, latest: '0.7.0', dismissed: null });
  });
});

describe('wiring', () => {
  test('the APK URL is the one the Android workflow publishes', () => {
    assert.equal(APK_URL, 'https://github.com/Csabika-dev/SONARA-AI-DJ/releases/latest/download/sonara-remote.apk');
    assert.ok(read('../.github/workflows/android.yml').includes(APK_URL));
  });

  test('the banner opens the APK with Linking, knows the app version from app.json and remembers its state', () => {
    const src = read('src/components/UpdateBanner.js');
    assert.match(src, /Linking\.openURL\(APK_URL\)/);
    assert.match(src, /import appJson from '\.\.\/\.\.\/app\.json'/);
    assert.match(src, /loadUpdateState/);
    assert.match(src, /saveUpdateState/);
    assert.match(src, /useT\(\)/);
    assert.doesNotMatch(src, /api\/health/, 'the paired computer version is no reason to nag');
    const storage = read('src/storage.js');
    assert.match(storage, /export async function loadUpdateState/);
    assert.match(storage, /export async function saveUpdateState/);
  });

  test('App owns one update hook and shows the card on both the connect and the main screen', () => {
    const app = read('App.js');
    assert.equal(app.match(/useAppUpdate\(\)/g).length, 1);
    assert.equal(app.match(/<UpdateBanner /g).length, 2);
  });

  test('no new dependency for the update check', () => {
    const pkg = JSON.parse(read('package.json'));
    for (const dep of ['expo-constants', 'expo-updates', 'expo-application']) assert.ok(!(dep in pkg.dependencies), dep);
  });

  test('strings exist in English and Hungarian with the version placeholder', () => {
    for (const k of ['update.available', 'update.note', 'update.download', 'update.later', 'update.downloadA11y']) {
      assert.ok(en[k], `en ${k}`);
      assert.ok(hu[k], `hu ${k}`);
    }
    assert.match(en['update.available'], /\{version\}/);
    assert.match(hu['update.available'], /\{version\}/);
  });
});
