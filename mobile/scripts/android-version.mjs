// Stamps the Android app version from a release tag, so every GitHub Release APK installs over the previous one.
//
//   node mobile/scripts/android-version.mjs v0.2.0      # writes expo.version + expo.android.versionCode to app.json
//   node mobile/scripts/android-version.mjs --check     # prints the version app.json has now
//
// Used by .github/workflows/android.yml before `expo prebuild`. Android only installs an update when its
// versionCode is higher than the installed one, so the code is derived from the tag:
//   vMAJOR.MINOR.PATCH  ->  MAJOR * 1_000_000 + MINOR * 1_000 + PATCH   (v0.1.0 -> 1000, v1.2.3 -> 1002003)
// A pre-release suffix (v0.2.0-beta.1) keeps the numbers of its base version.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_JSON = join(dirname(fileURLToPath(import.meta.url)), '..', 'app.json');

/** Highest versionCode Google Play / Android accept. */
export const MAX_VERSION_CODE = 2_100_000_000;

/**
 * Parses "v1.2.3", "1.2.3" or "refs/tags/v1.2.3-beta.1".
 * @returns {{ version: string, versionCode: number, prerelease: boolean }}
 */
export function versionFromTag(tag) {
  const name = String(tag ?? '').trim().replace(/^refs\/tags\//, '');
  const m = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/.exec(name);
  if (!m) throw new Error(`Not a version tag: "${name}" (expected vMAJOR.MINOR.PATCH)`);
  const [major, minor, patch] = [m[1], m[2], m[3]].map(Number);
  if (minor > 999 || patch > 999) throw new Error(`Minor and patch must be 0-999 for the versionCode: "${name}"`);
  const versionCode = versionCodeFor(`${major}.${minor}.${patch}`);
  return { version: `${major}.${minor}.${patch}${m[4] ?? ''}`, versionCode, prerelease: Boolean(m[4]) };
}

/** versionCode for a plain "MAJOR.MINOR.PATCH" version. */
export function versionCodeFor(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version));
  if (!m) throw new Error(`Not a version: "${version}"`);
  const code = Number(m[1]) * 1_000_000 + Number(m[2]) * 1_000 + Number(m[3]);
  if (code < 1 || code > MAX_VERSION_CODE) throw new Error(`versionCode out of range for "${version}": ${code}`);
  return code;
}

/** Returns a copy of the app.json object with the version applied. */
export function applyVersion(appJson, { version, versionCode }) {
  const out = structuredClone(appJson);
  out.expo.version = version;
  out.expo.android = { ...out.expo.android, versionCode };
  return out;
}

function main(argv) {
  const app = JSON.parse(readFileSync(APP_JSON, 'utf8'));
  if (argv[0] === '--check' || argv.length === 0) {
    console.log(`app.json: version ${app.expo.version}, versionCode ${app.expo.android?.versionCode}`);
    return;
  }
  const v = versionFromTag(argv[0]);
  writeFileSync(APP_JSON, `${JSON.stringify(applyVersion(app, v), null, 2)}\n`);
  console.log(`app.json: version ${v.version}, versionCode ${v.versionCode}${v.prerelease ? ' (pre-release)' : ''}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
