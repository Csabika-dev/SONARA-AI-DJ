// Website (site/): link config and the public claims it makes about the app.
// The site has no build step, so these checks read the shipped files directly.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(root, p), 'utf8');

const REPO = 'https://github.com/Csabika-dev/SONARA-AI-DJ';
const PAGES = {
  'site/index.html': read('site/index.html'),
  'site/docs/index.html': read('site/docs/index.html'),
};

/** Evaluates CONFIG and resolveLinks() from site/main.js without running its DOM code. */
function loadConfig() {
  const src = read('site/main.js');
  const start = src.indexOf('const CONFIG');
  const end = src.indexOf('function applyLinks');
  assert.ok(start >= 0 && end > start, 'site/main.js layout changed: CONFIG/resolveLinks not found');
  return new Function(`${src.slice(start, end)}\nreturn { CONFIG, resolveLinks };`)();
}

/** Every <a ... data-link="..."> opening tag with its attributes and inner HTML. */
function dataLinks(html) {
  const out = [];
  const re = /<a\b([^>]*\bdata-link="([^"]+)"[^>]*)>([\s\S]*?)<\/a>/g;
  for (let m; (m = re.exec(html));) {
    const attrs = m[1];
    out.push({
      key: m[2],
      href: /\bhref="([^"]*)"/.exec(attrs)?.[1] ?? null,
      soon: /\bis-soon\b/.test(attrs) || /aria-disabled="true"/.test(attrs) || /soon-tag/.test(m[3]),
      tag: m[0].slice(0, 160),
    });
  }
  return out;
}

test('site CONFIG points at the public repository', () => {
  const { CONFIG, resolveLinks } = loadConfig();
  assert.equal(CONFIG.REPO_URL, REPO);
  assert.equal(CONFIG.BRANCH, 'main');
  const links = resolveLinks(CONFIG);
  assert.equal(links.repo, REPO);
  assert.equal(links.releases, `${REPO}/releases`);
  assert.equal(links.issues, `${REPO}/issues`);
  assert.equal(links.extension, `${REPO}/tree/main/extension`);
});

test('site CONFIG does not claim links or a license that do not exist yet', () => {
  const { CONFIG, resolveLinks } = loadConfig();
  if (!existsSync(join(root, 'LICENSE'))) {
    assert.equal(CONFIG.LICENSE_NAME, '', 'no LICENSE file: the site must not name a license');
    assert.equal(resolveLinks(CONFIG).license, '');
  }
  if (!existsSync(join(root, 'CONTRIBUTING.md'))) assert.equal(CONFIG.CONTRIBUTING_URL, '');
  assert.equal(CONFIG.ROADMAP_URL, '');
  const pkg = JSON.parse(read('package.json'));
  assert.equal(CONFIG.VERSION, pkg.version);
});

test('the APK link is "Coming soon" until a release exists, and then points at the latest release', () => {
  const { CONFIG, resolveLinks } = loadConfig();
  // No GitHub Release with sonara-remote.apk is published yet; the site must not send visitors to an empty
  // Releases page. Once the v0.1.0 run has attached the APK, APK_URL may become `${REPO}/releases/latest`.
  assert.ok(['', `${REPO}/releases/latest`].includes(CONFIG.APK_URL), `unexpected APK_URL ${CONFIG.APK_URL}`);
  const live = CONFIG.APK_URL !== '';
  assert.equal(resolveLinks(CONFIG).apk, CONFIG.APK_URL);
  const workflow = read('.github/workflows/android.yml');
  assert.match(workflow, /^\s+tags: \['v\*'\]$/m, 'the workflow publishes on v* tags');
  assert.match(workflow, /APK_NAME: sonara-remote\.apk/, 'stable asset name');
  assert.match(workflow, /gh release upload /);
  assert.ok(read('site/main.js').includes(`'/releases/latest/download/sonara-remote.apk'`), 'main.js documents the direct file');
  for (const [page, html] of Object.entries(PAGES)) {
    const apk = dataLinks(html).filter((l) => l.key === 'apk');
    assert.ok(apk.length > 0, `${page} has an APK link`);
    for (const l of apk) {
      if (live) assert.equal(l.href, `${REPO}/releases/latest`, `${page}: ${l.tag}`);
      else assert.ok(l.href === null && l.soon, `${page}: APK link must ship as "Coming soon": ${l.tag}`);
    }
    assert.ok(html.includes('sonara-remote.apk'), `${page} names the APK file`);
    if (!live) {
      assert.match(html, /first[^<]*release is (still )?coming soon|ready-made[^<]*coming soon/i, `${page} says the first APK release is coming soon`);
      assert.doesNotMatch(html, /every release on GitHub comes with/i, `${page} claims releases that do not exist`);
    }
  }
});

