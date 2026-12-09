// Windows downloads (scripts/build-windows.mjs, scripts/windows/sonara.iss, .github/workflows/windows.yml), the Chrome
// store zip workflow and the store listing files. Pure parts and file checks only: nothing is downloaded or built.

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  APP_DIRS, PORTABLE_MARKER, START_CMD, appFiles, decodePng, icoFromPngs, parseArgs, pickNodeVersion, readZip, shaFromSums,
  startCmd, writeZip,
} from '../scripts/build-windows.mjs';
import { PORTABLE_MARKER as UPDATER_MARKER } from '../server/updater.js';
import { buildManifest } from '../extension-ytm/build.mjs';

const ROOT = join(import.meta.dirname, '..');
const read = (rel) => readFileSync(join(ROOT, ...rel.split('/')), 'utf8');

test('build-windows: options, Node.js version pick, SHASUMS256 lookup', () => {
  assert.deepEqual(parseArgs([]).setup, false);
  const o = parseArgs(['--setup', '--no-zip', '--node=v24.1.0']);
  assert.deepEqual([o.setup, o.zip, o.node], [true, false, '24.1.0']);
  assert.throws(() => parseArgs(['--node=24']), /x\.y\.z/);
  assert.throws(() => parseArgs(['--frob']), /Unknown option/);

  const index = [
    { version: 'v25.1.0', files: ['win-x64-zip'] },
    { version: 'v24.9.0', files: ['linux-x64'] },
    { version: 'v24.8.0', files: ['win-x64-zip', 'win-x64-msi'] },
    { version: 'v24.7.0', files: ['win-x64-zip'] },
  ];
  assert.equal(pickNodeVersion(index, 24), '24.8.0');
  assert.equal(pickNodeVersion(index, 23), null);
  assert.equal(pickNodeVersion(null, 24), null);

  const a = 'a'.repeat(64);
  const b = 'b'.repeat(64);
  const sums = `${a}  node-v24.8.0-win-arm64.zip\n${b}  node-v24.8.0-win-x64.zip\n`;
  assert.equal(shaFromSums(sums, 'node-v24.8.0-win-x64.zip'), b);
  assert.equal(shaFromSums(sums, 'node-v24.8.0-win-x86.zip'), null);
});

test('build-windows: Start SONARA.cmd runs the bundled node on the launcher and opens port 4870', () => {
  const cmd = startCmd();
  assert.equal(START_CMD, 'Start SONARA.cmd');
  assert.match(cmd, /^@echo off\r\n/);
  assert.match(cmd, /cd \/d "%~dp0"/);
  assert.match(cmd, /set "PATH=%~dp0node;%PATH%"/);
  assert.match(cmd, /"%~dp0node\\node\.exe" server\\launcher\.js/);
  assert.match(cmd, /http:\/\/localhost:4870/);
  assert.ok(!cmd.replace(/\r\n/g, '').includes('\n'), 'CRLF line endings only');
});

test('build-windows: the portable marker has the name the updater looks for', () => {
  assert.equal(PORTABLE_MARKER, UPDATER_MARKER);
});

