// Build SONARA for YouTube Music into dist/chrome and dist/firefox (and optional zips).
//
//   node extension-ytm/build.mjs                 dev build (sourcemaps, not minified), both browsers
//   node extension-ytm/build.mjs --prod --zip    minified, no sourcemaps, plus dist/sonara-ytm-{chrome,firefox}.zip
//   node extension-ytm/build.mjs --target=firefox --out=some/dir
//   node extension-ytm/build.mjs --prod --zip --version=0.2.0   stamp a release version (default: manifest/base.json)
//
// Signed Firefox builds (permanent install): node extension-ytm/scripts/sign-firefox.mjs (docs/FIREFOX-SIGNING.md).
//
// Every entry is bundled by esbuild as a self-contained IIFE (no import/export left, classic-script safe for content
// scripts, the Firefox event page and the classic analyzer worker). After bundling, each output is scanned for
// Trusted-Types sinks and dynamic code (innerHTML/outerHTML assignment, insertAdjacentHTML, document.write, eval,
// new Function, string timers) and for leftover module syntax; any hit fails the build. Then the merged manifest is
// written and every file it references is checked to exist.
import * as esbuild from 'esbuild';
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, readdirSync, statSync, copyFileSync } from 'node:fs';
import { join, dirname, relative, resolve, sep, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync, crc32 } from 'node:zlib';
import { DICTS } from './src/i18n/strings.js';

export const EXT_DIR = dirname(fileURLToPath(import.meta.url));
export const SRC_DIR = join(EXT_DIR, 'src');
export const MANIFEST_DIR = join(EXT_DIR, 'manifest');
export const ICONS_DIR = join(EXT_DIR, 'icons');
export const DIST_DIR = join(EXT_DIR, 'dist');
export const ESBUILD_TARGET = ['chrome121', 'firefox128'];

/** Bundle entry points: `in` is relative to the src dir, `out` to each dist dir. */
export const ENTRIES = Object.freeze([
  { in: 'app/main.js', out: 'content/ytm-main.js', context: 'MAIN world, music.youtube.com' },
  { in: 'storage/bridge.js', out: 'content/ytm-bridge.js', context: 'ISOLATED world, music.youtube.com' },
  { in: 'deck/agent.js', out: 'content/deck-agent.js', context: 'MAIN world, embed iframes' },
  { in: 'analyzer/analyzer-frame.js', out: 'analyzer/analyzer-frame.js', context: 'extension page' },
  { in: 'analyzer/analyzer-worker.js', out: 'analyzer/analyzer-worker.js', context: 'classic worker' },
  { in: 'background.js', out: 'background.js', context: 'service worker / event page' },
  { in: 'pages/welcome.js', out: 'pages/welcome.js', context: 'extension page' },
]);

/** Files copied as-is: `from` is relative to the src dir, `to` to each dist dir. */
export const COPIES = Object.freeze([
  { from: 'analyzer/analyzer.html', to: 'analyzer/analyzer.html' },
  { from: 'pages/welcome.html', to: 'pages/welcome.html' },
]);

export const TARGETS = Object.freeze({
  chrome: { manifest: 'chrome.json', zip: 'sonara-ytm-chrome.zip' },
  firefox: { manifest: 'firefox.json', zip: 'sonara-ytm-firefox.zip' },
});

export class BuildError extends Error {
  constructor(message, code, details) {
    super(message);
    this.name = 'BuildError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Manifest

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Deep merge: objects merge recursively, arrays and scalars from `over` replace those in `base`. Pure. */
export function deepMerge(base, over) {
  if (!isPlainObject(base) || !isPlainObject(over)) return structuredClone(over === undefined ? base : over);
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(over)) {
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : structuredClone(v);
  }
  return out;
}

/**
 * Problem with an extension version string, or null when it is valid in BOTH browsers: 1-4 dot-separated integers,
 * no leading zeros (Firefox/AMO), each at most 65535 (Chrome). Pure.
 */
export function versionProblem(version) {
  if (typeof version !== 'string' || !/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){0,3}$/.test(version)) {
    return `"${version}" is not a valid extension version (1-4 dot-separated numbers without leading zeros, e.g. 0.2.0)`;
  }
  if (version.split('.').some((n) => Number(n) > 65535)) return `"${version}": each number must be at most 65535`;
  if (/^0(\.0)*$/.test(version)) return `"${version}": version must not be all zeros`;
  return null;
}

