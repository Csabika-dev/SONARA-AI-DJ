// Builds SONARA for YouTube Music (with zips) and copies it to a folder on the Desktop:
//
//   %USERPROFILE%\Desktop\SONARA for YouTube Music\
//     chrome\                     Chrome: Load unpacked this folder once; later just press reload on the card
//     firefox\                    Firefox: about:debugging → Load Temporary Add-on → firefox\manifest.json
//     sonara-ytm-firefox.zip      for AMO (unlisted) signing
//     sonara-ytm-chrome.zip
//     HOW TO INSTALL.txt
//
// The folder paths stay the same across exports, so an unpacked install only needs a reload after re-exporting.
// Options: --no-build (copy the current dist as is), --dest=<dir>, --dev (no minify). Env SONARA_EXPORT_DIR overrides.
import { existsSync, mkdirSync, rmSync, cpSync, copyFileSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build, DIST_DIR, TARGETS, BuildError } from '../build.mjs';

export const FOLDER_NAME = 'SONARA for YouTube Music';
/**
 * Hand-made unpacked install folders directly on the Desktop that an export also refreshes (when they exist and
 * hold an extension), so a browser that loaded them only needs a reload: Desktop folder name → build target.
 */
export const EXTRA_INSTALL_DIRS = Object.freeze({ 'YT Music Auto DJ': 'chrome', 'SONARA for YouTube Music (Firefox)': 'firefox' });

/**
 * The Desktop the user actually sees. On Windows that is the shell's Desktop folder (OneDrive often redirects it
 * and leaves an empty %USERPROFILE%\Desktop behind), asked from Windows itself; null when unknown.
 */
export function shellDesktop({ platform = process.platform, run = execFileSync } = {}) {
  if (platform !== 'win32') return null;
  try {
    const out = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "[Environment]::GetFolderPath('Desktop')"], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    const dir = String(out || '').trim();
    return dir || null;
  } catch {
    return null;
  }
}

/**
 * The Desktop folder. SONARA_EXPORT_DIR wins; then the shell's Desktop (Windows, see shellDesktop); then a
 * OneDrive Desktop before %USERPROFILE%\Desktop (with OneDrive on, the profile one is a leftover).
 */
export function resolveDesktop({ env = process.env, home = homedir(), exists = existsSync, shell = () => shellDesktop() } = {}) {
  const profile = env.USERPROFILE || env.HOME || home;
  const candidates = [];
  const s = shell();
  if (s) candidates.push(s);
  if (env.OneDrive) candidates.push(join(env.OneDrive, 'Desktop'));
  candidates.push(join(profile, 'OneDrive', 'Desktop'));
  candidates.push(join(profile, 'Desktop'));
  return candidates.find((d) => exists(d)) || join(profile, 'Desktop');
}

/** The Desktop export folder (SONARA_EXPORT_DIR when set, else <Desktop>\SONARA for YouTube Music). */
export function resolveExportDir({ env = process.env, home = homedir(), exists = existsSync, shell } = {}) {
  if (env.SONARA_EXPORT_DIR) return resolve(env.SONARA_EXPORT_DIR);
  return join(resolveDesktop({ env, home, exists, shell }), FOLDER_NAME);
}

/**
 * Refresh the hand-made install folders on `desktop` (EXTRA_INSTALL_DIRS) that already hold an extension
 * (manifest.json). Returns the refreshed folders.
 */
export function refreshExtraInstalls({ distDir = DIST_DIR, desktop, dirs = EXTRA_INSTALL_DIRS } = {}) {
  const done = [];
  if (!desktop) return done;
  for (const [name, target] of Object.entries(dirs)) {
    const out = join(desktop, name);
    if (!existsSync(join(out, 'manifest.json'))) continue;
    const src = join(distDir, target);
    if (!existsSync(join(src, 'manifest.json'))) throw new BuildError(`No ${target} build in ${src}. Run "npm run build:ytm" first.`, 'NO_DIST');
    if (dirname(out) !== desktop || basename(out) !== name) throw new BuildError(`Unexpected export path ${out}`, 'UNSAFE_PATH');
    rmSync(out, { recursive: true, force: true });
    cpSync(src, out, { recursive: true, filter: (p) => !p.endsWith('.map') });
    done.push(out);
  }
  return done;
}

