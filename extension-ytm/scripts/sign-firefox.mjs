// Signs SONARA for YouTube Music for Firefox as an UNLISTED add-on on addons.mozilla.org (AMO), so it installs
// permanently in release Firefox (not as a temporary add-on). Unlisted = signed by Mozilla, not published on the store.
//
//   node extension-ytm/scripts/sign-firefox.mjs                     production build, then sign
//   node extension-ytm/scripts/sign-firefox.mjs --version=0.2.1     stamp this version (default: manifest/base.json)
//   node extension-ytm/scripts/sign-firefox.mjs --skip-build        sign the existing extension-ytm/dist/firefox
//   node extension-ytm/scripts/sign-firefox.mjs --dry-run           build and print what would run, sign nothing
//   node extension-ytm/scripts/sign-firefox.mjs --channel=listed --amo-metadata=docs/store/amo-metadata.json
//                                                                   submit to the public AMO listing (docs/store/firefox-listing.md)
//
// Credentials come from the environment only (never from the command line, so they stay out of shell history and
// process lists): WEB_EXT_API_KEY + WEB_EXT_API_SECRET (the names web-ext itself reads), or AMO_JWT_ISSUER +
// AMO_JWT_SECRET (the GitHub secret names). Create them at https://addons.mozilla.org/developers/addon/api/key/.
//
// Output: extension-ytm/dist/signed/sonara-ytm-firefox-<version>.xpi (drag it into Firefox), plus the source archive
// uploaded to AMO with it (the build bundles and minifies, so AMO policy asks for the human-readable sources).
// AMO accepts every version number only once: bump manifest/base.json or pass --version for each new signing.
// Step-by-step guide: docs/FIREFOX-SIGNING.md.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, copyFileSync, appendFileSync } from 'node:fs';
import { join, resolve, relative, sep, posix } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build, createZip, versionProblem, DIST_DIR, EXT_DIR, BuildError } from '../build.mjs';

export const ROOT_DIR = resolve(EXT_DIR, '..');
export const FIREFOX_DIR = join(DIST_DIR, 'firefox');
export const SIGNED_DIR = join(DIST_DIR, 'signed');
/** Unlisted signing is usually automatic within minutes; allow for a slow AMO queue. */
export const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

export class SignError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'SignError';
    this.code = code;
  }
}

/** Parse CLI flags. Pure. */
export function parseSignArgs(argv) {
  const opts = { version: undefined, skipBuild: false, dryRun: false, source: true, channel: 'unlisted', amoMetadata: undefined, timeoutMs: DEFAULT_TIMEOUT_MS, outDir: SIGNED_DIR };
  for (const a of argv) {
    if (a === '--skip-build') opts.skipBuild = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--no-source') opts.source = false;
    else if (a.startsWith('--version=')) opts.version = a.slice(10).replace(/^v/, '');
    else if (a.startsWith('--channel=')) opts.channel = a.slice(10);
    else if (a.startsWith('--timeout=')) opts.timeoutMs = Number(a.slice(10));
    else if (a.startsWith('--amo-metadata=')) opts.amoMetadata = resolve(a.slice(15));
    else if (a.startsWith('--out=')) opts.outDir = resolve(a.slice(6));
    else if (a.startsWith('--api-key') || a.startsWith('--api-secret')) {
      throw new SignError(`${a.split('=')[0]} is not accepted on the command line: set WEB_EXT_API_KEY and WEB_EXT_API_SECRET in the environment.`, 'BAD_ARGS');
    } else throw new SignError(`Unknown option ${a}. Options: --version=<x.y.z> --skip-build --dry-run --no-source --channel=unlisted|listed --amo-metadata=<json> --timeout=<ms> --out=<dir>`, 'BAD_ARGS');
  }
  if (opts.version !== undefined) {
    const problem = versionProblem(opts.version);
    if (problem) throw new SignError(`Bad --version: ${problem}`, 'BAD_VERSION');
  }
  if (!['unlisted', 'listed'].includes(opts.channel)) throw new SignError(`--channel must be unlisted or listed, not "${opts.channel}"`, 'BAD_ARGS');
  if (!Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) throw new SignError('--timeout must be a positive number of milliseconds', 'BAD_ARGS');
  return opts;
}