/**
 * Merged manifest for a target ('chrome' | 'firefox'). The version comes from base.json unless `version` overrides it
 * (release builds stamp the git tag's version this way, without editing base.json).
 */
export function buildManifest(target, { manifestDir = MANIFEST_DIR, version } = {}) {
  const spec = TARGETS[target];
  if (!spec) throw new BuildError(`Unknown target "${target}" (use chrome or firefox)`, 'BAD_TARGET');
  const read = (f) => JSON.parse(readFileSync(join(manifestDir, f), 'utf8'));
  const base = read('base.json');
  const merged = deepMerge(base, read(spec.manifest));
  merged.version = version ?? base.version;
  const problem = versionProblem(merged.version);
  if (problem) throw new BuildError(`Bad version: ${problem}`, 'BAD_VERSION');
  return merged;
}

// ---------------------------------------------------------------------------------------------------------------
// Locales: _locales/<lang>/messages.json for the manifest's __MSG_*__ placeholders (Chrome and Firefox both resolve
// them), generated from the panel's own dictionary (src/i18n/strings.js) so there is one source for every string.

/** Manifest message name → dictionary key. */
export const MANIFEST_MESSAGES = Object.freeze({
  extName: { key: 'manifest.name', description: 'Extension name (stores, add-on manager).' },
  extDescription: { key: 'manifest.description', description: 'Extension description (stores, add-on manager), max 132 characters.' },
});

/** messages.json content per language: { en: { extName: { message, description } }, hu: {...} }. Pure. */
export function localeMessages(dicts = DICTS) {
  const out = {};
  for (const [lang, dict] of Object.entries(dicts)) {
    out[lang] = {};
    for (const [name, { key, description }] of Object.entries(MANIFEST_MESSAGES)) {
      const message = dict[key] ?? dicts.en?.[key];
      if (typeof message !== 'string' || !message) throw new BuildError(`Locale ${lang}: no text for ${key}`, 'LOCALES');
      out[lang][name] = { message, description };
    }
  }
  return out;
}

/** __MSG_name__ placeholders used anywhere in a manifest. Pure. */
export function manifestMessageNames(manifest) {
  return [...new Set([...JSON.stringify(manifest).matchAll(/__MSG_([A-Za-z0-9_@]+)__/g)].map((m) => m[1]))];
}

/** Problems with a manifest's localisation (empty = fine): default_locale present and every placeholder defined. Pure. */
export function localeProblems(manifest, messages = localeMessages()) {
  const problems = [];
  const names = manifestMessageNames(manifest);
  if (names.length && !manifest.default_locale) problems.push('manifest uses __MSG_*__ but has no default_locale');
  if (manifest.default_locale && !messages[manifest.default_locale]) problems.push(`no messages for default_locale "${manifest.default_locale}"`);
  for (const [lang, msgs] of Object.entries(messages)) {
    for (const n of names) if (!msgs[n]) problems.push(`_locales/${lang}: missing message "${n}"`);
  }
  return problems;
}

/** Every packaged file a manifest points at (posix paths). */
export function manifestFiles(manifest) {
  const files = new Set();
  const add = (f) => f && files.add(String(f));
  Object.values(manifest.icons || {}).forEach(add);
  Object.values(manifest.action?.default_icon || {}).forEach(add);
  add(manifest.background?.service_worker);
  (manifest.background?.scripts || []).forEach(add);
  for (const cs of manifest.content_scripts || []) {
    (cs.js || []).forEach(add);
    (cs.css || []).forEach(add);
  }
  add(manifest.action?.default_popup);
  add(manifest.options_ui?.page);
  return [...files];
}