export function installText(version) {
  return [
    `SONARA for YouTube Music ${version}`,
    '',
    'CHROME (or Edge, Brave)',
    '  1. Open chrome://extensions and turn on Developer mode (top right).',
    '  2. Click "Load unpacked" and choose the "chrome" folder next to this file.',
    '  3. Open https://music.youtube.com and click the purple SONARA button (bottom right).',
    '  Updating: run "npm run export:ytm" again, then press the reload icon on the SONARA card.',
    '',
    'FIREFOX 140 or newer',
    '  Quick test (removed when Firefox restarts):',
    '  1. Open about:debugging#/runtime/this-firefox',
    '  2. Click "Load Temporary Add-on..." and choose firefox\\manifest.json next to this file.',
    '  3. If Firefox shows a SONARA welcome tab, press "Grant access". SONARA needs all three sites:',
    '     music.youtube.com, www.youtube.com and www.youtube-nocookie.com (the decks are YouTube players).',
    '     "Always allow on music.youtube.com" in the Extensions menu is NOT enough on its own; use',
    '     "Grant access" on the welcome page, or about:addons > SONARA > Permissions and allow all three.',
    '  Permanent install: sign sonara-ytm-firefox.zip as an unlisted add-on on addons.mozilla.org',
    '  (or run "npx web-ext sign" as described in extension-ytm/README.md) and open the .xpi in Firefox.',
    '  Updating a temporary add-on: run "npm run export:ytm" again, then press Reload in about:debugging.',
    '',
    'Sign in to YouTube Music to use your playlists and Liked songs.',
    '',
  ].join('\r\n');
}

/** Copy a built dist into `dest` (replacing the old chrome/firefox folders and zips). Returns the copied paths. */
export function copyDist({ distDir = DIST_DIR, dest, version }) {
  const copied = [];
  mkdirSync(dest, { recursive: true });
  for (const target of Object.keys(TARGETS)) {
    const src = join(distDir, target);
    if (!existsSync(join(src, 'manifest.json'))) {
      throw new BuildError(`No ${target} build in ${src}. Run "npm run build:ytm" first.`, 'NO_DIST');
    }
    const out = join(dest, target);
    if (basename(out) !== target || dirname(out) !== dest) throw new BuildError(`Unexpected export path ${out}`, 'UNSAFE_PATH');
    rmSync(out, { recursive: true, force: true });
    cpSync(src, out, { recursive: true, filter: (p) => !p.endsWith('.map') });
    copied.push(out);
    const zip = join(distDir, TARGETS[target].zip);
    if (existsSync(zip)) {
      copyFileSync(zip, join(dest, TARGETS[target].zip));
      copied.push(join(dest, TARGETS[target].zip));
    }
  }
  const v = version || JSON.parse(readFileSync(join(distDir, 'chrome', 'manifest.json'), 'utf8')).version;
  const txt = join(dest, 'HOW TO INSTALL.txt');
  writeFileSync(txt, installText(v));
  copied.push(txt);
  return copied;
}

/** Build (unless noBuild) and export. `desktop`: where to look for hand-made install folders (null: skip). */
export async function exportDesktop({ dest = resolveExportDir(), noBuild = false, prod = true, distDir = DIST_DIR, desktop = null, log = () => {} } = {}) {
  if (!noBuild) await build({ outDir: distDir, prod, zip: true, log });
  const copied = copyDist({ distDir, dest });
  log(`Exported to ${dest}`);
  const extra = refreshExtraInstalls({ distDir, desktop });
  for (const d of extra) log(`Updated ${d}`);
  return { dest, copied, extra };
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const destArg = args.find((a) => a.startsWith('--dest='));
  try {
    const desktop = destArg || process.env.SONARA_EXPORT_DIR ? null : resolveDesktop();
    const res = await exportDesktop({
      dest: destArg ? resolve(destArg.slice(7)) : desktop ? join(desktop, FOLDER_NAME) : resolveExportDir(),
      desktop,
      noBuild: args.includes('--no-build'),
      prod: !args.includes('--dev'),
      log: (m) => console.log(m),
    });
    console.log(`Chrome:  Load unpacked → ${join(res.dest, 'chrome')}`);
    console.log(`Firefox: Load Temporary Add-on → ${join(res.dest, 'firefox', 'manifest.json')}`);
  } catch (err) {
    console.error(err instanceof BuildError ? err.message : err);
    process.exitCode = 1;
  }
}