/**
 * AMO JWT credentials from the environment: WEB_EXT_API_KEY/WEB_EXT_API_SECRET first, else AMO_JWT_ISSUER/AMO_JWT_SECRET.
 * Returns { apiKey, apiSecret, source } or null when either half is missing. Pure.
 */
export function resolveCredentials(env = process.env) {
  const pairs = [
    ['WEB_EXT_API_KEY', 'WEB_EXT_API_SECRET'],
    ['AMO_JWT_ISSUER', 'AMO_JWT_SECRET'],
  ];
  for (const [k, s] of pairs) {
    const apiKey = String(env[k] ?? '').trim();
    const apiSecret = String(env[s] ?? '').trim();
    if (apiKey && apiSecret) return { apiKey, apiSecret, source: `${k}/${s}` };
  }
  return null;
}

/** Arguments for `web-ext sign` (credentials are NOT included: they travel in the child's environment). Pure. */
export function webExtSignArgs({ sourceDir = FIREFOX_DIR, artifactsDir, channel = 'unlisted', timeoutMs = DEFAULT_TIMEOUT_MS, sourceArchive, amoMetadata } = {}) {
  const args = ['sign', `--source-dir=${sourceDir}`, `--artifacts-dir=${artifactsDir}`, `--channel=${channel}`, `--timeout=${timeoutMs}`, `--approval-timeout=${timeoutMs}`, '--no-input', '--no-config-discovery'];
  if (sourceArchive) args.push(`--upload-source-code=${sourceArchive}`);
  // Listing fields (summary, categories, license, reviewer notes) sent with the version; AMO needs them for the first
  // listed version.
  if (amoMetadata) args.push(`--amo-metadata=${amoMetadata}`);
  return args;
}

/** Environment for the web-ext child: the parent env plus the credentials under the names web-ext reads. Pure. */
export function webExtEnv(creds, env = process.env) {
  return { ...env, WEB_EXT_API_KEY: creds.apiKey, WEB_EXT_API_SECRET: creds.apiSecret };
}

/** Replace any credential value in a text (for logging child output). Pure. */
export function redact(text, creds) {
  let out = String(text);
  for (const v of [creds?.apiKey, creds?.apiSecret]) if (v && v.length >= 4) out = out.split(v).join('[redacted]');
  return out;
}

/** Path of web-ext's CLI in node_modules (resolved from the project root), or null when not installed. */
export function findWebExt(root = ROOT_DIR) {
  const p = join(root, 'node_modules', 'web-ext', 'bin', 'web-ext.js');
  return existsSync(p) ? p : null;
}

