// Build pipeline for SONARA for YouTube Music (extension-ytm/build.mjs):
// - a synthetic source tree (same entry layout) is bundled into a temp dir: outputs exist, are IIFE, contain no
//   import/export, Trusted-Types sinks are rejected, manifests are merged, zips are valid, web-ext lint passes;
// - the real source tree is built too once every entry exists (skipped with the list of missing files otherwise);
// - export-desktop copies a build into a destination folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { inflateRawSync, crc32 } from 'node:zlib';
import vm from 'node:vm';
import {
  build,
  ENTRIES,
  COPIES,
  scanBundle,
  createZip,
  zipDirectory,
  missingSources,
  parseArgs,
  deepMerge,
  manifestFiles,
  BuildError,
  SRC_DIR,
  MANIFEST_DIR,
  ICONS_DIR,
} from '../extension-ytm/build.mjs';
import { copyDist, resolveExportDir, installText, refreshExtraInstalls, FOLDER_NAME } from '../extension-ytm/scripts/export-desktop.mjs';
import { ROOT } from './ytm-helpers.js';

const tmp = (name) => mkdtempSync(join(tmpdir(), `sonara-ytm-${name}-`));

/** Write a minimal but realistic source tree: entries share a helper module and import across folders. */
function syntheticSrc({ extra = {} } = {}) {
  const dir = tmp('src');
  const files = {
    'shared/util.js': `export const tag = (s) => '[sonara] ' + s;\nexport function sum(a, b) { return a + b; }\n`,
    'app/main.js': `import { tag, sum } from '../shared/util.js';\nglobalThis.__ytmMain = tag('main ' + sum(1, 2));\n`,
    'storage/bridge.js': `import { tag } from '../shared/util.js';\nglobalThis.__bridge = tag('bridge');\n`,
    'deck/agent.js': `import { sum } from '../shared/util.js';\nconst el = document.createElement('div');\nel.textContent = 'deck ' + sum(2, 3);\nglobalThis.__agent = el.textContent;\n`,
    'analyzer/analyzer-frame.js': `globalThis.__frame = 'frame';\n`,
    'analyzer/analyzer-worker.js': `self.onmessage = (e) => self.postMessage(e.data);\n`,
    'analyzer/analyzer.html': `<!doctype html><meta charset="utf-8"><title>a</title><script src="analyzer-frame.js"></script>\n`,
    'background.js': `globalThis.__bg = 'bg';\n`,
    'pages/welcome.js': `globalThis.__welcome = 'welcome';\n`,
    'pages/welcome.html': `<!doctype html><meta charset="utf-8"><title>w</title><script src="welcome.js"></script>\n`,
    ...extra,
  };
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) continue;
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
}

function readZip(buf) {
  const entries = new Map();
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'end of central directory');
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50, 'central header signature');
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28);
    const elen = buf.readUInt16LE(p + 30);
    const clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nlen);
    assert.equal(buf.readUInt32LE(local), 0x04034b50, 'local header signature');
    const lnlen = buf.readUInt16LE(local + 26);
    const lelen = buf.readUInt16LE(local + 28);
    const body = buf.subarray(local + 30 + lnlen + lelen, local + 30 + lnlen + lelen + csize);
    const data = method === 8 ? inflateRawSync(body) : Buffer.from(body);
    assert.equal(data.length, usize, `${name} size`);
    assert.equal(crc32(data) >>> 0, crc, `${name} crc`);
    entries.set(name, data);
    p += 46 + nlen + elen + clen;
  }
  return entries;
}

function webExtLint(dir) {
  const bin = join(ROOT, 'node_modules', 'web-ext', 'bin', 'web-ext.js');
  if (!existsSync(bin)) return null;
  const r = spawnSync(process.execPath, [bin, 'lint', '-s', dir, '--output=json', '--no-config-discovery'], {
    encoding: 'utf8',
    timeout: 120000,
  });
  const jsonStart = r.stdout.indexOf('{');
  assert.ok(jsonStart >= 0, `web-ext lint printed JSON (status ${r.status}): ${r.stdout}${r.stderr}`);
  return JSON.parse(r.stdout.slice(jsonStart));
}

