// Merged manifests for SONARA for YouTube Music (extension-ytm/manifest/*.json via build.mjs buildManifest),
// checked per browser, plus the generated icons.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { buildManifest, manifestFiles, ENTRIES, COPIES, MANIFEST_DIR, ICONS_DIR, localeMessages, localeProblems, manifestMessageNames } from '../extension-ytm/build.mjs';
import { renderIcon, renderSvg, barRects, SIZES } from '../extension-ytm/scripts/make-icons.mjs';
import { MANIFEST_HOSTS } from './ytm-helpers.js';

const chrome = buildManifest('chrome');
const firefox = buildManifest('firefox');
const base = JSON.parse(readFileSync(join(MANIFEST_DIR, 'base.json'), 'utf8'));
const builtFiles = new Set([...ENTRIES.map((e) => e.out), ...COPIES.map((c) => c.to), ...SIZES.map((s) => `icons/icon-${s}.png`), 'icons/icon.svg']);

test('both: MV3 identity, version from base.json, same shared fields', () => {
  for (const m of [chrome, firefox]) {
    assert.equal(m.manifest_version, 3);
    assert.equal(m.name, '__MSG_extName__', 'name comes from _locales (English + Hungarian)');
    assert.equal(m.description, '__MSG_extDescription__');
    assert.equal(m.default_locale, 'en');
    assert.deepEqual(localeProblems(m), []);
    assert.match(m.version, /^\d+\.\d+\.\d+$/);
    assert.equal(m.version, base.version);
    assert.deepEqual(m.permissions.sort(), ['storage', 'unlimitedStorage']);
    assert.deepEqual(m.host_permissions, MANIFEST_HOSTS);
    assert.equal(m.action.default_title, 'SONARA');
    assert.equal(m.action.default_popup, undefined, 'no popup: the toolbar click must reach action.onClicked');
  }
  assert.deepEqual(chrome.content_scripts, firefox.content_scripts);
  assert.deepEqual(chrome.web_accessible_resources, firefox.web_accessible_resources);
});

test('locales: English and Hungarian name/description, store limits, English is the default', () => {
  const msgs = localeMessages();
  assert.deepEqual(Object.keys(msgs).sort(), ['en', 'hu']);
  assert.equal(msgs.en.extName.message, 'SONARA for YouTube Music');
  assert.equal(msgs.hu.extName.message, 'SONARA a YouTube Musichoz');
  for (const [lang, m] of Object.entries(msgs)) {
    assert.ok(m.extName.message.length <= 45, `${lang}: name fits the store limit`);
    assert.ok(m.extDescription.message.length > 20 && m.extDescription.message.length <= 132, `${lang}: store description length limit`);
    for (const name of Object.keys(m)) assert.match(name, /^[A-Za-z0-9_@]+$/, 'valid message name');
  }
  assert.deepEqual(manifestMessageNames(chrome).sort(), ['extDescription', 'extName']);
  assert.deepEqual(localeProblems({ name: '__MSG_nope__', default_locale: 'en' }, msgs), ['_locales/en: missing message "nope"', '_locales/hu: missing message "nope"']);
  assert.deepEqual(localeProblems({ name: '__MSG_extName__' }, msgs), ['manifest uses __MSG_*__ but has no default_locale']);
});

test('both: least privilege (no tabs, scripting, webRequest, <all_urls>, cookies)', () => {
  for (const m of [chrome, firefox]) {
    for (const p of ['tabs', 'scripting', 'webRequest', 'webRequestBlocking', 'cookies', 'debugger', 'activeTab', '<all_urls>']) {
      assert.ok(!m.permissions.includes(p), p);
    }
    assert.ok(!m.host_permissions.some((h) => h.includes('<all_urls>') || h === '*://*/*'));
    assert.equal(m.externally_connectable, undefined);
    assert.equal(m.content_security_policy, undefined, 'default extension CSP (no unsafe-eval)');
  }
});

test('content scripts: bridge ISOLATED at document_start, app MAIN at document_idle, deck agent MAIN in all embed frames', () => {
  const cs = chrome.content_scripts;
  assert.equal(cs.length, 3);
  const bridge = cs.find((c) => c.js.includes('content/ytm-bridge.js'));
  assert.deepEqual(bridge.matches, ['https://music.youtube.com/*']);
  assert.equal(bridge.world, undefined, 'ISOLATED (needs the storage API)');
  assert.equal(bridge.run_at, 'document_start');
  assert.equal(bridge.all_frames, undefined, 'top frame only');

  const main = cs.find((c) => c.js.includes('content/ytm-main.js'));
  assert.deepEqual(main.matches, ['https://music.youtube.com/*']);
  assert.equal(main.world, 'MAIN');
  assert.equal(main.run_at, 'document_idle');
  assert.equal(main.all_frames, undefined);

  const agent = cs.find((c) => c.js.includes('content/deck-agent.js'));
  assert.deepEqual(agent.matches, ['https://www.youtube.com/embed/*', 'https://www.youtube-nocookie.com/embed/*']);
  assert.equal(agent.world, 'MAIN');
  assert.equal(agent.all_frames, true);
  assert.equal(agent.run_at, 'document_start', 'reads the secret before YouTube scripts run');

  // every content-script match is covered by a host permission (Firefox MV3 needs this to inject)
  for (const c of cs) for (const m of c.matches) assert.ok(chrome.host_permissions.includes(m), m);
});