/** The newest .xpi in a directory among those not in `before` (a Set of names) and containing `mustInclude`, or null. */
export function pickSignedXpi(dir, before = new Set(), mustInclude = '') {
  if (!existsSync(dir)) return null;
  const fresh = readdirSync(dir)
    .filter((f) => f.endsWith('.xpi') && !before.has(f) && f.includes(mustInclude))
    .map((f) => ({ f, t: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  return fresh.length ? join(dir, fresh[0].f) : null;
}

/**
 * Extension version for a git tag/ref ('v0.3.1', 'refs/tags/v0.3.1'): the tag's numbers when they form a valid
 * extension version, else `fallback` (pre-release tags like v1.0.0-beta.2 cannot be extension versions). Pure.
 */
export function versionFromTag(ref, fallback) {
  const v = String(ref ?? '').replace(/^refs\/tags\//, '').replace(/^v/, '');
  return v && !versionProblem(v) ? v : fallback;
}

export const signedXpiName =(version) => `sonara-ytm-firefox-${version}.xpi`;
export const sourceZipName = (version) => `sonara-ytm-source-${version}.zip`;

// ---------------------------------------------------------------------------------------------------------------
// Source archive for AMO review (human-readable sources + exact build steps)

const SOURCE_TOP_FILES = ['package.json', 'package-lock.json', 'LICENSE'];
const SOURCE_DIRS = ['src', 'extension-ytm'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'fixtures', 'web-ext-artifacts', '.git']);
const SKIP_FILE = /(^|\/)(\.env(\..*)?|.*\.(map|xpi|zip|pem|key|p12|pfx|crt|cer|jks|keystore))$/i;
/** Without git, only these kinds of files are taken from the working tree (no notes, backups, certificates...). */
const WALK_ALLOWED = /\.(js|mjs|cjs|json|html|css|png|svg|md)$/i;
/** File names that hint at local secrets; never taken by the working-tree walk. */
const WALK_SUSPICIOUS = /(secret|credential|cookie|token|password|passwd|private)/i;

/** Whether a project-relative (posix) path may go into the source archive at all. Pure. */
export function isShippableSource(rel) {
  if (SKIP_FILE.test(rel)) return false;
  const parts = rel.split('/');
  if (parts.slice(0, -1).some((d) => SKIP_DIRS.has(d))) return false;
  return SOURCE_TOP_FILES.includes(rel) || SOURCE_DIRS.includes(parts[0]);
}

/**
 * Git-tracked source files of `root` (posix, relative to root), or null when `root` is not the top of a git work tree
 * or git is not available. Untracked local files (notes, scratch scripts, credentials) are never listed.
 */
export function gitTrackedFiles(root = ROOT_DIR) {
  const git = (args) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  try {
    const top = git(['rev-parse', '--show-prefix']);
    if (top.error || top.status !== 0 || top.stdout.trim() !== '') return null;
    const res = git(['ls-files', '-z', '--', ...SOURCE_DIRS, ...SOURCE_TOP_FILES]);
    if (res.error || res.status !== 0) return null;
    return res.stdout.split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

/**
 * Project-relative files (posix) that make up the extension's sources. From git (tracked files only) when `root` is
 * a git work tree; otherwise a walk of the working tree that takes only source-like file types. Build output,
 * fixtures, archives, keys and .env files are always left out.
 */
export function sourceFiles(root = ROOT_DIR, { listTracked = gitTrackedFiles } = {}) {
  const tracked = listTracked ? listTracked(root) : null;
  if (tracked) {
    return [...new Set(tracked.filter((rel) => isShippableSource(rel) && existsSync(join(root, ...rel.split('/')))))].sort();
  }
  const out = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) {
        if (!SKIP_DIRS.has(name)) walk(p);
        continue;
      }
      const rel = relative(root, p).split(sep).join(posix.sep);
      if (isShippableSource(rel) && WALK_ALLOWED.test(name) && !WALK_SUSPICIOUS.test(name)) out.push(rel);
    }
  };
  for (const f of SOURCE_TOP_FILES) if (existsSync(join(root, f))) out.push(f);
  for (const d of SOURCE_DIRS) if (existsSync(join(root, d))) walk(join(root, d));
  return [...new Set(out)].sort();
}

/** Build instructions shipped at the root of the source archive. Pure. */
export function sourceReadme(version) {
  return [
    `SONARA for YouTube Music ${version}: source code for addons.mozilla.org review`,
    '',
    'The add-on is built from these sources with esbuild (bundled into IIFE scripts and minified).',
    'Public repository: https://github.com/Csabika-dev/SONARA-AI-DJ (GPL-3.0).',
    '',
    'Requirements: Node.js 22 or newer and npm (any OS).',
    '',
    'Build steps (from the folder this file is in):',
    '  1. npm ci',
    `  2. node extension-ytm/build.mjs --prod --target=firefox --version=${version}`,
    '',
    'The built add-on is in extension-ytm/dist/firefox (manifest.json at its root). It matches the submitted package.',
    'extension-ytm/src holds the extension code, src/ the shared engine it imports (audio analysis, DJ logic).',
    '',
  ].join('\n');
}

/** Zip the sources (plus SOURCE-BUILD.txt) into a Buffer. */
export function sourceArchive(version, root = ROOT_DIR, { files = sourceFiles(root) } = {}) {
  const entries = files.map((name) => ({ name, data: readFileSync(join(root, ...name.split('/'))) }));
  entries.push({ name: 'SOURCE-BUILD.txt', data: Buffer.from(sourceReadme(version), 'utf8') });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return createZip(entries);
}

// ---------------------------------------------------------------------------------------------------------------
// Run

function runWebExt(bin, args, env, creds, log) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const relay = (stream, write) => stream.on('data', (d) => write(redact(d.toString(), creds)));
    let tail = '';
    relay(child.stdout, (s) => {
      tail = (tail + s).slice(-4000);
      log(s.replace(/\s+$/, ''));
    });
    relay(child.stderr, (s) => {
      tail = (tail + s).slice(-4000);
      log(s.replace(/\s+$/, ''));
    });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolvePromise() : reject(new SignError(`web-ext sign failed (exit ${code}).\n${hintFor(tail)}`, 'SIGN_FAILED'))));
  });
}