let synthetic; // shared result of the synthetic build

test('synthetic tree: builds both browsers into a temp dir with every entry and copy', async () => {
  const src = syntheticSrc();
  const out = tmp('dist');
  const logs = [];
  synthetic = await build({ srcDir: src, outDir: out, zip: true, log: (m) => logs.push(m) });
  assert.deepEqual(Object.keys(synthetic.targets).sort(), ['chrome', 'firefox']);
  for (const target of ['chrome', 'firefox']) {
    const dir = join(out, target);
    for (const e of ENTRIES) assert.ok(existsSync(join(dir, e.out)), `${target}/${e.out}`);
    for (const c of COPIES) assert.ok(existsSync(join(dir, c.to)), `${target}/${c.to}`);
    for (const f of ['icon-16.png', 'icon-32.png', 'icon-48.png', 'icon-128.png', 'icon.svg']) {
      assert.ok(existsSync(join(dir, 'icons', f)), `${target}/icons/${f}`);
    }
    assert.ok(existsSync(join(dir, 'manifest.json')));
    // _locales for the manifest's __MSG_*__ name/description (English default + Hungarian)
    const en = JSON.parse(readFileSync(join(dir, '_locales', 'en', 'messages.json'), 'utf8'));
    const hu = JSON.parse(readFileSync(join(dir, '_locales', 'hu', 'messages.json'), 'utf8'));
    assert.equal(en.extName.message, 'SONARA for YouTube Music');
    assert.equal(hu.extName.message, 'SONARA a YouTube Musichoz');
    assert.ok(hu.extDescription.message.length <= 132);
    const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.default_locale, 'en');
    assert.equal(manifest.name, '__MSG_extName__');
    assert.ok(existsSync(join(dir, 'content', 'ytm-main.js.map')), 'dev build has linked source maps');
    assert.match(readFileSync(join(dir, 'content', 'ytm-main.js'), 'utf8'), /\/\/# sourceMappingURL=ytm-main\.js\.map/);
  }
  assert.ok(logs.some((m) => /chrome: \d+ files/.test(m)));
});

test('synthetic tree: every output is a self-contained IIFE with no import/export and runs as a classic script', () => {
  for (const target of ['chrome', 'firefox']) {
    for (const e of ENTRIES) {
      const code = readFileSync(join(synthetic.outDir, target, e.out), 'utf8');
      assert.deepEqual(scanBundle(code), [], `${target}/${e.out}`);
      assert.doesNotMatch(code, /^\s*(import|export)\s/m, `${target}/${e.out}`);
      assert.doesNotMatch(code, /\.innerHTML\s*=/);
      // must parse as a classic (non-module) script
      assert.doesNotThrow(() => new vm.Script(code, { filename: e.out }), `${target}/${e.out} parses as a script`);
    }
  }
  // the shared helper was inlined and actually runs
  const ctx = vm.createContext({});
  new vm.Script(readFileSync(join(synthetic.outDir, 'chrome', 'content', 'ytm-main.js'), 'utf8')).runInContext(ctx);
  assert.equal(ctx.__ytmMain, '[sonara] main 3');
});

test('synthetic tree: manifests are merged per browser with files that exist', () => {
  const chrome = JSON.parse(readFileSync(join(synthetic.outDir, 'chrome', 'manifest.json'), 'utf8'));
  const firefox = JSON.parse(readFileSync(join(synthetic.outDir, 'firefox', 'manifest.json'), 'utf8'));
  assert.equal(chrome.background.service_worker, 'background.js');
  assert.equal(chrome.background.scripts, undefined);
  assert.equal(chrome.browser_specific_settings, undefined);
  assert.deepEqual(firefox.background, { scripts: ['background.js'] });
  assert.equal(firefox.minimum_chrome_version, undefined);
  assert.equal(firefox.browser_specific_settings.gecko.id, 'sonara-ytm@sonara-ai-dj');
  for (const [t, m] of [['chrome', chrome], ['firefox', firefox]]) {
    for (const f of manifestFiles(m)) assert.ok(existsSync(join(synthetic.outDir, t, f)), `${t}: ${f}`);
  }
});

