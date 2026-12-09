// Permanent Firefox install for SONARA for YouTube Music: AMO-valid manifest, release version stamping,
// extension-ytm/scripts/sign-firefox.mjs (web-ext sign --channel=unlisted, credentials from the environment only),
// extension-ytm/scripts/bump-version.mjs, the firefox-addon.yml workflow and docs/FIREFOX-SIGNING.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { buildManifest, parseArgs, versionProblem, MANIFEST_DIR, BuildError } from '../extension-ytm/build.mjs';
import {
  parseSignArgs,
  resolveCredentials,
  webExtSignArgs,
  webExtEnv,
  redact,
  versionFromTag,
  sourceFiles,
  gitTrackedFiles,
  sourceArchive,
  sourceReadme,
  signFirefox,
  pickSignedXpi,
  hintFor,
  signedXpiName,
  SignError,
  DEFAULT_TIMEOUT_MS,
} from '../extension-ytm/scripts/sign-firefox.mjs';
import { nextVersion, compareVersions, setVersionText, bumpVersion } from '../extension-ytm/scripts/bump-version.mjs';
import { ROOT } from './ytm-helpers.js';

const tmp = (name) => mkdtempSync(join(tmpdir(), `sonara-ffsign-${name}-`));
const write = (file, content) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};
const CREDS_ENV = { WEB_EXT_API_KEY: 'user:1234:567', WEB_EXT_API_SECRET: 'f00dfeedcafe0123456789abcdef' };