/** A human hint for a failed `web-ext sign`, from the tail of its output. Pure. */
export function hintFor(output) {
  const o = String(output);
  // Checked on the tail of web-ext's output, which also holds AMO URLs, numeric ids and upload UUIDs: match whole words
  // and AMO's own phrases only, never a bare number.
  if (/timeout exceeded|timed out/i.test(o)) {
    return (
      'AMO did not finish in time (the version may be in manual review). Do not sign the same version again: it already exists on AMO. ' +
      'When AMO has approved it, download the signed .xpi from the version page in the Developer Hub (the edit URL web-ext printed above, ' +
      'or https://addons.mozilla.org/developers/addons). Next time you can wait longer with --timeout=<ms>.'
    );
  }
  if (/\b401\b|\bunauthori[sz]ed\b|incorrect authentication|authentication credentials were not provided|signature has expired|\bJWT\b/i.test(o)) return 'AMO rejected the API key/secret: check WEB_EXT_API_KEY (JWT issuer) and WEB_EXT_API_SECRET (JWT secret), and that your computer clock is right.';
  if (/version.*(already exists|has already been|was already)|duplicate version/i.test(o)) return 'AMO already has this version number: bump "version" in extension-ytm/manifest/base.json or pass --version=<higher>.';
  if (/guid|add-on id|addon id/i.test(o) && /(taken|already|belong|permission|not.*owner)/i.test(o)) return 'The add-on id in manifest/firefox.json is owned by another AMO account. Change browser_specific_settings.gecko.id to an id of your own.';
  if (/data_collection_permissions/i.test(o)) return 'AMO wants browser_specific_settings.gecko.data_collection_permissions in manifest/firefox.json.';
  return 'See the web-ext output above and docs/FIREFOX-SIGNING.md (Troubleshooting).';
}

/**
 * Build (unless skipped), write the source archive, run `web-ext sign`, and copy the signed file to
 * <outDir>/sonara-ytm-firefox-<version>.xpi. Returns { version, xpi, sourceZip, dryRun, args }.
 */