test('building the APK in a fork tells the user to enable Actions first', () => {
  const docs = PAGES['site/docs/index.html'];
  assert.match(docs, /enable workflows/i, 'docs 5.b: forks need workflows enabled');
  assert.match(docs, /Actions<\/em> tab/);
  const readme = read('mobile/README.md');
  assert.match(readme, /enable workflows/i, 'mobile/README.md: forks need workflows enabled');
  assert.match(readme, /first release is coming soon/i);
});

test('the phone instructions need no Expo account and explain installing unknown apps', () => {
  const home = PAGES['site/index.html'];
  const docs = PAGES['site/docs/index.html'];
  for (const [page, html] of Object.entries(PAGES)) {
    assert.doesNotMatch(html, /Expo account|eas-cli|eas build/i, `${page}: APK no longer needs Expo's cloud`);
    assert.match(html, /unknown apps/i, `${page}: explains allowing installs from unknown sources`);
  }
  assert.match(home, /No Expo Go, no account/);
  for (const s of ['Allow from this source', 'Unknown sources', 'Install anyway', 'sonara-remote.apk.sha256',
    'npx expo prebuild --platform android --no-install', './gradlew assembleRelease', 'Android APK']) {
    assert.ok(docs.includes(s), `phone guide mentions ${s}`);
  }
  const readme = read('mobile/README.md');
  for (const s of [`${REPO}/releases/latest`, `${REPO}/releases/latest/download/sonara-remote.apk`, 'install unknown apps',
    'ANDROID_KEYSTORE_BASE64', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD']) {
    assert.ok(readme.includes(s), `mobile/README.md mentions ${s}`);
  }
  assert.doesNotMatch(readme, /C:\\+Users\\+|\/Users\/[a-z]|\/home\/[a-z]/i, 'mobile/README.md: no personal paths');
});

test('static data-link hrefs match what main.js would apply, so links work without JS', () => {
  const { CONFIG, resolveLinks } = loadConfig();
  const links = resolveLinks(CONFIG);
  for (const [page, html] of Object.entries(PAGES)) {
    const editPath = /<body[^>]*data-edit-path="([^"]+)"/.exec(html)?.[1];
    const expected = { ...links, edit: editPath ? `${links.repo}/edit/${CONFIG.BRANCH}/${editPath}` : '' };
    const found = dataLinks(html);
    assert.ok(found.length > 0, `${page}: no data-link anchors found`);
    for (const l of found) {
      assert.ok(l.key in expected, `${page}: unknown data-link "${l.key}"`);
      const url = expected[l.key];
      if (url) {
        assert.equal(l.href, url, `${page}: ${l.tag}`);
        assert.equal(l.soon, false, `${page}: live link still marked "Coming soon": ${l.tag}`);
      } else {
        assert.equal(l.href, null, `${page}: unconfigured link must ship without href: ${l.tag}`);
        assert.equal(l.soon, true, `${page}: unconfigured link must ship as "Coming soon": ${l.tag}`);
      }
    }
  }
});

test('repo, releases, issues and the edit link are real links on the pages', () => {
  const home = dataLinks(PAGES['site/index.html']);
  const docs = dataLinks(PAGES['site/docs/index.html']);
  for (const key of ['repo', 'releases', 'issues', 'extension']) {
    assert.ok(home.some((l) => l.key === key && l.href), `home page has a live "${key}" link`);
  }
  assert.ok(docs.some((l) => l.key === 'edit' && l.href === `${REPO}/edit/main/site/docs/index.html`));
  assert.ok(docs.some((l) => l.key === 'repo' && l.href === REPO));
});

