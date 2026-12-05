// SONARA for YouTube Music: "Use free AI" (extension-ytm/src/ai/freeAi.js), the background's SONARA desktop app probe
// (ai/llmService.js) and the welcome page's setup notes and return to YouTube Music (pages/welcome.js).
// Everything runs against fakes: no real Ollama, no real SONARA server, no network.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  phaseAfterDetect, appLink, settingsForSelected, isWaiting, isBusy, isForbidden, SETUP_PHASES, WAITING_PHASES,
  SONARA_APP_URL, SONARA_DOCS_URL, SONARA_PROBE_URL, AI_SETUP_POLL_MS, hostOs, autoInstalls, installKey,
} from '../extension-ytm/src/ai/freeAi.js';
import { setupMessage, aiHint, SETUP_HINT, SETUP_HINT_MANUAL } from '../extension-ytm/src/ui/aiSection.js';
import { EN, HU } from '../extension-ytm/src/i18n/strings.js';
import { createLlmService, probeSonaraApp, DETECT_CACHE_MS } from '../extension-ytm/src/ai/llmService.js';
import { LOCAL_AI_ORIGINS } from '../extension-ytm/src/ai/messages.js';
import { initLocalAi, setupNotes, openedForSetup } from '../extension-ytm/src/pages/welcome.js';
import { detectLocal, pickLocal } from '../src/ai/localLlm.js';
import { createFakeExt, createFakeFetch, createFakeDocument } from './ytm-helpers.js';

const MODEL = { ollama: { running: true, models: [{ id: 'qwen3:8b', label: 'qwen3:8b (8.2B)' }] }, lmstudio: { running: false, error: 'not running' } };
const NONE = { ollama: { running: false, error: 'not running' }, lmstudio: { running: false, error: 'not running' } };
const EMPTY = { ollama: { running: true, models: [] }, lmstudio: { running: false } };
const BLOCKED = { ollama: { running: false, error: 'forbidden (403)' }, lmstudio: { running: false } };

describe('freeAi: pure helpers', () => {
  test('phases after a detection round', () => {
    assert.equal(phaseAfterDetect({ ok: true, status: MODEL, selected: { backend: 'ollama', model: 'qwen3:8b' } }), 'testing');
    assert.equal(phaseAfterDetect({ ok: false, code: 'no-permission' }), 'permission');
    assert.equal(phaseAfterDetect({ ok: true, status: BLOCKED, selected: null }), 'forbidden');
    assert.equal(phaseAfterDetect({ ok: true, status: NONE, selected: null }), 'install');
    assert.equal(phaseAfterDetect({ ok: true, status: EMPTY, selected: null }), 'install', 'Ollama without a model');
    assert.equal(phaseAfterDetect({ ok: false, code: 'no-bridge' }), 'error');
    assert.equal(phaseAfterDetect(null), 'error');
    for (const p of WAITING_PHASES) assert.ok(SETUP_PHASES.includes(p));
    assert.equal(isWaiting('install'), true);
    assert.equal(isWaiting('ready'), false);
    assert.equal(isBusy('checking'), true);
    assert.equal(isBusy('permission'), false);
    assert.equal(isForbidden(BLOCKED), true);
    assert.equal(isForbidden(NONE), false);
    assert.ok(AI_SETUP_POLL_MS >= 2000 && AI_SETUP_POLL_MS <= 10_000, 'every few seconds');
  });

  test('links: the app when it answers on this computer, else the site docs; probe is loopback', () => {
    assert.deepEqual(appLink({ running: true }), { href: 'http://localhost:4870/', app: true });
    assert.deepEqual(appLink({ running: false }), { href: SONARA_DOCS_URL, app: false });
    assert.deepEqual(appLink(null), { href: SONARA_DOCS_URL, app: false });
    assert.equal(SONARA_APP_URL, 'http://localhost:4870/');
    assert.equal(SONARA_DOCS_URL, 'https://csabika-dev.github.io/SONARA-AI-DJ/docs/');
    assert.equal(SONARA_PROBE_URL, 'http://127.0.0.1:4870/');
  });

  test('settingsForSelected switches Built-in on, keeps a still-present model, else Automatic', () => {
    assert.deepEqual(settingsForSelected({ provider: 'builtin', backend: 'auto', model: null }, MODEL), { provider: 'auto', backend: 'auto', model: null });
    assert.deepEqual(settingsForSelected({ provider: 'local', backend: 'ollama', model: 'qwen3:8b' }, MODEL), { provider: 'local', backend: 'ollama', model: 'qwen3:8b' });
    assert.deepEqual(settingsForSelected({ provider: 'auto', backend: 'ollama', model: 'gone:7b' }, MODEL), { provider: 'auto', backend: 'auto', model: null });
    assert.deepEqual(settingsForSelected({ provider: 'auto', backend: 'lmstudio', model: 'qwen3:8b' }, MODEL), { provider: 'auto', backend: 'auto', model: null });
    assert.deepEqual(settingsForSelected(undefined, null), { provider: 'auto', backend: 'auto', model: null });
  });
});