export async function signFirefox(opts, { env = process.env, log = () => {}, root = ROOT_DIR, distDir = DIST_DIR, run = runWebExt, buildFn = build } = {}) {
  const creds = resolveCredentials(env);
  if (!creds && !opts.dryRun) {
    throw new SignError(
      'No AMO API credentials. Set WEB_EXT_API_KEY (the "JWT issuer") and WEB_EXT_API_SECRET (the "JWT secret") from\n' +
        'https://addons.mozilla.org/developers/addon/api/key/ in this terminal, then run this again. See docs/FIREFOX-SIGNING.md.',
      'NO_CREDENTIALS',
    );
  }
  const bin = findWebExt(root);
  if (!bin && !opts.dryRun) throw new SignError('web-ext is not installed in this project: run `npm install` (or `npm ci`) in the project root first.', 'NO_WEB_EXT');

  const sourceDir = join(distDir, 'firefox');
  if (!opts.skipBuild) {
    log(`Building the Firefox add-on (production${opts.version ? `, version ${opts.version}` : ''})...`);
    await buildFn({ outDir: distDir, targets: ['firefox'], prod: true, version: opts.version, log });
  }
  if (!existsSync(join(sourceDir, 'manifest.json'))) throw new SignError(`No build in ${sourceDir}: run without --skip-build.`, 'NO_BUILD');
  const manifest = JSON.parse(readFileSync(join(sourceDir, 'manifest.json'), 'utf8'));
  const version = manifest.version;
  if (opts.version && opts.version !== version) {
    throw new SignError(`dist/firefox has version ${version}, not ${opts.version}: run without --skip-build.`, 'VERSION_MISMATCH');
  }
  if (!manifest.browser_specific_settings?.gecko?.id) throw new SignError('manifest.json has no gecko id: AMO needs a stable add-on id.', 'NO_ID');

  mkdirSync(opts.outDir, { recursive: true });
  const workDir = join(opts.outDir, 'web-ext-artifacts');
  mkdirSync(workDir, { recursive: true });
  let sourceZip;
  if (opts.source) {
    sourceZip = join(opts.outDir, sourceZipName(version));
    const files = sourceFiles(root);
    writeFileSync(sourceZip, sourceArchive(version, root, { files }));
    log(`Source archive for AMO review: ${sourceZip} (${files.length} files, uploaded to addons.mozilla.org):`);
    for (const f of files) log(`  ${f}`);
  }
  if (opts.amoMetadata) {
    try {
      JSON.parse(readFileSync(opts.amoMetadata, 'utf8'));
    } catch (err) {
      throw new SignError(`--amo-metadata: cannot read that JSON file (${err.message})`, 'BAD_ARGS');
    }
  }
  const args = webExtSignArgs({ sourceDir, artifactsDir: workDir, channel: opts.channel, timeoutMs: opts.timeoutMs, sourceArchive: sourceZip, amoMetadata: opts.amoMetadata });
  if (opts.dryRun) {
    log(`Dry run: would sign ${manifest.browser_specific_settings.gecko.id} ${version} (${opts.channel}) with`);
    log(`  web-ext ${args.join(' ')}`);
    log(`  credentials: ${creds ? `from ${creds.source}` : 'MISSING'}`);
    return { version, xpi: null, sourceZip, dryRun: true, args };
  }

  log(`Signing ${manifest.browser_specific_settings.gecko.id} ${version} on AMO (${opts.channel}); credentials from ${creds.source}. This can take a few minutes...`);
  const before = new Set(existsSync(workDir) ? readdirSync(workDir) : []);
  await run(bin, args, webExtEnv(creds, env), creds, log);
  // web-ext names the file <name>-<version>.xpi; a re-download of the same version overwrites it in place.
  const got = pickSignedXpi(workDir, before) || pickSignedXpi(workDir, new Set(), `-${version}.xpi`);
  if (!got) throw new SignError(`web-ext finished but no .xpi appeared in ${workDir}.`, 'NO_XPI');
  const xpi = join(opts.outDir, signedXpiName(version));
  copyFileSync(got, xpi);
  return { version, xpi, sourceZip, dryRun: false, args };
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  try {
    const opts = parseSignArgs(process.argv.slice(2));
    const res = await signFirefox(opts, { log: (m) => console.log(m) });
    if (!res.dryRun) {
      console.log(`\nSigned: ${res.xpi}`);
      console.log('Install: drag this file into a Firefox window (or open it with File > Open File) and confirm "Add".');
    }
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `version=${res.version}\n${res.xpi ? `xpi=${res.xpi}\n` : ''}${res.sourceZip ? `source=${res.sourceZip}\n` : ''}`);
    }
  } catch (err) {
    console.error(err instanceof SignError || err instanceof BuildError ? err.message : err);
    process.exitCode = 1;
  }
}
