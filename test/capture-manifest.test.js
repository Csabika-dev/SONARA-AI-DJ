// Static checks of the SONARA Capture extension: manifest fields (against the tabCapture research brief),
// referenced files, `node --check` of every extension script, Trusted-Types-safe DOM use, icons.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { EXT_DIR } from './capture-fakes.js';

const manifest = JSON.parse(readFileSync(join(EXT_DIR, 'manifest.json'), 'utf8'));

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}
const extJs = walk(EXT_DIR).filter((f) => /\.(m?js)$/.test(f) && !relative(EXT_DIR, f).startsWith('legacy'));

test('manifest: MV3 identity and minimum Chrome 116 (getMediaStreamId in a service worker)', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.name, 'SONARA Capture');
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(Number(manifest.minimum_chrome_version) >= 116);
  assert.equal(manifest.background.service_worker, 'sw.js');
  assert.equal(manifest.background.type, undefined, 'classic worker (uses importScripts)');
});

test('manifest: permissions are exactly what the capture flow needs', () => {
  const perms = new Set(manifest.permissions);
  for (const p of ['tabCapture', 'activeTab', 'storage', 'contextMenus']) assert.ok(perms.has(p), p);
  // Deliberately not requested: tabs (host permissions already expose our tabs' url/title),
  // scripting, offscreen (consumer is the SONARA page itself), <all_urls>.
  for (const p of ['tabs', 'scripting', 'offscreen', 'debugger', 'webRequest']) assert.ok(!perms.has(p), `${p} not needed`);
  assert.deepEqual([...manifest.host_permissions].sort(), ['http://127.0.0.1/*', 'http://localhost/*', 'https://music.youtube.com/*']);
  assert.equal(manifest.externally_connectable, undefined, 'bridge is a content script, not externally_connectable');
  assert.equal(manifest.web_accessible_resources, undefined);
});

test('manifest: all three activeTab invocation triggers exist (action, command; context menu in sw.js)', () => {
  assert.ok(manifest.action, 'action');
  assert.equal(manifest.action.default_popup, undefined, 'no popup: action.onClicked must fire');
  const cmd = manifest.commands['connect-deck'];
  assert.equal(cmd.suggested_key.default, 'Alt+Shift+S');
  assert.ok(cmd.description);
  const sw = readFileSync(join(EXT_DIR, 'sw.js'), 'utf8');
  assert.match(sw, /contextMenus\.create\(/);
  assert.match(sw, /action\.onClicked/);
  assert.match(sw, /commands\.onCommand/);
  assert.match(sw, /tabCapture\.getMediaStreamId\(\{ targetTabId, consumerTabId \}\)/);
});

test('manifest: content scripts (MAIN-world agent, isolated relay, localhost page bridge)', () => {
  const cs = manifest.content_scripts;
  assert.equal(cs.length, 3);
  const agent = cs.find((c) => c.js.includes('deck-agent.js'));
  assert.equal(agent.world, 'MAIN');
  assert.equal(agent.run_at, 'document_start');
  assert.deepEqual(agent.matches, ['https://music.youtube.com/*']);
  assert.deepEqual(agent.js.slice(-1), ['deck-agent.js'], 'libs load first');
  const relay = cs.find((c) => c.js.includes('deck-relay.js'));
  assert.equal(relay.world, undefined, 'isolated world (needs chrome.runtime)');
  assert.deepEqual(relay.matches, ['https://music.youtube.com/*']);
  const bridge = cs.find((c) => c.js.includes('page-bridge.js'));
  assert.deepEqual([...bridge.matches].sort(), ['http://127.0.0.1/*', 'http://localhost/*']);
  assert.equal(bridge.all_frames, undefined, 'top frame only');
  // The relay has its own copy (Chrome injects a file shared by two entries only once per frame).
  for (const c of cs) assert.equal(c.js[0], c === relay ? 'lib/protocol-isolated.js' : 'lib/protocol.js');
});

test('manifest: every referenced file exists; icons are real PNGs of the declared size', () => {
  const files = [manifest.background.service_worker, ...manifest.content_scripts.flatMap((c) => c.js)];
  for (const f of files) assert.ok(existsSync(join(EXT_DIR, f)), f);
  const icons = { ...manifest.icons, ...manifest.action.default_icon };
  for (const [size, f] of Object.entries(icons)) {
    const buf = readFileSync(join(EXT_DIR, f));
    assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${f} is a PNG`);
    assert.equal(buf.readUInt32BE(16), Number(size), `${f} width`);
    assert.equal(buf.readUInt32BE(20), Number(size), `${f} height`);
  }
  const sw = readFileSync(join(EXT_DIR, 'sw.js'), 'utf8');
  for (const [, f] of sw.matchAll(/'(lib\/[a-zA-Z]+\.js)'/g)) assert.ok(existsSync(join(EXT_DIR, f)), f);
});

test('node --check passes for every extension script', () => {
  assert.ok(extJs.length >= 8, `found ${extJs.length} files`);
  for (const f of extJs) {
    const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${relative(EXT_DIR, f)}: ${r.stderr}`);
  }
});

test('no HTML/script sinks (YouTube Music enforces Trusted Types) and no eval in extension code', () => {
  const banned = /\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write|\beval\(|new Function\(|setTimeout\(\s*['"`]/;
  for (const f of extJs) {
    const src = readFileSync(f, 'utf8');
    assert.doesNotMatch(src, banned, relative(EXT_DIR, f));
  }
});

test('the MAIN-world scripts never touch chrome.* and the lib files stay pure', () => {
  const code = (f) =>
    readFileSync(join(EXT_DIR, f), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/.*$/gm, '$1'); // strip comments (not "https://")
  for (const f of ['deck-agent.js', 'lib/protocol.js', 'lib/deckMachine.js', 'lib/registry.js']) {
    assert.doesNotMatch(code(f), /\bchrome\./, f);
  }
  for (const f of ['lib/protocol.js', 'lib/deckMachine.js', 'lib/registry.js']) {
    assert.doesNotMatch(code(f), /\b(document|window)\./, `${f} has no DOM use`);
  }
});

test('legacy auto-DJ extension preserved under extension/legacy', () => {
  for (const f of ['manifest.json', 'dj.js', 'README.md']) assert.ok(existsSync(join(EXT_DIR, 'legacy', f)), f);
  const legacy = JSON.parse(readFileSync(join(EXT_DIR, 'legacy', 'manifest.json'), 'utf8'));
  assert.equal(legacy.name, 'YT Music Auto DJ');
});