describe('background: SONARA desktop app probe', () => {
  test('probeSonaraApp: any HTTP answer → running; refused → not; loopback, no credentials', async () => {
    const up = createFakeFetch([['127.0.0.1:4870/', { status: 403, text: 'no' }]]);
    assert.deepEqual(await probeSonaraApp({ fetchImpl: up }), { running: true });
    assert.equal(up.calls.length, 1);
    assert.equal(up.calls[0].url, 'http://127.0.0.1:4870/');
    assert.equal(up.calls[0].init.credentials, 'omit');
    const down = createFakeFetch([['127.0.0.1:4870/', () => new TypeError('fetch failed')]]);
    assert.deepEqual(await probeSonaraApp({ fetchImpl: down }), { running: false });
  });

  test('probeSonaraApp: a hanging server times out (and the request is aborted)', async () => {
    let signal = null;
    const hang = (url, init) => { signal = init.signal; return new Promise(() => {}); };
    const t0 = Date.now();
    assert.deepEqual(await probeSonaraApp({ fetchImpl: hang, timeoutMs: 30 }), { running: false });
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(signal?.aborted, true);
  });

  test('detect carries { sonara } (cached with the status; refresh re-probes); no permission → no probe at all', async () => {
    const api = createFakeExt();
    for (const o of LOCAL_AI_ORIGINS) api._granted.add(o);
    let t = 1000;
    let appProbes = 0;
    let running = false;
    const llm = { detectLocal: async () => NONE, pickLocal, planWithLocal: async () => ({ ok: false, code: 'http' }) };
    const svc = createLlmService({ api, llm, now: () => t, probeApp: async () => { appProbes++; return { running }; } });
    const r = await svc.handle({ op: 'detect', refresh: false });
    assert.equal(r.ok, true);
    assert.deepEqual(r.sonara, { running: false });
    assert.equal(r.selected, null);
    running = true;
    assert.deepEqual((await svc.handle({ op: 'detect', refresh: false })).sonara, { running: false }, 'cached');
    assert.deepEqual((await svc.handle({ op: 'detect', refresh: true })).sonara, { running: true }, 'refresh re-probes');
    t += DETECT_CACHE_MS + 1;
    await svc.handle({ op: 'detect', refresh: false });
    assert.equal(appProbes, 3);

    const throwing = createLlmService({ api, llm, probeApp: async () => { throw new Error('boom'); } });
    assert.deepEqual((await throwing.handle({ op: 'detect' })).sonara, { running: false });

    const noPerm = createFakeExt();
    let probed = 0;
    const svc2 = createLlmService({ api: noPerm, llm, probeApp: async () => { probed++; return { running: true }; } });
    assert.equal((await svc2.handle({ op: 'detect' })).code, 'no-permission');
    assert.equal(probed, 0);
  });

  test('detect through the default probe uses the background fetch (fake Ollama 403 + fake SONARA app)', async () => {
    const api = createFakeExt();
    for (const o of LOCAL_AI_ORIGINS) api._granted.add(o);
    const fetchImpl = createFakeFetch([
      ['127.0.0.1:11434/api/tags', { status: 403, text: '' }],
      ['127.0.0.1:1234/v1/models', () => new TypeError('fetch failed')],
      ['127.0.0.1:4870/', { status: 200, text: '<!doctype html>' }],
    ]);
    const svc = createLlmService({ api, fetchImpl, llm: { detectLocal, pickLocal, planWithLocal: async () => ({}) } });
    const r = await svc.handle({ op: 'detect', refresh: true });
    assert.equal(r.status.ollama.error, 'forbidden (403)');
    assert.deepEqual(r.sonara, { running: true });
    for (const c of fetchImpl.calls) assert.match(c.url, /^http:\/\/127\.0\.0\.1:(11434|1234|4870)\//, 'loopback only');
  });
});

describe('welcome page: free AI setup notes and return to YouTube Music', () => {
  function page({ hash = '' } = {}) {
    const doc = createFakeDocument();
    for (const [tag, id] of [['button', 'grant-ai'], ['button', 'detect-ai'], ['span', 'ai-status'], ['ul', 'ai-detected'], ['p', 'ai-forbidden'], ['p', 'ai-install'], ['a', 'ai-app-link']]) {
      const el = doc.createElement(tag);
      el.id = id;
      doc.body.appendChild(el);
    }
    doc.defaultView = { location: { hash } };
    return doc;
  }
  const granted = () => {
    const api = createFakeExt();
    for (const o of LOCAL_AI_ORIGINS) api._granted.add(o);
    return api;
  };

  test('setupNotes / openedForSetup (pure)', () => {
    assert.deepEqual(setupNotes(null), { install: false, forbidden: false });
    assert.deepEqual(setupNotes(MODEL), { install: false, forbidden: false });
    assert.deepEqual(setupNotes(NONE), { install: true, forbidden: false });
    assert.deepEqual(setupNotes(EMPTY), { install: true, forbidden: false });
    assert.deepEqual(setupNotes(BLOCKED), { install: false, forbidden: true });
    assert.equal(openedForSetup(page({ hash: '#local-ai' })), true);
    assert.equal(openedForSetup(page()), false);
    assert.equal(openedForSetup({}), false);
  });

  test('granted, nothing installed: the install note links to the app when it answers, else the docs', async () => {
    const doc = page();
    let app = true;
    const w = initLocalAi({ doc, api: granted(), detect: async () => NONE, probeApp: async () => ({ running: app }), back: async () => assert.fail('no return') });
    await w.ready;
    assert.equal(doc.getElementById('ai-install').hidden, false);
    assert.equal(doc.getElementById('ai-forbidden').hidden, true);
    assert.equal(doc.getElementById('ai-app-link').getAttribute('href'), 'http://localhost:4870/');
    assert.equal(doc.getElementById('ai-app-link').textContent, 'Open SONARA (localhost:4870)');
    app = false;
    await w.detect();
    assert.equal(doc.getElementById('ai-app-link').getAttribute('href'), 'https://csabika-dev.github.io/SONARA-AI-DJ/docs/');
    const ready = initLocalAi({ doc: page(), api: granted(), detect: async () => MODEL, probeApp: async () => ({ running: false }) });
    await ready.ready;
  });

  test('opened by the panel (#local-ai): Allow free AI → one browser prompt → back to YouTube Music', async () => {
    const api = createFakeExt();
    const doc = page({ hash: '#local-ai' });
    let backs = 0;
    const w = initLocalAi({ doc, api, detect: async () => NONE, probeApp: async () => ({ running: false }), back: async () => { backs++; } });
    await w.ready;
    assert.equal(doc.getElementById('grant-ai').textContent, 'Allow free AI');
    assert.equal(await w.grant(), 'granted');
    assert.equal(api.calls.filter((c) => c[0] === 'permissions.request').length, 1);
    assert.equal(backs, 1);
    assert.match(doc.getElementById('ai-status').textContent, /Back to YouTube Music/);

    // Opened any other way: stays on the page.
    const api2 = createFakeExt();
    let backs2 = 0;
    const w2 = initLocalAi({ doc: page(), api: api2, detect: async () => MODEL, probeApp: async () => ({ running: false }), back: async () => { backs2++; } });
    await w2.ready;
    await w2.grant();
    assert.equal(backs2, 0);

    // Declined: no return.
    const denied = createFakeExt({ grantOnRequest: false });
    let backs3 = 0;
    const w3 = initLocalAi({ doc: page({ hash: '#local-ai' }), api: denied, detect: async () => MODEL, probeApp: async () => ({ running: false }), back: async () => { backs3++; } });
    await w3.ready;
    assert.equal(await w3.grant(), 'denied');
    assert.equal(backs3, 0);
  });
});

describe('free AI texts: honest per OS and for a blocking Ollama', () => {
  const nav = (navigator) => ({ navigator });
  const UA_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
  const UA_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:140.0) Gecko/20100101 Firefox/140.0';
  const UA_LINUX = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0';

  test('hostOs reads the browser, unknown outside one; only Windows (or unknown) auto-installs', () => {
    assert.equal(hostOs(nav({ userAgent: UA_WIN, platform: 'Win32' })), 'windows');
    assert.equal(hostOs(nav({ userAgent: UA_MAC, platform: 'MacIntel' })), 'mac');
    assert.equal(hostOs(nav({ userAgent: UA_LINUX, platform: 'Linux x86_64' })), 'linux');
    assert.equal(hostOs(nav({ userAgent: UA_WIN, userAgentData: { platform: 'Linux' }, platform: '' })), 'windows', 'any Windows hint wins');
    assert.equal(hostOs(nav({ userAgentData: { platform: 'macOS' } })), 'mac');
    assert.equal(hostOs(nav({ userAgent: 'Node.js/26', platform: 'Win32' })), 'unknown', 'Node is not a browser');
    assert.equal(hostOs({}), 'unknown');
    assert.equal(hostOs(null), 'unknown');
    assert.equal(autoInstalls('windows'), true);
    assert.equal(autoInstalls('unknown'), true);
    assert.equal(autoInstalls('linux'), false);
    assert.equal(autoInstalls('mac'), false);
    assert.equal(installKey('ai.setup.install', 'windows'), 'ai.setup.install');
    assert.equal(installKey('ai.setup.install', 'linux'), 'ai.setup.installManual');
    for (const k of ['ai.setup.installManual', 'welcome.s3.installManual']) {
      for (const dict of [EN, HU]) {
        assert.equal(typeof dict[k], 'string', k);
        assert.doesNotMatch(dict[k], /installs everything|mindent telepít/, 'no auto-install promise off Windows');
      }
    }
  });

  test('panel: "installs everything" only on Windows; macOS / Linux get the one-line install text', () => {
    const base = { provider: 'auto', permission: true, status: NONE, selected: null, setup: 'install', sonara: { running: true } };
    assert.equal(setupMessage({ ...base, os: 'windows' }).text, SETUP_HINT);
    assert.match(SETUP_HINT, /installs everything/);
    assert.equal(setupMessage({ ...base, os: 'linux' }).text, SETUP_HINT_MANUAL);
    assert.equal(setupMessage({ ...base, os: 'mac' }).text, SETUP_HINT_MANUAL);
    assert.match(SETUP_HINT_MANUAL, /one-line install/);
    assert.equal(aiHint({ status: NONE, selected: null, os: 'linux' }).text, SETUP_HINT_MANUAL);
    assert.equal(aiHint({ status: NONE, selected: null, os: 'windows' }).text, SETUP_HINT);
  });

  test('forbidden (403): leads with OLLAMA_ORIGINS, never claims the desktop button lets a running Ollama in', () => {
    const msg = setupMessage({ provider: 'auto', permission: true, status: BLOCKED, selected: null, setup: 'forbidden' });
    assert.equal(msg.error, true);
    for (const dict of [EN, HU]) {
      for (const k of ['ai.setup.forbidden', 'ai.hint.forbidden']) {
        const text = dict[k];
        assert.match(text, /OLLAMA_ORIGINS/, k);
        assert.match(text, /chrome-extension:\/\/\*,moz-extension:\/\/\*/, k);
        assert.ok(text.indexOf('OLLAMA_ORIGINS') < text.search(/SONARA/), `${k}: the manual steps come first`);
        assert.doesNotMatch(text, /lets it in|fixes it|beengedi|megoldja/, k);
      }
      assert.doesNotMatch(dict['welcome.s3.forbiddenA'], /SONARA|fixes it|megoldja/);
    }
    assert.equal(msg.text, EN['ai.setup.forbidden']);
  });
});