test('the site describes YouTube Music full mixing and the output picker as available', () => {
  for (const [page, html] of Object.entries(PAGES)) {
    assert.doesNotMatch(html, /in development/i, `${page} still says "in development"`);
    assert.doesNotMatch(html, /once it ships|doesn.t offer the capture source|not available yet/i, page);
    assert.doesNotMatch(html, /isn.t in the app yet|badge-dev/i, page);
    assert.doesNotMatch(html, /\(soon\)/, page);
  }
  const home = PAGES['site/index.html'];
  assert.doesNotMatch(home, /Planned:/, 'no feature card or table cell should say "Planned:"');
  assert.match(home, /YouTube Music \(full mixing\)/);
  assert.match(home, /Settings → Audio output/);

  const docs = PAGES['site/docs/index.html'];
  // Capture setup names the real UI and the per-deck gesture Chrome requires.
  for (const s of ['YouTube Music (full mixing)', 'Open decks', 'Connect decks', 'Alt+Shift+S', 'SONARA icon',
    'Connect as SONARA deck', '116', 'http://localhost', 'http://127.0.0.1']) {
    assert.ok(docs.includes(s), `setup guide mentions ${s}`);
  }
  assert.match(docs, /once per deck/i);
  for (const s of ['Settings → Audio output', 'Show device names', 'microphone', 'Chrome and Edge']) {
    assert.ok(docs.includes(s), `output section mentions ${s}`);
  }
});

test('the UI labels the site quotes exist in the app', () => {
  const start = read('web/ui/startView.js');
  const panel = read('web/ui/captureSetupPanel.js');
  const settings = read('web/ui/settingsPanel.js');
  assert.ok(start.includes('YouTube Music (full mixing)'));
  for (const s of ['Open decks', 'Connect decks', 'Alt+Shift+S', 'Connect as SONARA deck']) assert.ok(panel.includes(s), s);
  for (const s of ['Audio output', 'Show device names']) assert.ok(settings.includes(s), s);
  const manifest = JSON.parse(read('extension/manifest.json'));
  assert.equal(manifest.minimum_chrome_version, '116');
});

test('install commands match the repository folder name', () => {
  for (const [page, html] of Object.entries(PAGES)) {
    assert.doesNotMatch(html, /cd sonara\b/, `${page}: "cd sonara" does not match the cloned folder`);
  }
  const docs = PAGES['site/docs/index.html'];
  assert.ok(docs.includes(`git clone ${REPO}.git`));
  assert.ok(docs.includes('cd SONARA-AI-DJ'));
  assert.ok(docs.includes('SONARA-AI-DJ-main'), 'mentions the ZIP folder name');
  assert.ok(PAGES['site/index.html'].includes(`git clone ${REPO}.git`));
});

test('browser requirements match the README: Firefox runs the app, capture needs Chrome 116+', () => {
  for (const [page, html] of Object.entries(PAGES)) {
    assert.doesNotMatch(html, /Chromium-based browser|a Chromium browser/i, `${page} still requires Chromium for the app`);
    assert.match(html, /Firefox/, `${page} mentions Firefox support`);
  }
});

test('the guide documents free AI: local models and the Claude app over MCP, with placeholder paths only', () => {
  const docs = PAGES['site/docs/index.html'];
  for (const s of ['ollama pull qwen3:8b', 'LM Studio', '11434', '1234', 'claude_desktop_config.json',
    '%APPDATA%\\Claude\\claude_desktop_config.json', '~/Library/Application Support/Claude/claude_desktop_config.json',
    '"mcpServers"', 'C:\\\\path\\\\to\\\\Sonara\\\\server\\\\mcp.js', 'SONARA_URL',
    'claude mcp add sonara --scope user -e SONARA_URL=http://127.0.0.1:4870 -- node /path/to/Sonara/server/mcp.js',
    'npx @modelcontextprotocol/inspector node server/mcp.js', 'plan_journey', 'Forget paired phones']) {
    assert.ok(docs.includes(s), `AI section mentions ${s}`);
  }
  // The JSON snippet is valid JSON once the HTML is stripped.
  const snippet = /<pre><code>(\{\s*"mcpServers"[\s\S]*?)<\/code><\/pre>/.exec(docs)?.[1];
  assert.ok(snippet, 'Claude Desktop config snippet present');
  const config = JSON.parse(snippet);
  assert.deepEqual(config.mcpServers.sonara.args, ['C:\\path\\to\\Sonara\\server\\mcp.js']);
  for (const [page, html] of Object.entries(PAGES)) {
    assert.doesNotMatch(html, /C:\\+Users\\+|\/Users\/[a-z]|\/home\/[a-z]/i, `${page}: no personal paths`);
  }
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.scripts.mcp, 'node server/mcp.js');
  assert.ok(pkg.dependencies['@modelcontextprotocol/sdk']);
});