test('synthetic tree: zips are valid, deterministic, rooted at manifest.json and exclude source maps', () => {
  for (const target of ['chrome', 'firefox']) {
    const buf = readFileSync(synthetic.zips[target]);
    const entries = readZip(buf);
    assert.ok(entries.has('manifest.json'), 'manifest at the zip root');
    assert.ok(entries.has('content/deck-agent.js'), 'forward-slash paths');
    assert.ok(entries.has('_locales/en/messages.json') && entries.has('_locales/hu/messages.json'), 'locales are packaged');
    assert.ok(![...entries.keys()].some((n) => n.endsWith('.map')), 'no source maps');
    assert.ok(![...entries.keys()].some((n) => n.includes('\\')), 'no backslashes');
    assert.deepEqual(
      entries.get('manifest.json'),
      readFileSync(join(synthetic.outDir, target, 'manifest.json')),
      'content round-trips',
    );
    assert.ok(zipDirectory(join(synthetic.outDir, target)).equals(buf), 'byte-identical when rebuilt');
  }
});

test('synthetic tree: web-ext lint reports 0 errors on the Firefox build', { timeout: 180000 }, (t) => {
  const report = webExtLint(join(synthetic.outDir, 'firefox'));
  if (!report) return t.skip('web-ext is not installed (npm install)');
  const errors = report.errors || [];
  assert.equal(errors.length, 0, JSON.stringify(errors, null, 2));
  // The manifest itself must be warning-free too (bundled code may add its own warnings later).
  assert.deepEqual((report.warnings || []).map((w) => `${w.code}: ${w.message}`), []);
});

test('production build minifies, drops source maps, and still passes the safety scan', async () => {
  const src = syntheticSrc();
  const out = tmp('prod');
  const res = await build({ srcDir: src, outDir: out, prod: true, targets: ['firefox'] });
  assert.deepEqual(Object.keys(res.targets), ['firefox']);
  const code = readFileSync(join(out, 'firefox', 'content', 'ytm-main.js'), 'utf8');
  assert.ok(!existsSync(join(out, 'firefox', 'content', 'ytm-main.js.map')));
  assert.doesNotMatch(code, /sourceMappingURL/);
  assert.ok(code.trim().split('\n').length <= 2, 'minified');
  assert.deepEqual(scanBundle(code), []);
  assert.ok(!existsSync(join(out, 'chrome')), 'only the requested target');
});

test('rebuild replaces stale files in the target dir', async () => {
  const src = syntheticSrc();
  const out = tmp('stale');
  await build({ srcDir: src, outDir: out, targets: ['chrome'] });
  writeFileSync(join(out, 'chrome', 'stale.js'), 'old');
  await build({ srcDir: src, outDir: out, targets: ['chrome'] });
  assert.ok(!existsSync(join(out, 'chrome', 'stale.js')));
});

test('a Trusted Types sink in any entry fails the build with the file and line', async () => {
  const src = syntheticSrc({ extra: { 'deck/agent.js': `const d = document.createElement('div');\nd.innerHTML = '<b>x</b>';\n` } });
  await assert.rejects(build({ srcDir: src, outDir: tmp('tt'), targets: ['chrome'] }), (err) => {
    assert.ok(err instanceof BuildError);
    assert.equal(err.code, 'UNSAFE_OUTPUT');
    assert.match(err.message, /chrome\/content\/deck-agent\.js:\d+ innerHTML assignment/);
    return true;
  });
});

test('eval / new Function / string timers fail the build', async () => {
  for (const bad of [`eval('1')`, `new Function('return 1')()`, `setTimeout("alert(1)", 1)`]) {
    const src = syntheticSrc({ extra: { 'background.js': `globalThis.x = ${bad};\n` } });
    await assert.rejects(build({ srcDir: src, outDir: tmp('eval'), targets: ['chrome'] }), /Unsafe output/, bad);
  }
});