describe('welcome page: per-OS install note and the reused tab', () => {
  function page({ hash = '' } = {}) {
    const doc = createFakeDocument();
    for (const [tag, id] of [['button', 'grant-ai'], ['button', 'detect-ai'], ['span', 'ai-status'], ['ul', 'ai-detected'], ['p', 'ai-forbidden'], ['p', 'ai-install'], ['span', 'ai-install-text'], ['a', 'ai-app-link']]) {
      const el = doc.createElement(tag);
      el.id = id;
      doc.body.appendChild(el);
    }
    doc.defaultView = { location: { hash } };
    return doc;
  }

  test('the install note follows the OS', async () => {
    const win = page();
    await initLocalAi({ doc: win, api: createFakeExt(), detect: async () => NONE, probeApp: async () => ({ running: false }), os: 'windows' }).ready;
    assert.equal(win.getElementById('ai-install-text').getAttribute('data-i18n'), 'welcome.s3.install');
    assert.equal(win.getElementById('ai-install-text').textContent, EN['welcome.s3.install']);
    const linux = page();
    await initLocalAi({ doc: linux, api: createFakeExt(), detect: async () => NONE, probeApp: async () => ({ running: false }), os: 'linux' }).ready;
    assert.equal(linux.getElementById('ai-install-text').getAttribute('data-i18n'), 'welcome.s3.installManual');
    assert.equal(linux.getElementById('ai-install-text').textContent, EN['welcome.s3.installManual']);
  });

  test('a tab opened without #local-ai and later moved there by the panel still goes back after Allow free AI', async () => {
    const api = createFakeExt();
    const doc = page();
    let backs = 0;
    const w = initLocalAi({ doc, api, detect: async () => NONE, probeApp: async () => ({ running: false }), back: async () => { backs++; } });
    await w.ready;
    // The background's openWelcome(LOCAL_AI_ANCHOR) reuses this tab: only the fragment changes, no reload.
    doc.defaultView.location.hash = '#local-ai';
    assert.equal(await w.grant(), 'granted');
    assert.equal(backs, 1);
    assert.match(doc.getElementById('ai-status').textContent, /Back to YouTube Music/);

    // An explicit autoReturn: false still wins over the fragment.
    let backs2 = 0;
    const w2 = initLocalAi({ doc: page({ hash: '#local-ai' }), api: createFakeExt(), detect: async () => NONE, probeApp: async () => ({ running: false }), autoReturn: false, back: async () => { backs2++; } });
    await w2.ready;
    await w2.grant();
    assert.equal(backs2, 0);
  });
});