test('build-windows: ships git-tracked app files only, never data, tests or dev folders', () => {
  const files = appFiles();
  assert.ok(files.includes('package.json') && files.includes('package-lock.json') && files.includes('LICENSE'));
  assert.ok(files.includes('server/launcher.js') && files.includes('server/index.js'));
  for (const f of files) {
    const top = f.split('/')[0];
    assert.ok(APP_DIRS.includes(top) || !f.includes('/'), `unexpected ${f}`);
    assert.doesNotMatch(f, /(^|\/)(data|test|node_modules|\.git)\//, f);
  }
  assert.ok(!files.some((f) => f.startsWith('mobile/') || f.startsWith('extension-ytm/') || f.startsWith('.github/')));
});

test('build-windows: zip writer and reader round-trip', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sonara-winzip-'));
  try {
    mkdirSync(join(dir, 'in', 'node'), { recursive: true });
    writeFileSync(join(dir, 'in', 'a.txt'), 'hello '.repeat(100));
    writeFileSync(join(dir, 'in', 'node', 'b.bin'), Buffer.from([1, 2, 3]));
    const r = writeZip(join(dir, 'in'), join(dir, 'out.zip'), 'SONARA');
    assert.equal(r.entries, 2);
    const back = readZip(readFileSync(join(dir, 'out.zip')));
    assert.deepEqual(back.map((e) => e.name), ['SONARA/a.txt', 'SONARA/node/b.bin']);
    assert.equal(back[0].data.toString(), 'hello '.repeat(100));
    assert.deepEqual([...back[1].data], [1, 2, 3]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('build-windows: sonara.ico is a 4-frame 32-bit icon made from the extension icons', () => {
  const pngs = ['16', '32', '48', '128'].map((s) => readFileSync(join(ROOT, 'extension-ytm', 'icons', `icon-${s}.png`)));
  const png = decodePng(pngs[0]);
  assert.deepEqual([png.width, png.height, png.rgba.length], [16, 16, 16 * 16 * 4]);
  const ico = icoFromPngs(pngs);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 4);
  assert.deepEqual([0, 1, 2, 3].map((i) => ico[6 + i * 16]), [16, 32, 48, 128]);
});

test('sonara.iss: per-user install without admin, shortcuts, and data kept unless the user says yes', () => {
  const iss = read('scripts/windows/sonara.iss');
  assert.match(iss, /^PrivilegesRequired=lowest$/m);
  assert.match(iss, /^DefaultDirName=\{localappdata\}\\Programs\\SONARA$/m);
  assert.match(iss, /^OutputBaseFilename=SONARA-Setup$/m);
  assert.match(iss, /\{autoprograms\}\\SONARA"; Filename: "\{app\}\\Start SONARA\.cmd"/);
  assert.match(iss, /\{autodesktop\}\\SONARA".*Tasks: desktopicon/);
  assert.match(iss, /Name: "desktopicon".*Flags: unchecked/);
  const uninstallDelete = iss.split('[UninstallDelete]')[1].split('[Code]')[0];
  assert.doesNotMatch(uninstallDelete, /\\data/i, 'data is never deleted without asking');
  assert.match(iss, /MsgBox\('Also delete your SONARA data\?'/);
  assert.match(iss, /MB_YESNO or MB_DEFBUTTON2\) = IDYES then\s*\n\s*DelTree\(DataDir/);
  assert.match(iss, /not UninstallSilent/);
});

test('windows.yml: tag + manual (tag input), Inno Setup from choco, uploads with --clobber', () => {
  const y = read('.github/workflows/windows.yml');
  assert.match(y, /tags: \['v\*'\]/);
  assert.match(y, /workflow_dispatch:\s*\n\s*inputs:\s*\n\s*tag:/);
  assert.match(y, /runs-on: windows-latest/);
  assert.match(y, /choco install innosetup/);
  assert.match(y, /node scripts\/build-windows\.mjs --setup/);
  assert.match(y, /ref: \$\{\{ inputs\.tag && format\('refs\/tags\/\{0\}', inputs\.tag\) \|\| github\.ref \}\}/);
  assert.match(y, /gh release upload "\$TAG" SONARA-Setup\.exe SONARA-Setup\.exe\.sha256 SONARA-windows-portable\.zip SONARA-windows-portable\.zip\.sha256 --clobber/);
  assert.match(y, /flags=\(--verify-tag --title "SONARA \$TAG" --generate-notes\)/);
});

test('chrome-extension.yml: production Chrome build, sonara-ytm-chrome-<version>.zip on the release', () => {
  const y = read('.github/workflows/chrome-extension.yml');
  assert.match(y, /tags: \['v\*'\]/);
  assert.match(y, /node extension-ytm\/build\.mjs --prod --zip --target=chrome --version=/);
  assert.match(y, /release\/sonara-ytm-chrome-\$V\.zip/);
  assert.match(y, /gh release upload "\$TAG" release\/\* --clobber/);
});

test('firefox-addon.yml: listed channel by variable or input, AMO metadata, clean skip without keys', () => {
  const y = read('.github/workflows/firefox-addon.yml');
  assert.match(y, /AMO_CHANNEL: \$\{\{ inputs\.channel \|\| vars\.AMO_CHANNEL \|\| 'unlisted' \}\}/);
  assert.match(y, /options: \[unlisted, listed\]/);
  assert.match(y, /listed\) extra=\(--amo-metadata=docs\/store\/amo-metadata\.json\) ;;/);
  assert.match(y, /--channel="\$AMO_CHANNEL"/);
  assert.match(y, /if: env\.HAS_AMO != 'true'\s*\n\s*run: echo "::notice::/);
  assert.match(y, /continue-on-error: \$\{\{ env\.AMO_CHANNEL == 'listed' \}\}/);
});

test('amo-metadata.json: valid listing fields for a listed AMO submission', () => {
  const m = JSON.parse(read('docs/store/amo-metadata.json'));
  assert.ok(m.summary['en-US'].length <= 250);
  assert.deepEqual(m.categories, { firefox: ['photos-music-videos'] });
  assert.equal(m.version.license, 'GPL-3.0-only');
  assert.match(m.version.approval_notes, /node extension-ytm\/build\.mjs --prod --target=firefox/);
  const listing = read('docs/store/firefox-listing.md');
  assert.ok(listing.replace(/\s+/g, ' ').includes(m.summary['en-US']), 'firefox-listing.md has the same summary');
  const ff = buildManifest('firefox');
  assert.equal(ff.browser_specific_settings.gecko.id, 'sonara-ytm@sonara-ai-dj');
  assert.deepEqual(ff.browser_specific_settings.gecko.data_collection_permissions, { required: ['none'] });
});

test('chrome-listing.md: a justification for every permission and host permission in the Chrome manifest', () => {
  const doc = read('docs/store/chrome-listing.md');
  const m = buildManifest('chrome');
  for (const p of [...m.permissions, ...m.host_permissions, ...m.optional_host_permissions]) {
    assert.ok(doc.includes(`\`${p}\``), `no justification for ${p}`);
  }
  assert.match(doc, /Single purpose/);
  assert.match(doc, /remote code/i);
  assert.match(doc, /SONARA Capture.*not listed/s);
});

test('public repo hygiene: new install and store files carry no machine paths or secrets', () => {
  for (const f of ['scripts/build-windows.mjs', 'scripts/windows/sonara.iss', '.github/workflows/windows.yml', '.github/workflows/chrome-extension.yml',
    'docs/store/firefox-listing.md', 'docs/store/chrome-listing.md', 'docs/store/amo-metadata.json', 'README.md']) {
    const t = read(f);
    assert.doesNotMatch(t, /[A-Z]:\\Users\\|\/home\/[a-z]|\/Users\/[a-z]/, `${f}: machine path`);
    assert.doesNotMatch(t, /\b[0-9a-f]{64}\b/, `${f}: looks like a secret`);
    assert.doesNotMatch(t, /[\w.+-]+@(gmail|outlook|hotmail|yahoo)\./i, `${f}: email address`);
  }
});