test('missing entries fail early with a clear list', async () => {
  const src = syntheticSrc({ extra: { 'deck/agent.js': null, 'pages/welcome.html': null } });
  await assert.rejects(build({ srcDir: src, outDir: tmp('missing') }), (err) => {
    assert.equal(err.code, 'MISSING_ENTRIES');
    assert.deepEqual(err.details.sort(), ['deck/agent.js', 'pages/welcome.html']);
    assert.match(err.message, /- deck\/agent\.js/);
    return true;
  });
});

test('esbuild errors (unresolvable import) surface as BuildError ESBUILD', async () => {
  const src = syntheticSrc({ extra: { 'app/main.js': `import { nope } from './does-not-exist.js';\nnope();\n` } });
  await assert.rejects(build({ srcDir: src, outDir: tmp('esb'), targets: ['chrome'] }), (err) => {
    assert.equal(err.code, 'ESBUILD');
    assert.match(err.message, /does-not-exist/);
    return true;
  });
});

test('unknown target and unknown CLI options are rejected; CLI flags parse', async () => {
  await assert.rejects(build({ srcDir: syntheticSrc(), outDir: tmp('bad'), targets: ['safari'] }), /Unknown target "safari"/);
  assert.throws(() => parseArgs(['--fast']), /Unknown option --fast/);
  const o = parseArgs(['--prod', '--zip', '--target=firefox']);
  assert.equal(o.prod, true);
  assert.equal(o.zip, true);
  assert.deepEqual(o.targets, ['firefox']);
  assert.deepEqual(parseArgs([]).targets, ['chrome', 'firefox']);
});

test('scanBundle: flags sinks, module syntax and non-IIFE output; ignores lookalikes', () => {
  const iife = (body) => `(() => {\n${body}\n})();\n`;
  assert.deepEqual(scanBundle(iife('el.textContent = "x"; a.innerHTML === b; obj.evaluate(1); x.eval2 = 1;')), []);
  const what = (code) => scanBundle(code).map((p) => p.what);
  assert.ok(what(iife('el.innerHTML = s')).some((w) => /innerHTML/.test(w)));
  assert.ok(what(iife('el.outerHTML += s')).some((w) => /outerHTML/.test(w)));
  assert.ok(what(iife('el.insertAdjacentHTML("beforeend", s)')).some((w) => /insertAdjacentHTML/.test(w)));
  assert.ok(what(iife('document.write(s)')).some((w) => /document\.write/.test(w)));
  assert.ok(what(iife('range.createContextualFragment(s)')).some((w) => /createContextualFragment/.test(w)));
  assert.ok(what(iife('const m = await import("./x.js")')).some((w) => /dynamic import/.test(w)));
  assert.ok(what(iife('console.log(import.meta.url)')).some((w) => /import\.meta/.test(w)));
  assert.ok(what(`import { a } from './a.js';\n(() => {})();`).some((w) => /static import/.test(w)));
  assert.ok(what(`export const a = 1;`).some((w) => /export/.test(w)));
  assert.ok(what(`var a = 1;`).some((w) => /not an IIFE/.test(w)));
  assert.deepEqual(scanBundle(`"use strict";\n(() => {\n})();\n`), []);
  assert.deepEqual(scanBundle(`(()=>{var a=1;})();`), [], 'minified IIFE');
});

test('createZip: stored and deflated entries round-trip, UTF-8 names', () => {
  const big = Buffer.from('sonara '.repeat(500));
  const tiny = Buffer.from('x');
  const entries = readZip(createZip([{ name: 'a/big.txt', data: big }, { name: 'tiny.bin', data: tiny }, { name: 'ü/é.txt', data: tiny }]));
  assert.deepEqual([...entries.keys()], ['a/big.txt', 'tiny.bin', 'ü/é.txt']);
  assert.ok(entries.get('a/big.txt').equals(big));
  assert.ok(entries.get('tiny.bin').equals(tiny));
});