// ---------------------------------------------------------------------------------------------------------------
// Output checks

const BANNED = [
  { re: /\.innerHTML\s*[+]?=(?!=)/, what: 'innerHTML assignment (Trusted Types sink)' },
  { re: /\.outerHTML\s*[+]?=(?!=)/, what: 'outerHTML assignment (Trusted Types sink)' },
  { re: /\binsertAdjacentHTML\s*\(/, what: 'insertAdjacentHTML (Trusted Types sink)' },
  { re: /\bdocument\.write(?:ln)?\s*\(/, what: 'document.write' },
  { re: /(?<![\w$.])eval\s*\(/, what: 'eval()' },
  { re: /\bnew\s+Function\s*\(/, what: 'new Function()' },
  { re: /\bset(?:Timeout|Interval)\s*\(\s*['"`]/, what: 'string timer' },
  { re: /\bcreateContextualFragment\s*\(/, what: 'createContextualFragment (Trusted Types sink)' },
];
const MODULE_SYNTAX = [
  { re: /^\s*import\s*(?:[\w${},*\s]+from\s*)?['"]/m, what: 'static import statement' },
  { re: /^\s*export\s+(?:default|const|let|var|function|class|\{|\*)/m, what: 'export statement' },
  { re: /(?<![\w$.])import\s*\(/, what: 'dynamic import()' },
  { re: /\bimport\.meta\b/, what: 'import.meta' },
];

/** Problems in one bundled file's source (empty array = clean). Pure. */
export function scanBundle(code) {
  const problems = [];
  for (const { re, what } of [...BANNED, ...MODULE_SYNTAX]) {
    const m = re.exec(code);
    if (m) {
      const line = code.slice(0, m.index).split('\n').length;
      problems.push({ what, line, excerpt: code.slice(m.index, m.index + 60).split('\n')[0] });
    }
  }
  if (!/^\s*(?:"use strict";\s*)?\(\(\)\s*=>\s*\{/.test(code.replace(/^\s*\/\/.*\n/gm, ''))) {
    problems.push({ what: 'not an IIFE bundle', line: 1, excerpt: code.slice(0, 60) });
  }
  return problems;
}

/** Missing entry/copy sources under `srcDir` (relative paths). */
export function missingSources(srcDir = SRC_DIR) {
  return [...ENTRIES.map((e) => e.in), ...COPIES.map((c) => c.from)].filter((f) => !existsSync(join(srcDir, f)));
}

/** Files under a dir (posix paths relative to it), sorted. */
export function listFiles(dir) {
  const out = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else out.push(relative(dir, p).split(sep).join(posix.sep));
    }
  };
  walk(dir);
  return out.sort();
}

// ---------------------------------------------------------------------------------------------------------------
// Zip (store/deflate, no external tools). Deterministic: sorted entries, fixed timestamp.

const DOS_TIME = 0; // 00:00:00
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // 2026-01-01

/** Zip the given { name, data } entries (names use '/'). Returns a Buffer. */
export function createZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const deflated = deflateRawSync(data, { level: 9 });
    const useDeflate = deflated.length < data.length;
    const body = useDeflate ? deflated : data;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(0, 30); // extra len, comment len
    central.writeUInt32LE(0, 34); // disk start, internal attrs
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, end]);
}

/** Zip a directory (manifest.json at the root, source maps left out). */
export function zipDirectory(dir) {
  const names = listFiles(dir).filter((f) => !f.endsWith('.map'));
  return createZip(names.map((name) => ({ name, data: readFileSync(join(dir, ...name.split('/'))) })));
}

// ---------------------------------------------------------------------------------------------------------------
// Build

async function ensureIcons(iconsDir) {
  const need = ['icon-16.png', 'icon-32.png', 'icon-48.png', 'icon-128.png', 'icon.svg'];
  if (need.every((f) => existsSync(join(iconsDir, f)))) return;
  const { writeIcons } = await import('./scripts/make-icons.mjs');
  writeIcons(iconsDir);
}

function assertInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  if (!rel || rel.startsWith('..') || resolve(rel) === rel) {
    throw new BuildError(`Refusing to clean ${child}: not inside ${parent}`, 'UNSAFE_PATH');
  }
}

/**
 * Build one or more targets.
 * @returns {Promise<{ outDir, targets: Record<string, { dir, files, manifest, bytes }>, zips: Record<string,string> }>}
 */
export async function build({
  outDir = DIST_DIR,
  targets = Object.keys(TARGETS),
  prod = false,
  zip = false,
  srcDir = SRC_DIR,
  manifestDir = MANIFEST_DIR,
  iconsDir = ICONS_DIR,
  version,
  log = () => {},
} = {}) {
  for (const t of targets) if (!TARGETS[t]) throw new BuildError(`Unknown target "${t}" (use chrome or firefox)`, 'BAD_TARGET');
  if (version !== undefined) {
    const problem = versionProblem(version);
    if (problem) throw new BuildError(`Bad version: ${problem}`, 'BAD_VERSION');
  }
  const missing = missingSources(srcDir);
  if (missing.length) {
    throw new BuildError(
      `SONARA build: ${missing.length} source file(s) missing under ${srcDir}:\n` +
        missing.map((f) => `  - ${f}`).join('\n') +
        '\nEvery entry in ENTRIES and COPIES (build.mjs) must exist before building.',
      'MISSING_ENTRIES',
      missing,
    );
  }
  await ensureIcons(iconsDir);
  mkdirSync(outDir, { recursive: true });

  const result = { outDir, targets: {}, zips: {} };
  for (const target of targets) {
    const dir = join(outDir, target);
    if (existsSync(dir)) {
      assertInside(outDir, dir);
      rmSync(dir, { recursive: true, force: true });
    }
    mkdirSync(dir, { recursive: true });

    let bundle;
    try {
      bundle = await esbuild.build({
        entryPoints: ENTRIES.map((e) => ({ in: join(srcDir, e.in), out: e.out.replace(/\.js$/, '') })),
        outdir: dir,
        bundle: true,
        format: 'iife',
        platform: 'browser',
        target: ESBUILD_TARGET,
        minify: prod,
        sourcemap: prod ? false : 'linked',
        legalComments: 'none',
        charset: 'ascii',
        define: { 'process.env.NODE_ENV': JSON.stringify(prod ? 'production' : 'development') },
        logLevel: 'silent',
        metafile: true,
        write: true,
      });
    } catch (err) {
      const msgs = (err.errors || []).map((m) => `  ${m.location?.file ?? ''}:${m.location?.line ?? ''} ${m.text}`);
      throw new BuildError(`esbuild failed for ${target}:\n${msgs.join('\n') || err.message}`, 'ESBUILD', err.errors);
    }
    for (const w of bundle.warnings) log(`warning (${target}): ${w.text}${w.location ? ` at ${w.location.file}:${w.location.line}` : ''}`);

    const problems = [];
    for (const e of ENTRIES) {
      const code = readFileSync(join(dir, e.out), 'utf8');
      for (const p of scanBundle(code)) problems.push(`${target}/${e.out}:${p.line} ${p.what}: ${p.excerpt}`);
    }
    if (problems.length) {
      throw new BuildError(`Unsafe output (Trusted Types / classic-script rules):\n  ${problems.join('\n  ')}`, 'UNSAFE_OUTPUT', problems);
    }

    for (const c of COPIES) {
      mkdirSync(dirname(join(dir, c.to)), { recursive: true });
      copyFileSync(join(srcDir, c.from), join(dir, c.to));
    }
    mkdirSync(join(dir, 'icons'), { recursive: true });
    for (const f of readdirSync(iconsDir)) {
      if (/\.(png|svg)$/.test(f)) copyFileSync(join(iconsDir, f), join(dir, 'icons', f));
    }

    const manifest = buildManifest(target, { manifestDir, version });
    const messages = localeMessages();
    const localeIssues = localeProblems(manifest, messages);
    if (localeIssues.length) throw new BuildError(`${target}: locale problems: ${localeIssues.join('; ')}`, 'LOCALES', localeIssues);
    if (manifest.default_locale) {
      for (const [lang, msgs] of Object.entries(messages)) {
        mkdirSync(join(dir, '_locales', lang), { recursive: true });
        writeFileSync(join(dir, '_locales', lang, 'messages.json'), JSON.stringify(msgs, null, 2) + '\n');
      }
    }
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    const absent = manifestFiles(manifest).filter((f) => !existsSync(join(dir, ...f.split('/'))));
    for (const war of manifest.web_accessible_resources || []) {
      for (const r of war.resources || []) {
        const prefix = r.replace(/\*.*$/, '');
        if (!listFiles(dir).some((f) => f.startsWith(prefix))) absent.push(r);
      }
    }
    if (absent.length) throw new BuildError(`${target}: manifest references missing files: ${absent.join(', ')}`, 'MANIFEST_FILES', absent);

    const files = listFiles(dir);
    const bytes = files.reduce((n, f) => n + statSync(join(dir, ...f.split('/'))).size, 0);
    result.targets[target] = { dir, files, manifest, bytes };
    log(`${target}: ${files.length} files, ${(bytes / 1024).toFixed(0)} KB → ${dir}`);

    if (zip) {
      const zipPath = join(outDir, TARGETS[target].zip);
      writeFileSync(zipPath, zipDirectory(dir));
      result.zips[target] = zipPath;
      log(`${target}: zip → ${zipPath}`);
    }
  }
  return result;
}

/** Parse CLI flags. Pure. */
export function parseArgs(argv) {
  const opts = { prod: false, zip: false, targets: Object.keys(TARGETS), outDir: DIST_DIR };
  for (const a of argv) {
    if (a === '--prod') opts.prod = true;
    else if (a === '--zip') opts.zip = true;
    else if (a.startsWith('--target=')) opts.targets = a.slice(9).split(',').filter(Boolean);
    else if (a.startsWith('--out=')) opts.outDir = resolve(a.slice(6));
    else if (a.startsWith('--version=')) {
      opts.version = a.slice(10).replace(/^v/, '');
      const problem = versionProblem(opts.version);
      if (problem) throw new BuildError(`Bad --version: ${problem}`, 'BAD_VERSION');
    } else throw new BuildError(`Unknown option ${a}. Options: --prod --zip --target=chrome,firefox --out=<dir> --version=<x.y.z>`, 'BAD_ARGS');
  }
  return opts;
}

if (process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const t0 = Date.now();
    const res = await build({ ...opts, log: (m) => console.log(m) });
    console.log(`SONARA for YouTube Music built in ${Date.now() - t0} ms (${opts.prod ? 'production' : 'development'}).`);
    if (res.targets.chrome) console.log(`  Chrome:  Load unpacked → ${res.targets.chrome.dir}`);
    if (res.targets.firefox) {
      console.log(`  Firefox: about:debugging → Load Temporary Add-on → ${join(res.targets.firefox.dir, 'manifest.json')}`);
      console.log('           permanent install: node extension-ytm/scripts/sign-firefox.mjs (docs/FIREFOX-SIGNING.md)');
    }
  } catch (err) {
    console.error(err instanceof BuildError ? err.message : err);
    process.exitCode = 1;
  }
}