/** Minimal zip reader: name -> Buffer. */
function readZip(buf) {
  const out = new Map();
  let p = 0;
  while (buf.readUInt32LE(p) === 0x04034b50) {
    const method = buf.readUInt16LE(p + 8);
    const size = buf.readUInt32LE(p + 18);
    const nameLen = buf.readUInt16LE(p + 26);
    const name = buf.toString('utf8', p + 30, p + 30 + nameLen);
    const body = buf.subarray(p + 30 + nameLen, p + 30 + nameLen + size);
    out.set(name, method === 8 ? inflateRawSync(body) : body);
    p += 30 + nameLen + size;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Manifest: AMO rules

test('firefox manifest: stable AMO-valid gecko id, min versions matching the keys used, no data collection', () => {
  const m = buildManifest('firefox');
  const gecko = m.browser_specific_settings.gecko;
  assert.equal(gecko.id, 'sonara-ytm@sonara-ai-dj');
  // AMO accepts a GUID in braces or an email-like id of [a-z0-9-._], at most 64 characters
  assert.match(gecko.id, /^[a-z0-9-._]*@[a-z0-9-._]+$/i);
  assert.ok(gecko.id.length <= 64);
  assert.doesNotMatch(gecko.id, /@(mozilla\.(com|org)|.*\.mozilla\.(com|org)|temporary-addon)$/i, 'reserved Mozilla domains');
  assert.doesNotMatch(gecko.id, /noreply\.github|\.local$/i, 'an id the project owns, not a mail or mDNS domain');
  // data_collection_permissions: required by AMO for new add-ons, understood from Firefox 140 / Android 142
  assert.deepEqual(gecko.data_collection_permissions, { required: ['none'] });
  assert.equal(gecko.data_collection_permissions.optional, undefined);
  assert.ok(Number.parseFloat(gecko.strict_min_version) >= 140);
  assert.ok(Number.parseFloat(m.browser_specific_settings.gecko_android.strict_min_version) >= 142);
  assert.equal(gecko.update_url, undefined, 'AMO-signed add-ons must not carry a self-hosted update_url');
  assert.equal(versionProblem(m.version), null);
});

test('versionProblem: valid in both Chrome and Firefox only', () => {
  for (const ok of ['0.2.0', '1', '1.2', '1.2.3.4', '65535.0.1', '10.0.0']) assert.equal(versionProblem(ok), null, ok);
  for (const bad of ['', 'v1.0.0', '1.0.0-beta.1', '01.0', '1.02.0', '1.2.3.4.5', '1..2', '65536.0', '0', '0.0.0', ' 1.0', null, 1]) {
    assert.ok(versionProblem(bad), String(bad));
  }
});

test('buildManifest/parseArgs: --version stamps a release version without touching base.json', () => {
  const base = JSON.parse(readFileSync(join(MANIFEST_DIR, 'base.json'), 'utf8'));
  assert.equal(buildManifest('firefox', { version: '7.8.9' }).version, '7.8.9');
  assert.equal(buildManifest('chrome', { version: '7.8.9' }).version, '7.8.9');
  assert.equal(buildManifest('firefox').version, base.version);
  assert.throws(() => buildManifest('firefox', { version: '1.0.0-rc1' }), (e) => e instanceof BuildError && e.code === 'BAD_VERSION');
  assert.equal(parseArgs(['--version=v0.3.1']).version, '0.3.1');
  assert.equal(parseArgs([]).version, undefined);
  assert.throws(() => parseArgs(['--version=latest']), /Bad --version/);
});

// ---------------------------------------------------------------------------------------------------------------
// sign-firefox.mjs: pure parts

test('parseSignArgs: defaults to unlisted, refuses keys on the command line', () => {
  const d = parseSignArgs([]);
  assert.equal(d.channel, 'unlisted');
  assert.equal(d.skipBuild, false);
  assert.equal(d.source, true);
  assert.equal(d.timeoutMs, DEFAULT_TIMEOUT_MS);
  const o = parseSignArgs(['--version=v0.4.0', '--skip-build', '--dry-run', '--no-source', '--timeout=1000']);
  assert.deepEqual([o.version, o.skipBuild, o.dryRun, o.source, o.timeoutMs], ['0.4.0', true, true, false, 1000]);
  assert.throws(() => parseSignArgs(['--api-key=user:1:2']), /not accepted on the command line/);
  assert.throws(() => parseSignArgs(['--api-secret=abc']), /WEB_EXT_API_SECRET/);
  assert.throws(() => parseSignArgs(['--version=1.0-beta']), /Bad --version/);
  assert.throws(() => parseSignArgs(['--channel=beta']), /unlisted or listed/);
  assert.throws(() => parseSignArgs(['--timeout=0']), /positive/);
  assert.throws(() => parseSignArgs(['--frobnicate']), (e) => e instanceof SignError && e.code === 'BAD_ARGS');
});

test('resolveCredentials: WEB_EXT_* first, AMO_JWT_* (GitHub secret names) as fallback, both halves required', () => {
  assert.equal(resolveCredentials({}), null);
  assert.equal(resolveCredentials({ WEB_EXT_API_KEY: 'k' }), null);
  assert.equal(resolveCredentials({ WEB_EXT_API_KEY: '  ', WEB_EXT_API_SECRET: 's' }), null);
  assert.deepEqual(resolveCredentials({ AMO_JWT_ISSUER: ' user:1:2 ', AMO_JWT_SECRET: 'sec' }), { apiKey: 'user:1:2', apiSecret: 'sec', source: 'AMO_JWT_ISSUER/AMO_JWT_SECRET' });
  const both = resolveCredentials({ WEB_EXT_API_KEY: 'a', WEB_EXT_API_SECRET: 'b', AMO_JWT_ISSUER: 'c', AMO_JWT_SECRET: 'd' });
  assert.equal(both.apiKey, 'a');
  assert.equal(both.source, 'WEB_EXT_API_KEY/WEB_EXT_API_SECRET');
});

test('webExtSignArgs/webExtEnv: unlisted sign with source upload; secrets only in the child environment', () => {
  const args = webExtSignArgs({ sourceDir: '/x/firefox', artifactsDir: '/x/out', sourceArchive: '/x/src.zip' });
  assert.equal(args[0], 'sign');
  assert.ok(args.includes('--channel=unlisted'));
  assert.ok(args.includes('--source-dir=/x/firefox'));
  assert.ok(args.includes('--artifacts-dir=/x/out'));
  assert.ok(args.includes('--upload-source-code=/x/src.zip'));
  assert.ok(args.includes('--no-input'));
  assert.ok(!args.some((a) => /api-key|api-secret/.test(a)));
  assert.ok(!webExtSignArgs({ artifactsDir: '/o' }).some((a) => a.startsWith('--upload-source-code')));
  const creds = resolveCredentials(CREDS_ENV);
  const env = webExtEnv(creds, { PATH: '/bin', AMO_JWT_SECRET: 'x' });
  assert.equal(env.WEB_EXT_API_KEY, CREDS_ENV.WEB_EXT_API_KEY);
  assert.equal(env.WEB_EXT_API_SECRET, CREDS_ENV.WEB_EXT_API_SECRET);
  assert.equal(env.PATH, '/bin');
  assert.equal(redact(`key ${creds.apiKey} secret ${creds.apiSecret}!`, creds), 'key [redacted] secret [redacted]!');
  assert.equal(redact('nothing', null), 'nothing');
});

test('versionFromTag: tag numbers when valid, else the fallback', () => {
  assert.equal(versionFromTag('v0.3.1', '0.2.0'), '0.3.1');
  assert.equal(versionFromTag('refs/tags/v1.2', '0.2.0'), '1.2');
  assert.equal(versionFromTag('2.0.0', '0.2.0'), '2.0.0');
  assert.equal(versionFromTag('v1.0.0-beta.1', '0.2.0'), '0.2.0');
  assert.equal(versionFromTag('', '0.2.0'), '0.2.0');
  assert.equal(versionFromTag(undefined, '0.2.0'), '0.2.0');
});

test('hintFor: maps common AMO failures to a next step', () => {
  assert.match(hintFor('Error: 401 Unauthorized'), /API key\/secret/);
  assert.match(hintFor('Version 0.2.0 already exists.'), /bump/);
  assert.match(hintFor('The add-on ID (guid) is already in use and belongs to another account'), /gecko\.id/);
  assert.match(hintFor('something odd'), /FIREFOX-SIGNING/);
});

test('hintFor: timeout → download from the Developer Hub, never "run again" for the same version', () => {
  const out =
    'Waiting for approval...\nApproval: timeout exceeded. When approved the signed XPI file can be downloaded from ' +
    'https://addons.mozilla.org/en-US/developers/addon/abc/versions/5940187/ (upload 4401aa-401b)';
  const h = hintFor(out);
  assert.match(h, /Developer Hub/);
  assert.match(h, /--timeout/);
  assert.doesNotMatch(h, /--skip-build|API key/);
  assert.doesNotMatch(h, /bump/);
});

test('hintFor: no false credential hint from ids, URLs or the "Waiting for approval" log line', () => {
  for (const o of [
    'Uploaded https://addons.mozilla.org/api/v5/addons/upload/c401f2d0-1234/ (version id 5940187)',
    'Waiting for approval...\nDownloading signed file failed: ECONNRESET',
    'validation: {"errors": 0, "warnings": 4010}',
  ]) {
    assert.doesNotMatch(hintFor(o), /API key\/secret/, o);
    assert.doesNotMatch(hintFor(o), /did not finish in time/, o);
  }
  assert.match(hintFor('Error: Unauthorized'), /API key\/secret/);
  assert.match(hintFor('Received status 401'), /API key\/secret/);
  assert.match(hintFor('Incorrect authentication credentials.'), /API key\/secret/);
});

// ---------------------------------------------------------------------------------------------------------------
// Source archive

test('sourceFiles (real tree): extension + shared engine + lockfile, never build output, fixtures or secrets', () => {
  const files = sourceFiles(ROOT);
  for (const f of ['package.json', 'package-lock.json', 'LICENSE', 'extension-ytm/build.mjs', 'extension-ytm/manifest/firefox.json', 'extension-ytm/src/background.js', 'src/engine/session.js', 'src/analysis/index.js']) {
    assert.ok(files.includes(f), f);
  }
  assert.ok(!files.some((f) => /(^|\/)(dist|node_modules|fixtures)\//.test(f)), 'no build output, deps or fixtures');
  assert.ok(!files.some((f) => /\.(map|xpi)$|(^|\/)\.env/.test(f)));
  assert.ok(!files.some((f) => /^(server|web|mobile|site|data|extension)\//.test(f)), 'only what the add-on is built from');
});

test('sourceArchive (synthetic tree): zip with build steps; .env, keys and dist are left out', () => {
  const root = tmp('root');
  write(join(root, 'package.json'), '{"name":"x"}');
  write(join(root, 'LICENSE'), 'GPL');
  write(join(root, 'src', 'engine', 'a.js'), 'export const a = 1;');
  write(join(root, 'src', '.env'), 'SECRET=1');
  write(join(root, 'extension-ytm', 'src', 'b.js'), 'export const b = 2;');
  write(join(root, 'extension-ytm', 'dist', 'firefox', 'manifest.json'), '{}');
  write(join(root, 'extension-ytm', 'scripts', 'amo.pem'), 'key');
  write(join(root, 'extension-ytm', 'fixtures', 'f.json'), '{}');
  const entries = readZip(sourceArchive('0.9.0', root));
  assert.deepEqual([...entries.keys()].sort(), ['LICENSE', 'SOURCE-BUILD.txt', 'extension-ytm/src/b.js', 'package.json', 'src/engine/a.js']);
  const readme = entries.get('SOURCE-BUILD.txt').toString('utf8');
  assert.match(readme, /npm ci/);
  assert.match(readme, /--version=0\.9\.0/);
  assert.equal(readme, sourceReadme('0.9.0'));
  assert.doesNotMatch(readme, /[A-Z]:\\|\/home\/|\/Users\//, 'no machine paths');
  rmSync(root, { recursive: true, force: true });
});

test('sourceFiles without git: only source-type files; notes, backups, certificates and credential files stay local', () => {
  const root = tmp('walk');
  write(join(root, 'package.json'), '{}');
  write(join(root, 'src', 'a.js'), '1');
  write(join(root, 'extension-ytm', 'src', 'b.mjs'), '2');
  write(join(root, 'extension-ytm', 'icons', 'i.png'), 'png');
  write(join(root, 'extension-ytm', 'scratch', 'test-cookies.json'), '{"c":1}');
  write(join(root, 'extension-ytm', 'scratch', 'notes.txt'), 'n');
  write(join(root, 'extension-ytm', 'cert.p12'), 'x');
  write(join(root, 'src', 'a.js.bak'), 'old');
  write(join(root, 'src', 'a.js~'), 'old');
  write(join(root, 'extension-ytm', 'my-secrets.json'), '{}');
  const files = sourceFiles(root, { listTracked: () => null });
  assert.deepEqual(files, ['extension-ytm/icons/i.png', 'extension-ytm/src/b.mjs', 'package.json', 'src/a.js']);
  rmSync(root, { recursive: true, force: true });
});

test('sourceFiles with git: tracked files only (untracked local files never), still without dist, fixtures or keys', () => {
  const root = tmp('git');
  write(join(root, 'package.json'), '{}');
  write(join(root, 'src', 'a.js'), '1');
  write(join(root, 'extension-ytm', 'src', 'b.js'), '2');
  write(join(root, 'extension-ytm', 'scratch', 'untracked.js'), 'local only');
  write(join(root, 'extension-ytm', 'manifest', 'base.json'), '{}');
  const tracked = ['package.json', 'src/a.js', 'src/gone.js', 'extension-ytm/src/b.js', 'extension-ytm/manifest/base.json', 'extension-ytm/dist/x.js', 'extension-ytm/fixtures/f.json', 'extension-ytm/k.pem', 'server/x.js'];
  for (const f of ['extension-ytm/dist/x.js', 'extension-ytm/fixtures/f.json', 'extension-ytm/k.pem', 'server/x.js']) write(join(root, ...f.split('/')), 'x');
  let asked;
  const files = sourceFiles(root, { listTracked: (r) => ((asked = r), tracked) });
  assert.equal(asked, root);
  assert.deepEqual(files, ['extension-ytm/manifest/base.json', 'extension-ytm/src/b.js', 'package.json', 'src/a.js']);
  // a temp folder is not a git work tree → null (the walk is used)
  assert.equal(gitTrackedFiles(root), null);
  rmSync(root, { recursive: true, force: true });
});

test('signFirefox: prints every file of the source archive before the upload', async () => {
  const p = fakeProject();
  const lines = [];
  await signFirefox(parseSignArgs(['--dry-run', '--version=0.5.0', `--out=${p.outDir}`]), { env: {}, root: p.root, distDir: p.distDir, buildFn: p.buildFn, log: (m) => lines.push(m) });
  assert.ok(lines.some((l) => /Source archive for AMO review: .*\(\d+ files/.test(l)));
  assert.ok(lines.includes('  src/a.js'));
  assert.ok(lines.includes('  package.json'));
  rmSync(p.root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------------------------
// signFirefox end to end with a fake web-ext and a fake build

function fakeProject() {
  const root = tmp('proj');
  write(join(root, 'package.json'), '{"name":"x"}');
  write(join(root, 'src', 'a.js'), 'export const a = 1;');
  write(join(root, 'node_modules', 'web-ext', 'bin', 'web-ext.js'), '// fake');
  const distDir = join(root, 'dist');
  const outDir = join(distDir, 'signed');
  const builds = [];
  const buildFn = async (o) => {
    builds.push(o);
    const manifest = buildManifest('firefox', { version: o.version });
    write(join(o.outDir, 'firefox', 'manifest.json'), JSON.stringify(manifest));
  };
  return { root, distDir, outDir, builds, buildFn };
}

test('signFirefox: no credentials → clear error before building or uploading', async () => {
  const p = fakeProject();
  await assert.rejects(
    signFirefox(parseSignArgs([`--out=${p.outDir}`]), { env: {}, root: p.root, distDir: p.distDir, buildFn: p.buildFn, run: async () => assert.fail('must not run') }),
    (e) => e instanceof SignError && e.code === 'NO_CREDENTIALS' && /WEB_EXT_API_KEY/.test(e.message),
  );
  assert.equal(p.builds.length, 0);
  rmSync(p.root, { recursive: true, force: true });
});

test('signFirefox: dry run builds and reports the plan without keys and without running web-ext', async () => {
  const p = fakeProject();
  const lines = [];
  const res = await signFirefox(parseSignArgs(['--dry-run', '--version=0.5.0', `--out=${p.outDir}`]), {
    env: {},
    root: p.root,
    distDir: p.distDir,
    buildFn: p.buildFn,
    log: (m) => lines.push(m),
    run: async () => assert.fail('must not run'),
  });
  assert.equal(res.dryRun, true);
  assert.equal(res.version, '0.5.0');
  assert.equal(res.xpi, null);
  assert.ok(existsSync(res.sourceZip));
  assert.deepEqual(p.builds.map((b) => [b.prod, b.targets, b.version]), [[true, ['firefox'], '0.5.0']]);
  assert.ok(lines.some((l) => /credentials: MISSING/.test(l)));
  rmSync(p.root, { recursive: true, force: true });
});

test('signFirefox: runs web-ext sign with keys in the env only and saves sonara-ytm-firefox-<version>.xpi', async () => {
  const p = fakeProject();
  let call;
  const lines = [];
  const res = await signFirefox(parseSignArgs(['--version=0.6.1', `--out=${p.outDir}`]), {
    env: { ...CREDS_ENV, PATH: 'p' },
    root: p.root,
    distDir: p.distDir,
    buildFn: p.buildFn,
    log: (m) => lines.push(m),
    run: async (bin, args, env) => {
      call = { bin, args, env };
      const dir = args.find((a) => a.startsWith('--artifacts-dir=')).slice(16);
      write(join(dir, 'sonara_for_youtube_music-0.6.1.xpi'), 'signed');
    },
  });
  assert.match(call.bin, /web-ext[\\/]bin[\\/]web-ext\.js$/);
  assert.ok(call.args.includes('--channel=unlisted'));
  assert.ok(call.args.includes(`--source-dir=${join(p.distDir, 'firefox')}`));
  assert.ok(call.args.some((a) => a.startsWith('--upload-source-code=') && a.endsWith('sonara-ytm-source-0.6.1.zip')));
  assert.ok(!call.args.join(' ').includes(CREDS_ENV.WEB_EXT_API_SECRET), 'secret never on the command line');
  assert.equal(call.env.WEB_EXT_API_SECRET, CREDS_ENV.WEB_EXT_API_SECRET);
  assert.ok(!lines.join('\n').includes(CREDS_ENV.WEB_EXT_API_SECRET), 'secret never logged');
  assert.equal(res.xpi, join(p.outDir, signedXpiName('0.6.1')));
  assert.equal(readFileSync(res.xpi, 'utf8'), 'signed');
  rmSync(p.root, { recursive: true, force: true });
});

test('signFirefox: --skip-build checks the existing build and its version', async () => {
  const p = fakeProject();
  const deps = { env: CREDS_ENV, root: p.root, distDir: p.distDir, buildFn: p.buildFn, run: async () => {} };
  await assert.rejects(signFirefox(parseSignArgs(['--skip-build', `--out=${p.outDir}`]), deps), (e) => e.code === 'NO_BUILD');
  await p.buildFn({ outDir: p.distDir, version: '0.7.0' });
  await assert.rejects(signFirefox(parseSignArgs(['--skip-build', '--version=0.7.1', `--out=${p.outDir}`]), deps), (e) => e.code === 'VERSION_MISMATCH');
  await assert.rejects(signFirefox(parseSignArgs(['--skip-build', '--no-source', `--out=${p.outDir}`]), deps), (e) => e.code === 'NO_XPI');
  rmSync(p.root, { recursive: true, force: true });
});

test('signFirefox: missing web-ext → install hint', async () => {
  const p = fakeProject();
  rmSync(join(p.root, 'node_modules'), { recursive: true, force: true });
  await assert.rejects(
    signFirefox(parseSignArgs([`--out=${p.outDir}`]), { env: CREDS_ENV, root: p.root, distDir: p.distDir, buildFn: p.buildFn }),
    (e) => e.code === 'NO_WEB_EXT' && /npm install/.test(e.message),
  );
  rmSync(p.root, { recursive: true, force: true });
});

test('pickSignedXpi: newest new .xpi only', () => {
  const dir = tmp('xpi');
  assert.equal(pickSignedXpi(join(dir, 'missing')), null);
  write(join(dir, 'old.xpi'), 'a');
  write(join(dir, 'notes.txt'), 'b');
  assert.equal(pickSignedXpi(dir, new Set(['old.xpi'])), null);
  write(join(dir, 'new.xpi'), 'c');
  assert.equal(pickSignedXpi(dir, new Set(['old.xpi'])), join(dir, 'new.xpi'));
  write(join(dir, 'sonara-0.2.0.xpi'), 'd');
  assert.equal(pickSignedXpi(dir, new Set(), '-0.3.0.xpi'), null, 'a stale other version is never picked');
  assert.equal(pickSignedXpi(dir, new Set(), '-0.2.0.xpi'), join(dir, 'sonara-0.2.0.xpi'));
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------------------------
// bump-version.mjs

test('bump-version: patch/minor/major/explicit, never downwards, keeps base.json formatting', () => {
  assert.equal(nextVersion('0.2.0', 'patch'), '0.2.1');
  assert.equal(nextVersion('0.2.7', 'minor'), '0.3.0');
  assert.equal(nextVersion('0.3.1', 'major'), '1.0.0');
  assert.equal(nextVersion('0.3.1', 'v0.4'), '0.4');
  assert.throws(() => nextVersion('0.3.1', '0.3.1'), /not higher/);
  assert.throws(() => nextVersion('0.3.1', '0.2.9'), /not higher/);
  assert.throws(() => nextVersion('0.3.1', 'banana'), /patch, minor, major/);
  assert.equal(compareVersions('1.0', '1.0.0'), 0);
  assert.equal(compareVersions('1.10.0', '1.9.9'), 1);
  const text = '{\n  "manifest_version": 3,\n  "version": "0.2.0",\n  "x": [1, 2]\n}\n';
  assert.equal(setVersionText(text, '0.2.1'), text.replace('"0.2.0"', '"0.2.1"'));
  const dir = tmp('bump');
  writeFileSync(join(dir, 'base.json'), text);
  assert.deepEqual(bumpVersion('minor', { manifestDir: dir }), { from: '0.2.0', to: '0.3.0' });
  assert.equal(JSON.parse(readFileSync(join(dir, 'base.json'), 'utf8')).version, '0.3.0');
  assert.equal(JSON.parse(readFileSync(join(dir, 'base.json'), 'utf8')).manifest_version, 3);
  rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------------------------
// Workflow and docs

test('firefox-addon.yml: tags + manual, signs only with AMO secrets, else attaches the unsigned zip with a note', () => {
  const y = readFileSync(join(ROOT, '.github', 'workflows', 'firefox-addon.yml'), 'utf8');
  assert.match(y, /tags:\s*\['v\*'\]/);
  assert.match(y, /workflow_dispatch:/);
  assert.match(y, /permissions:\s*\n\s*contents: write/);
  assert.match(y, /HAS_AMO: \$\{\{ secrets\.AMO_JWT_ISSUER != '' && secrets\.AMO_JWT_SECRET != '' \}\}/);
  assert.match(y, /if: env\.HAS_AMO == 'true'/);
  assert.match(y, /WEB_EXT_API_KEY: \$\{\{ secrets\.AMO_JWT_ISSUER \}\}/);
  assert.match(y, /WEB_EXT_API_SECRET: \$\{\{ secrets\.AMO_JWT_SECRET \}\}/);
  assert.match(y, /node extension-ytm\/scripts\/sign-firefox\.mjs --skip-build --version=/);
  assert.match(y, /node extension-ytm\/build\.mjs --prod --zip --target=firefox --version=/);
  assert.match(y, /web-ext lint -s extension-ytm\/dist\/firefox/);
  assert.match(y, /unsigned\.zip/);
  assert.match(y, /FIREFOX-SIGNING\.md/);
  assert.match(y, /gh release upload "\$TAG" --clobber/);
  assert.match(y, /npm ci/);
  // secrets only ever reach env: blocks, never a shell line
  for (const line of y.split('\n')) {
    if (/secrets\./.test(line)) assert.match(line, /^\s*(HAS_AMO|WEB_EXT_API_KEY|WEB_EXT_API_SECRET):/, line);
  }
});

test('firefox-addon.yml: a manual run with a tag builds that tag, not the "Use workflow from" branch', () => {
  const y = readFileSync(join(ROOT, '.github', 'workflows', 'firefox-addon.yml'), 'utf8');
  assert.match(y, /uses: actions\/checkout@v\d+\s*\n\s*with:\s*\n\s*ref: \$\{\{ inputs\.tag && format\('refs\/tags\/\{0\}', inputs\.tag\) \|\| github\.ref \}\}/);
  assert.match(y, /git rev-parse "refs\/tags\/\$TAG\^\{commit\}"/);
  assert.match(y, /exit 1/);
  assert.match(y, /description: '[^']*source of this tag is built/);
});

test('firefox-addon.yml: release created like android.yml (generated notes, pre-release for "-" tags, race wait)', () => {
  const y = readFileSync(join(ROOT, '.github', 'workflows', 'firefox-addon.yml'), 'utf8');
  assert.match(y, /flags=\(--verify-tag --title "SONARA \$TAG" --generate-notes\)/);
  assert.match(y, /case "\$TAG" in \*-\*\) flags\+=\(--prerelease\) ;; esac/);
  assert.match(y, /gh release create "\$TAG" "\$\{flags\[@\]\}" \|\| \{ sleep 10; gh release view "\$TAG" >\/dev\/null; \}/);
  assert.doesNotMatch(y, /gh release create "\$TAG" --verify-tag --title "SONARA \$TAG" --notes/);
});

test('firefox-addon.yml: a signed re-run removes the unsigned zip and rewrites the Firefox note', () => {
  const y = readFileSync(join(ROOT, '.github', 'workflows', 'firefox-addon.yml'), 'utf8');
  assert.match(y, /if \[ "\$SIGNED" = "true" \]; then\s*\n\s*gh release delete-asset "\$TAG" "sonara-ytm-firefox-\$V-unsigned\.zip" -y \|\| true/);
  assert.match(y, /V: \$\{\{ steps\.ver\.outputs\.version \}\}/);
  // SIGNED: keys present AND the .xpi exists (a listed version may still be in review: then the unsigned zip stays)
  assert.match(y, /if \[ "\$HAS_AMO" = "true" \] && \[ -f "extension-ytm\/dist\/signed\/sonara-ytm-firefox-\$V\.xpi" \]; then SIGNED=true; fi/);
  assert.match(y, /gh release edit "\$TAG" --notes-file/);
  assert.doesNotMatch(y, /\*"\*\*Firefox"\*\) ;;/, 'no more "leave an existing note alone"');

  // Run the note script embedded in the workflow on real bodies.
  const m = y.match(/<<'JS'\n([\s\S]*?)\n\s*JS\n/);
  assert.ok(m, 'embedded note script');
  const lines = m[1].split('\n');
  const indent = Math.min(...lines.filter((l) => l.trim()).map((l) => l.match(/^ */)[0].length));
  const dir = tmp('note');
  const script = join(dir, 'firefox-note.mjs');
  writeFileSync(script, lines.map((l) => l.slice(indent)).join('\n'));
  const run = (body, note) => {
    writeFileSync(join(dir, 'body.md'), body);
    writeFileSync(join(dir, 'note.md'), `${note}\n`);
    const r = spawnSync(process.execPath, [script, join(dir, 'body.md'), join(dir, 'note.md')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return readFileSync(join(dir, 'body.md'), 'utf8');
  };
  const unsigned = '**Firefox (unsigned):** `sonara-ytm-firefox-0.2.0-unsigned.zip` is not signed by Mozilla.';
  const signed = '**Firefox:** download `sonara-ytm-firefox-0.2.0.xpi` and drag it into a Firefox window.';
  const first = run("## What's Changed\n* thing\n", unsigned);
  assert.match(first, /What's Changed[\s\S]*<!-- sonara-firefox -->\n\*\*Firefox \(unsigned\)/);
  const second = run(first, signed);
  assert.ok(second.includes(signed));
  assert.ok(!second.includes('unsigned'), second);
  assert.ok(second.includes("## What's Changed\n* thing"));
  assert.equal(second.match(/<!-- sonara-firefox -->/g).length, 1);
  assert.equal(run(second, signed), second, 'idempotent');
  // a note from before the markers existed is replaced too
  const legacy = run(`Android APK below.\n\n${unsigned}\n`, signed);
  assert.ok(!legacy.includes('unsigned') && legacy.includes(signed) && legacy.startsWith('Android APK below.'));
  assert.equal(run('', signed).trim(), `<!-- sonara-firefox -->\n${signed}\n<!-- /sonara-firefox -->`);
  rmSync(dir, { recursive: true, force: true });
});

test('docs/FIREFOX-SIGNING.md: timeout row says download from the Developer Hub, not re-run the same version', () => {
  const d = readFileSync(join(ROOT, 'docs', 'FIREFOX-SIGNING.md'), 'utf8');
  const row = d.split('\n').find((l) => l.startsWith('| Signing timed out'));
  assert.ok(row);
  assert.match(row, /Developer Hub/);
  assert.match(row, /do \*\*not\*\* run the same command again/);
  assert.doesNotMatch(row, /with `--skip-build` and the same version/);
  assert.match(d, /builds the source of that tag/);
  assert.match(d, /removes the unsigned zip/);
  assert.match(d, /only files that git tracks/);
});

test('docs/FIREFOX-SIGNING.md: account, API keys, GitHub secrets or local run, drag-and-drop install', () => {
  const d = readFileSync(join(ROOT, 'docs', 'FIREFOX-SIGNING.md'), 'utf8');
  for (const needle of ['addons.mozilla.org/developers', '/developers/addon/api/key/', 'AMO_JWT_ISSUER', 'AMO_JWT_SECRET', 'WEB_EXT_API_KEY', 'WEB_EXT_API_SECRET', 'node extension-ytm/scripts/sign-firefox.mjs', 'unlisted', 'Drag the `.xpi`', 'bump-version.mjs', 'sonara-ytm@sonara-ai-dj']) {
    assert.ok(d.includes(needle), needle);
  }
});

test('public repo hygiene: new signing files carry no machine paths, user names or credentials', () => {
  const files = [
    'docs/FIREFOX-SIGNING.md',
    '.github/workflows/firefox-addon.yml',
    'extension-ytm/scripts/sign-firefox.mjs',
    'extension-ytm/scripts/bump-version.mjs',
    'extension-ytm/manifest/firefox.json',
    'extension-ytm/README.md',
  ];
  for (const f of files) {
    const t = readFileSync(join(ROOT, ...f.split('/')), 'utf8');
    assert.doesNotMatch(t, /[A-Z]:\\Users\\|\/home\/[a-z]|\/Users\/[a-z]/, `${f}: machine path`);
    assert.doesNotMatch(t, /\b[0-9a-f]{64}\b/, `${f}: looks like a JWT secret`);
    for (const issuer of t.match(/user:\d+:\d+/g) || []) assert.equal(issuer, 'user:12345678:123', `${f}: only the placeholder JWT issuer`);
  }
});