test('deepMerge: objects merge, arrays and scalars replace, inputs untouched', () => {
  const base = { a: 1, o: { x: 1, y: [1, 2] }, arr: [1] };
  const over = { o: { y: [3], z: 2 }, arr: [9], b: true };
  const m = deepMerge(base, over);
  assert.deepEqual(m, { a: 1, o: { x: 1, y: [3], z: 2 }, arr: [9], b: true });
  assert.deepEqual(base, { a: 1, o: { x: 1, y: [1, 2] }, arr: [1] });
  m.o.y.push(4);
  assert.deepEqual(over.o.y, [3]);
});

test('export-desktop: copies both builds and zips into the folder, replaces old copies, writes install notes', async () => {
  const dest = join(tmp('desk'), FOLDER_NAME);
  mkdirSync(join(dest, 'chrome'), { recursive: true });
  writeFileSync(join(dest, 'chrome', 'old.js'), 'stale');
  const copied = copyDist({ distDir: synthetic.outDir, dest });
  assert.ok(existsSync(join(dest, 'chrome', 'manifest.json')));
  assert.ok(existsSync(join(dest, 'firefox', 'manifest.json')));
  assert.ok(existsSync(join(dest, 'sonara-ytm-firefox.zip')));
  assert.ok(existsSync(join(dest, 'sonara-ytm-chrome.zip')));
  assert.ok(!existsSync(join(dest, 'chrome', 'old.js')), 'stale file removed');
  assert.ok(!existsSync(join(dest, 'chrome', 'content', 'ytm-main.js.map')), 'no source maps in the export');
  const notes = readFileSync(join(dest, 'HOW TO INSTALL.txt'), 'utf8');
  assert.match(notes, /Load unpacked/);
  assert.match(notes, /about:debugging/);
  assert.ok(copied.length >= 5);
});

test('export-desktop: refuses to export without a build', () => {
  const empty = tmp('nodist');
  assert.throws(() => copyDist({ distDir: empty, dest: join(empty, 'out') }), /Run "npm run build:ytm" first/);
});

test('export-desktop: resolves the Desktop folder (env override, Desktop, OneDrive fallback)', () => {
  assert.equal(resolveExportDir({ env: { SONARA_EXPORT_DIR: join(tmpdir(), 'x') } }), join(tmpdir(), 'x'));
  const profile = join(tmpdir(), 'profile');
  const shell = () => null;
  assert.equal(
    resolveExportDir({ env: { USERPROFILE: profile }, exists: (d) => d === join(profile, 'Desktop'), shell }),
    join(profile, 'Desktop', FOLDER_NAME),
  );
  assert.equal(
    resolveExportDir({ env: { USERPROFILE: profile }, exists: (d) => d === join(profile, 'OneDrive', 'Desktop'), shell }),
    join(profile, 'OneDrive', 'Desktop', FOLDER_NAME),
  );
  assert.equal(resolveExportDir({ env: { USERPROFILE: profile }, exists: () => false, shell }), join(profile, 'Desktop', FOLDER_NAME));
  // Both exist (OneDrive took the Desktop over and left an empty profile Desktop behind): OneDrive wins.
  const both = (d) => d === join(profile, 'Desktop') || d === join(profile, 'OneDrive', 'Desktop');
  assert.equal(resolveExportDir({ env: { USERPROFILE: profile }, exists: both, shell }), join(profile, 'OneDrive', 'Desktop', FOLDER_NAME));
  // The shell's own Desktop (Windows: [Environment]::GetFolderPath('Desktop')) beats every guess.
  const real = join(tmpdir(), 'elsewhere', 'Desktop');
  assert.equal(
    resolveExportDir({ env: { USERPROFILE: profile }, exists: (d) => both(d) || d === real, shell: () => real }),
    join(real, FOLDER_NAME),
  );
  assert.match(installText('0.1.0'), /SONARA for YouTube Music 0\.1\.0/);
  assert.match(installText('0.1.0'), /youtube-nocookie/);
});