test('local AI: loopback-only OPTIONAL host permissions, requested at runtime (both browsers)', () => {
  for (const m of [chrome, firefox]) {
    assert.deepEqual(m.optional_host_permissions, ['http://127.0.0.1/*', 'http://localhost/*']);
    for (const h of m.optional_host_permissions) assert.match(h, /^http:\/\/(127\.0\.0\.1|localhost)\/\*$/);
    assert.ok(!m.host_permissions.some((h) => /127\.0\.0\.1|localhost/.test(h)), 'never a required permission');
    assert.equal(m.optional_permissions, undefined);
  }
});

test('web accessible resources: only the analyzer, only to music.youtube.com', () => {
  assert.deepEqual(chrome.web_accessible_resources, [{ resources: ['analyzer/*'], matches: ['https://music.youtube.com/*'] }]);
  assert.ok(builtFiles.has('analyzer/analyzer.html'));
  assert.ok(builtFiles.has('analyzer/analyzer-frame.js'));
  assert.ok(builtFiles.has('analyzer/analyzer-worker.js'));
});

test('chrome: service worker background, minimum Chrome 121, no Firefox keys', () => {
  assert.deepEqual(chrome.background, { service_worker: 'background.js' });
  assert.equal(chrome.background.type, undefined, 'classic worker (IIFE bundle)');
  assert.equal(chrome.minimum_chrome_version, '121');
  assert.equal(chrome.browser_specific_settings, undefined);
});

test('firefox: event-page background, gecko id, min 140 desktop, data collection none, no Chrome keys', () => {
  assert.deepEqual(firefox.background, { scripts: ['background.js'] });
  assert.equal(firefox.background.service_worker, undefined, 'Firefox MV3 has no background service workers');
  assert.equal(firefox.minimum_chrome_version, undefined);
  const gecko = firefox.browser_specific_settings.gecko;
  assert.equal(gecko.id, 'sonara-ytm@sonara-ai-dj');
  assert.match(gecko.id, /^[a-z0-9._-]+@[a-z0-9._-]+$/i, 'email-style add-on id');
  assert.ok(Number.parseFloat(gecko.strict_min_version) >= 128, 'MAIN-world content scripts need Firefox 128+');
  assert.equal(gecko.strict_min_version, '140.0');
  assert.deepEqual(gecko.data_collection_permissions, { required: ['none'] });
  assert.ok(Number.parseFloat(firefox.browser_specific_settings.gecko_android.strict_min_version) >= 142);
});

test('every file the manifests reference is produced by the build', () => {
  for (const m of [chrome, firefox]) {
    for (const f of manifestFiles(m)) assert.ok(builtFiles.has(f), `${f} is a build output`);
  }
  assert.ok(manifestFiles(chrome).includes('background.js'));
  assert.ok(manifestFiles(firefox).includes('background.js'));
});

test('unknown browser targets are rejected', () => {
  assert.throws(() => buildManifest('safari'), /Unknown target/);
});

function pngInfo(buf) {
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'PNG signature');
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  // decode IDAT (filter 0 rows, RGBA)
  const chunks = [];
  for (let p = 8; p < buf.length; ) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('ascii', p + 4, p + 8);
    if (type === 'IDAT') chunks.push(buf.subarray(p + 8, p + 8 + len));
    p += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(chunks));
  const px = (x, y) => {
    const i = y * (w * 4 + 1) + 1 + x * 4;
    return [raw[i], raw[i + 1], raw[i + 2], raw[i + 3]];
  };
  return { w, h, px };
}

test('icons: committed PNGs exist at every declared size and match the generator', () => {
  const icons = { ...chrome.icons, ...chrome.action.default_icon };
  for (const [size, rel] of Object.entries(icons)) {
    const buf = readFileSync(join(ICONS_DIR, rel.replace(/^icons\//, '')));
    const { w, h } = pngInfo(buf);
    assert.equal(w, Number(size));
    assert.equal(h, Number(size));
    assert.ok(buf.equals(renderIcon(Number(size))), `${rel} is up to date (npm run icons:ytm)`);
  }
  assert.ok(existsSync(join(ICONS_DIR, 'icon.svg')));
  assert.equal(readFileSync(join(ICONS_DIR, 'icon.svg'), 'utf8'), renderSvg());
});

test('icons: round purple disc with light waveform bars and transparent corners (CONTRACTS §7)', () => {
  const { px, w } = pngInfo(renderIcon(128));
  assert.equal(px(0, 0)[3], 0, 'transparent corner');
  assert.equal(px(w - 1, w - 1)[3], 0, 'transparent corner');
  // centre bar is light (#f5f3ff)
  const [r, g, b, a] = px(64, 64);
  assert.equal(a, 255);
  assert.ok(r > 230 && g > 230 && b > 240, `centre is the light bar: ${[r, g, b]}`);
  // disc area between bars is purple: blue and red high, green low; never pink (red ≫ blue)
  const bars = barRects(128);
  const gapX = Math.round((bars[0].x + bars[0].w + bars[1].x) / 2 * 128);
  const [pr, pg, pb] = px(gapX, 64);
  assert.ok(pb > pg + 80 && pr > pg + 40, `purple between bars: ${[pr, pg, pb]}`);
  assert.ok(pb >= pr - 10, 'violet, not magenta/pink');
  // svg uses the §7 gradient
  const svg = renderSvg();
  assert.match(svg, /#a855f7/);
  assert.match(svg, /#6d28d9/);
  assert.doesNotMatch(svg, /<script|on\w+=/i);
});
