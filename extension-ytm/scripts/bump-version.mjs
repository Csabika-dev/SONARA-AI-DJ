// Bumps the extension version in extension-ytm/manifest/base.json (both browsers take it from there).
// AMO signs every version number only once, so bump before each new signed Firefox build.
//
//   node extension-ytm/scripts/bump-version.mjs patch     0.2.0 -> 0.2.1
//   node extension-ytm/scripts/bump-version.mjs minor     0.2.1 -> 0.3.0
//   node extension-ytm/scripts/bump-version.mjs major     0.3.0 -> 1.0.0
//   node extension-ytm/scripts/bump-version.mjs 0.4.2     set exactly (must be higher than the current one)
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MANIFEST_DIR, versionProblem } from '../build.mjs';

/** Compare two versions numerically (missing parts count as 0). Pure. */
export function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/** The next version for a bump kind ('patch' | 'minor' | 'major') or an explicit higher version. Pure. */
export function nextVersion(current, how) {
  const [maj = 0, min = 0, pat = 0] = current.split('.').map(Number);
  let next;
  if (how === 'patch') next = `${maj}.${min}.${pat + 1}`;
  else if (how === 'minor') next = `${maj}.${min + 1}.0`;
  else if (how === 'major') next = `${maj + 1}.0.0`;
  else next = String(how ?? '').replace(/^v/, '');
  const problem = versionProblem(next);
  if (problem) throw new Error(`Use patch, minor, major or a version: ${problem}`);
  if (compareVersions(next, current) <= 0) throw new Error(`${next} is not higher than the current ${current}`);
  return next;
}

/** base.json text with its "version" value replaced, everything else byte-identical. Pure. */
export function setVersionText(text, version) {
  const re = /("version"\s*:\s*")([^"]*)(")/;
  if (!re.test(text)) throw new Error('base.json has no "version" field');
  return text.replace(re, `$1${version}$3`);
}

export function bumpVersion(how, { manifestDir = MANIFEST_DIR } = {}) {
  const file = join(manifestDir, 'base.json');
  const text = readFileSync(file, 'utf8');
  const current = JSON.parse(text).version;
  const next = nextVersion(current, how);
  writeFileSync(file, setVersionText(text, next));
  return { from: current, to: next };
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  try {
    const { from, to } = bumpVersion(process.argv[2] || 'patch');
    console.log(`SONARA for YouTube Music: ${from} -> ${to} (extension-ytm/manifest/base.json)`);
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