test('export-desktop: refreshes hand-made install folders on the Desktop that hold an extension', () => {
  const desk = tmp('desk2');
  mkdirSync(join(desk, 'YT Music Auto DJ'), { recursive: true });
  writeFileSync(join(desk, 'YT Music Auto DJ', 'manifest.json'), '{}');
  writeFileSync(join(desk, 'YT Music Auto DJ', 'old.js'), 'stale');
  mkdirSync(join(desk, 'SONARA for YouTube Music (Firefox)'), { recursive: true }); // no manifest: left alone
  const done = refreshExtraInstalls({ distDir: synthetic.outDir, desktop: desk });
  assert.deepEqual(done, [join(desk, 'YT Music Auto DJ')]);
  assert.ok(!existsSync(join(desk, 'YT Music Auto DJ', 'old.js')));
  assert.notEqual(readFileSync(join(desk, 'YT Music Auto DJ', 'manifest.json'), 'utf8'), '{}');
  assert.ok(!existsSync(join(desk, 'SONARA for YouTube Music (Firefox)', 'manifest.json')));
});

test('real extension-ytm sources build for Chrome and Firefox (once every builder has delivered)', { timeout: 240000 }, async (t) => {
  const missing = missingSources(SRC_DIR);
  if (missing.length) return t.skip(`waiting for: ${missing.join(', ')}`);
  // Build the real sources into a temp dir (never touches extension-ytm/dist).
  const out = tmp('real');
  const res = await build({ srcDir: SRC_DIR, manifestDir: MANIFEST_DIR, iconsDir: ICONS_DIR, outDir: out, zip: true });
  for (const target of ['chrome', 'firefox']) {
    for (const e of ENTRIES) {
      const code = readFileSync(join(out, target, e.out), 'utf8');
      assert.deepEqual(scanBundle(code), [], `${target}/${e.out}`);
      assert.doesNotThrow(() => new vm.Script(code, { filename: e.out }));
      // src/ai is zod-free (zod's `new Function` probe would fail the scan): no bundle may pull zod or the SDK in.
      assert.doesNotMatch(code, /ZodError|\$ZodType|zod\/v4|@anthropic-ai/, `${target}/${e.out} must not bundle zod or the SDK`);
    }
    // Local AI is bundled where it runs: client in the background (fetch to 127.0.0.1), planner in the MAIN world.
    const read = (f) => readFileSync(join(out, target, f), 'utf8');
    const bg = read('background.js');
    assert.match(bg, /sonara-llm/);
    assert.match(bg, /\/api\/chat/);
    assert.match(bg, /\/v1\/chat\/completions/);
    assert.match(bg, /journey_spec/);
    assert.match(read('content/ytm-bridge.js'), /sonara-llm/);
    assert.match(read('content/ytm-main.js'), /llm-request/);
    assert.doesNotMatch(read('content/ytm-main.js'), /\/api\/chat/, 'the MAIN world never fetches the local model itself');
    assert.match(read('pages/welcome.js'), /127\.0\.0\.1/);
  }
  const report = webExtLint(join(out, 'firefox'));
  if (report) assert.equal((report.errors || []).length, 0, JSON.stringify(report.errors, null, 2));
  assert.ok(res.zips.firefox && existsSync(res.zips.firefox));
  rmSync(out, { recursive: true, force: true });
});

test('package.json carries the ytm scripts and dev dependencies', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['build:ytm'], 'node extension-ytm/build.mjs');
  assert.equal(pkg.scripts['lint:ytm'], 'web-ext lint -s extension-ytm/dist/firefox');
  assert.equal(pkg.scripts['test:ytm'], 'node --test "test/ytm-*.test.js"');
  assert.match(pkg.scripts['run:ytm:firefox'], /^web-ext run -s extension-ytm\/dist\/firefox/);
  assert.equal(pkg.scripts['package:ytm'], 'node extension-ytm/build.mjs --prod --zip');
  assert.equal(pkg.scripts['export:ytm'], 'node extension-ytm/scripts/export-desktop.mjs');
  assert.match(pkg.devDependencies.esbuild, /^\^0\.\d+\.\d+$/);
  assert.equal(pkg.devDependencies['web-ext'], '^10.9.0');
  // nothing pre-existing removed
  assert.ok(pkg.scripts.start && pkg.scripts.test);
  assert.ok(pkg.dependencies['@anthropic-ai/sdk'] && pkg.dependencies.zod);
});

