// SONARA for YouTube Music: local AI planner in the MAIN world (extension-ytm/src/ai/planner.js), the shared message
// validator (ai/messages.js), the panel's "AI planner" block (ui/aiSection.js) and the storage client / bridge relay.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  createLocalPlanner, acceptSpec, shouldUseLocal, aiErrorText, DEFAULT_TEST_TEXT,
} from '../extension-ytm/src/ai/planner.js';
import { cleanLlmRequest, LLM_MESSAGE_TYPE, LOCAL_AI_ORIGINS, MAX_LLM_TEXT } from '../extension-ytm/src/ai/messages.js';
import {
  createAiSection, backendLine, modelOptions, parseModelValue, modelValue, aiHint, FORBIDDEN_HINT, SETUP_HINT, PROVIDER_OPTIONS,
  setupMessage, aiReady,
} from '../extension-ytm/src/ui/aiSection.js';
import { createBuilder } from '../extension-ytm/src/ui/h.js';
import { createStorageClient, MSG } from '../extension-ytm/src/storage/client.js';
import { createBridge } from '../extension-ytm/src/storage/bridge.js';
import { matchesSpecShape, normalizeSpec } from '../src/ai/journeySpec.js';
import { createFakeDocument as baseFakeDocument, createFakeExt, createFakeWindow, flush, FakeElement } from './ytm-helpers.js';

// h() nests children by nodeType and the launcher draws SVG: give the shared fake DOM both (this process only).
Object.defineProperty(FakeElement.prototype, 'nodeType', { get() { return this.tagName === '#TEXT' ? 3 : 1; } });
function createFakeDocument() {
  const doc = baseFakeDocument();
  doc.createElementNS = (_ns, tag) => doc.createElement(tag);
  return doc;
}

/** True when el or an ancestor up to root is hidden. */
function isHidden(el, root) {
  for (let n = el; n; n = n.parentNode) {
    if (n.hidden) return true;
    if (n === root) break;
  }
  return false;
}

const VALID = {
  label: 'Sunset to midnight',
  segments: [
    { share: 0.4, genres: ['deep house'], energyStart: 0.35, energyEnd: 0.55, bpmMin: 118, bpmMax: 123 },
    { share: 0.6, genres: ['melodic techno'], energyStart: 0.55, energyEnd: 0.85, bpmMin: 122, bpmMax: 126 },
  ],
  familiarity: 0.5,
  searchQueries: ['Bicep Glue', 'afro house vocal'],
};

function fakeRequest(reply) {
  const calls = [];
  const fn = async (msg, opts) => {
    calls.push({ msg, opts });
    return typeof reply === 'function' ? reply(msg, calls.length) : reply;
  };
  fn.calls = calls;
  return fn;
}

function planner(reply, ai = { provider: 'auto', backend: 'auto', model: null }) {
  const request = fakeRequest(reply);
  const logs = [];
  const statuses = [];
  const p = createLocalPlanner({ request, getSettings: () => ai, log: (l, m) => logs.push([l, m]), onStatus: (s) => statuses.push(s) });
  return { p, request, logs, statuses };
}

describe('ytm local AI: validation (same rule as the server)', () => {
  test('acceptSpec = matchesSpecShape then normalizeSpec', () => {
    assert.deepEqual(acceptSpec(VALID), normalizeSpec(VALID));
    const cases = [
      null, [], 'x', 42, {}, { ...VALID, label: 3 }, { ...VALID, familiarity: '0.5' }, { ...VALID, searchQueries: [1] },
      { ...VALID, segments: [{ ...VALID.segments[0], bpmMin: '120' }] }, { ...VALID, segments: 'nope' },
      { ...VALID, segments: [{ ...VALID.segments[0], genres: [null] }] },
      // passes the shape but nothing usable remains → null
      { ...VALID, segments: [{ share: 1, genres: [], energyStart: 0.5, energyEnd: 0.5, bpmMin: 120, bpmMax: 124 }] },
    ];
    for (const c of cases) assert.equal(acceptSpec(c), null, JSON.stringify(c));
    // extra keys are fine (zod strips them)
    assert.ok(acceptSpec({ ...VALID, extra: true }));
    for (const c of [VALID, ...cases]) {
      assert.equal(acceptSpec(c) !== null, matchesSpecShape(c) && normalizeSpec(c) !== null);
    }
  });

  test('routing: builtin never, local always, auto only for described vibes', () => {
    assert.equal(shouldUseLocal('builtin', 'dark techno'), false);
    assert.equal(shouldUseLocal('local', ''), true);
    assert.equal(shouldUseLocal('local', undefined), true);
    assert.equal(shouldUseLocal('auto', 'dark techno'), true);
    assert.equal(shouldUseLocal('auto', '   '), false);
    assert.equal(shouldUseLocal('auto', undefined), false);
    assert.equal(shouldUseLocal('weird', 'x'), false);
  });
});

describe('ytm local AI: planner', () => {
  test('auto + described vibe: asks the background and returns the normalized spec', async () => {
    const { p, request, logs, statuses } = planner({ ok: true, raw: VALID, backend: 'ollama', model: 'qwen3:8b', ms: 8400 });
    const spec = await p.planJourney({ moodId: 'custom', text: 'sunset into melodic techno' });
    assert.deepEqual(spec, normalizeSpec(VALID));
    assert.deepEqual(request.calls[0].msg, { op: 'plan', backend: 'auto', model: null, moodId: 'custom', text: 'sunset into melodic techno' });
    assert.equal(statuses[0], 'Asking your local AI to plan the set…');
    assert.equal(statuses.at(-1), null, 'status cleared');
    assert.equal(p.lastPlan.ok, true);
    assert.equal(p.lastPlan.model, 'qwen3:8b');
    assert.equal(p.lastPlan.label, 'Sunset to midnight');
    assert.ok(logs.some(([l, m]) => l === 'info' && /qwen3:8b/.test(m) && /8\.4 s/.test(m)));
    assert.ok(!logs.some(([, m]) => /sunset into/.test(m)), 'never logs the prompt text');
  });

  test('auto + preset (no text): no request, null (built-in shapes stay instant)', async () => {
    const { p, request } = planner({ ok: true, raw: VALID });
    assert.equal(await p.planJourney({ moodId: 'techno' }), null);
    assert.equal(request.calls.length, 0);
  });

  test('local: presets are planned too; builtin: never asks', async () => {
    const local = planner({ ok: true, raw: VALID, backend: 'lmstudio', model: 'm' }, { provider: 'local', backend: 'lmstudio', model: 'm' });
    assert.ok(await local.p.planJourney({ moodId: 'techno' }));
    assert.deepEqual(local.request.calls[0].msg, { op: 'plan', backend: 'lmstudio', model: 'm', moodId: 'techno', text: '' });
    const off = planner({ ok: true, raw: VALID }, { provider: 'builtin', backend: 'auto', model: null });
    assert.equal(await off.p.planJourney({ moodId: 'custom', text: 'x' }), null);
    assert.equal(off.request.calls.length, 0);
  });

  test('every failure is null (fallback), recorded in lastPlan and logged without the prompt', async () => {
    const failures = [
      { ok: false, code: 'forbidden', error: 'Ollama refused', backend: 'ollama' },
      { ok: false, code: 'no-permission', error: 'x' },
      { ok: false, code: 'timeout', backend: 'ollama' },
      { ok: true, raw: { label: 'no segments' }, backend: 'ollama', model: 'm' },
      { ok: true, raw: { ...VALID, segments: [{ ...VALID.segments[0], energyStart: 'high' }] } },
      undefined,
      'garbage',
    ];
    for (const reply of failures) {
      const { p, logs } = planner(reply);
      assert.equal(await p.planJourney({ moodId: 'custom', text: 'secret words' }), null, JSON.stringify(reply));
      assert.equal(p.lastPlan.ok, false);
      assert.ok(logs.some(([l]) => l === 'warn'));
      assert.ok(!logs.some(([, m]) => /secret words/.test(m)));
    }
    const thrower = createLocalPlanner({ request: async () => { throw new Error('bridge gone'); }, getSettings: () => ({ provider: 'local' }) });
    assert.equal(await thrower.planJourney({ moodId: 'club' }), null);
    assert.equal(thrower.lastPlan.code, 'no-bridge');
  });

  test('test(): always asks (even for builtin), default text, plain-language result', async () => {
    const { p, request } = planner({ ok: true, raw: VALID, backend: 'ollama', model: 'qwen3:8b', ms: 1200 }, { provider: 'builtin', backend: 'auto', model: null });
    const r = await p.test();
    assert.equal(r.ok, true);
    assert.equal(r.spec.label, 'Sunset to midnight');
    assert.equal(request.calls[0].msg.text, DEFAULT_TEST_TEXT);
    const bad = planner({ ok: false, code: 'forbidden', backend: 'ollama' });
    const rb = await bad.p.test('dark techno');
    assert.equal(rb.ok, false);
    assert.match(rb.error, /OLLAMA_ORIGINS/);
    assert.equal(bad.request.calls[0].msg.text, 'dark techno');
  });

  test('detect() and openSetup() pass through, mapping failures to text', async () => {
    const status = { ollama: { running: true, url: 'http://127.0.0.1:11434', models: [{ id: 'qwen3:8b', label: 'qwen3:8b (8.2B)' }] }, lmstudio: { running: false, url: 'x', models: [], error: 'not running' } };
    const ok = planner({ ok: true, status, selected: { backend: 'ollama', model: 'qwen3:8b' }, sonara: { running: true, extra: 'x' } });
    const r = await ok.p.detect({ refresh: true });
    assert.deepEqual(r, { ok: true, status, selected: { backend: 'ollama', model: 'qwen3:8b' }, sonara: { running: true } });
    const old = planner({ ok: true, status, selected: null });
    assert.equal((await old.p.detect()).sonara, null, 'an older background without the app probe');
    assert.deepEqual(ok.request.calls[0].msg, { op: 'detect', refresh: true });
    const noPerm = planner({ ok: false, code: 'no-permission' });
    const r2 = await noPerm.p.detect();
    assert.equal(r2.code, 'no-permission');
    assert.match(r2.error, /Use free AI/);
    const setup = planner({ ok: true });
    assert.deepEqual(await setup.p.openSetup(), { ok: true });
    assert.deepEqual(setup.request.calls[0].msg, { op: 'open-setup' });
  });

  test('aiErrorText covers every code with plain text', () => {
    for (const c of ['no-permission', 'forbidden', 'not-running', 'unreachable', 'timeout', 'bad-json', 'invalid', 'http', 'no-bridge', 'other']) {
      assert.ok(aiErrorText(c, { backend: 'ollama' }).length > 10, c);
    }
    assert.match(aiErrorText('forbidden'), /chrome-extension:\/\/\*,moz-extension:\/\/\*/);
  });

  test('createLocalPlanner needs request and getSettings', () => {
    assert.throws(() => createLocalPlanner({ getSettings: () => ({}) }), /request/);
    assert.throws(() => createLocalPlanner({ request: async () => ({}) }), /getSettings/);
  });
});

describe('ytm local AI: request validation (bridge and background)', () => {
  test('cleanLlmRequest accepts only the three ops, bounded', () => {
    assert.deepEqual(cleanLlmRequest({ op: 'detect' }), { op: 'detect', refresh: false });
    assert.deepEqual(cleanLlmRequest({ op: 'detect', refresh: true, url: 'http://evil' }), { op: 'detect', refresh: true });
    assert.deepEqual(cleanLlmRequest({ op: 'open-setup', url: 'x' }), { op: 'open-setup' });
    assert.deepEqual(cleanLlmRequest({ op: 'plan', backend: 'ollama', model: ' qwen3:8b ', moodId: 'techno', text: ' dark ', url: 'http://evil.example' }),
      { op: 'plan', backend: 'ollama', model: 'qwen3:8b', moodId: 'techno', text: 'dark' });
    assert.deepEqual(cleanLlmRequest({ op: 'plan' }), { op: 'plan', backend: 'auto', model: null, moodId: 'custom', text: '' });
    assert.equal(cleanLlmRequest({ op: 'plan', text: 'x'.repeat(5000) }).text.length, MAX_LLM_TEXT);
    assert.equal(cleanLlmRequest({ op: 'plan', moodId: '<script>' }).moodId, 'custom');
    for (const bad of [null, [], 'x', {}, { op: 'fetch' }, { op: 'plan', backend: 'openai' }, { op: 'plan', model: 3 },
      { op: 'plan', model: 'm'.repeat(201) }, { op: 'plan', text: {} }]) {
      assert.equal(cleanLlmRequest(bad), null, JSON.stringify(bad));
    }
    assert.equal(LLM_MESSAGE_TYPE, 'sonara-llm');
    assert.deepEqual([...LOCAL_AI_ORIGINS], ['http://127.0.0.1/*', 'http://localhost/*']);
  });

  test('MAIN world → bridge → runtime.sendMessage round trip (and refusals)', async () => {
    const win = createFakeWindow();
    const ext = createFakeExt();
    const seen = [];
    ext.runtime.onMessage.addListener((msg) => {
      seen.push(msg);
      return Promise.resolve({ ok: true, status: { ollama: { running: false } } });
    });
    const bridge = createBridge({ win, ext });
    bridge.start();
    const client = createStorageClient({ win });
    await client.ready();
    const r = await client.llm({ op: 'detect', refresh: true, extra: 'dropped' });
    assert.equal(r.ok, true);
    assert.deepEqual(seen, [{ type: 'sonara-llm', op: 'detect', refresh: true }]);
    const refused = await client.llm({ op: 'steal-cookies' });
    assert.deepEqual(refused.code, 'bad-request');
    assert.equal(seen.length, 1, 'refused requests never reach the background');

    // no background answer → plain failure, not a hang
    ext.runtime.onMessage.listeners.length = 0;
    const none = await client.llm({ op: 'detect' });
    assert.equal(none.ok, false);
    assert.equal(none.code, 'no-background');

    // a forged request without the bridge secret is ignored
    win.postMessage({ sonara: 1, secret: 'f'.repeat(32), kind: 'cmd', id: 'x', type: MSG.LLM, payload: { op: 'detect' } }, '*');
    await flush();
    assert.equal(seen.length, 1);
    bridge.stop();
    client.dispose();
  });

  test('client.llm never rejects: no bridge → no-bridge; timeout → timeout', async () => {
    const lonely = createStorageClient({ win: createFakeWindow(), timeoutMs: 30 });
    const r = await lonely.llm({ op: 'detect' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'no-bridge');

    const win = createFakeWindow();
    const ext = createFakeExt();
    ext.runtime.onMessage.addListener(() => new Promise(() => {})); // never answers
    createBridge({ win, ext }).start();
    const client = createStorageClient({ win });
    await client.ready();
    const t = await client.llm({ op: 'plan', text: 'x' }, { timeoutMs: 40 });
    assert.equal(t.code, 'timeout');
  });
});

describe('ytm local AI: panel block', () => {
  const status = {
    ollama: { running: true, url: 'http://127.0.0.1:11434', models: [{ id: 'qwen3:8b', label: 'qwen3:8b (8.2B)' }, { id: 'llama3.1:8b', label: 'llama3.1:8b (8B)' }] },
    lmstudio: { running: false, url: 'http://127.0.0.1:1234', models: [], error: 'not running' },
  };

  test('embedding models are never offered as planner models nor shown as the headline model', () => {
    const withEmbed = {
      ollama: { running: true, url: 'http://127.0.0.1:11434', models: [{ id: 'nomic-embed-text:latest', label: 'nomic-embed-text:latest (137M)' }, { id: 'qwen3:8b', label: 'qwen3:8b (8.2B)' }, { id: 'mxbai-embedding', label: 'mxbai-embedding' }] },
      lmstudio: { running: true, url: 'http://127.0.0.1:1234', models: [{ id: 'text-embedding-nomic', label: 'text-embedding-nomic' }] },
    };
    assert.deepEqual(modelOptions(withEmbed).map((o) => o.value), ['', 'ollama|qwen3:8b']);
    assert.equal(backendLine('ollama', withEmbed.ollama), 'Ollama: running, qwen3:8b (8.2B)');
    assert.equal(backendLine('lmstudio', withEmbed.lmstudio), 'LM Studio: running, no chat model (only embedding models)');
  });

  test('pure helpers: lines, options, values, hints', () => {
    assert.equal(backendLine('ollama', status.ollama), 'Ollama: running, qwen3:8b (8.2B) + 1 more');
    assert.equal(backendLine('lmstudio', status.lmstudio), 'LM Studio: not running');
    assert.equal(backendLine('ollama', { running: false, error: 'forbidden (403)' }), 'Ollama: blocked the extension (403)');
    assert.equal(backendLine('lmstudio', { running: true, models: [] }), 'LM Studio: running, no model downloaded');
    assert.equal(backendLine('ollama', null), 'Ollama: not checked');
    assert.deepEqual(modelOptions(status).map((o) => o.value), ['', 'ollama|qwen3:8b', 'ollama|llama3.1:8b']);
    assert.deepEqual(parseModelValue('ollama|qwen3:8b'), { backend: 'ollama', model: 'qwen3:8b' });
    assert.deepEqual(parseModelValue('lmstudio|org/model|v2'), { backend: 'lmstudio', model: 'org/model|v2' });
    assert.deepEqual(parseModelValue(''), { backend: 'auto', model: null });
    assert.deepEqual(parseModelValue('evil|x'), { backend: 'auto', model: null });
    assert.equal(modelValue({ backend: 'ollama', model: 'qwen3:8b' }), 'ollama|qwen3:8b');
    assert.equal(modelValue({ backend: 'auto', model: 'qwen3:8b' }), '');
    assert.match(aiHint({ test: { ok: true, label: 'Night drive', ms: 8400, model: 'qwen3:8b', backend: 'ollama' } }).text, /Planned "Night drive" in 8\.4 s with qwen3:8b \(Ollama\)/);
    assert.equal(aiHint({ test: { ok: false, code: 'forbidden' } }).text, FORBIDDEN_HINT);
    assert.equal(aiHint({ status: { ollama: { running: false, error: 'forbidden (403)' } } }).error, true);
    assert.match(aiHint({ permission: false }).text, /127\.0\.0\.1/);
    assert.equal(aiHint({ status: { ollama: { running: false }, lmstudio: { running: false } }, selected: null }).text, SETUP_HINT);
    assert.match(SETUP_HINT, /Set up free AI/);
    assert.match(FORBIDDEN_HINT, /OLLAMA_ORIGINS/);
    assert.match(FORBIDDEN_HINT, /Set up free AI/);
  });

  test('renders provider, one "Use free AI" button until a model is there, then models and Test; dispatches', () => {
    const doc = createFakeDocument();
    const sent = [];
    const sec = createAiSection(createBuilder(doc), { dispatch: (c, a) => sent.push([c, a]) });
    assert.deepEqual(sec.provider.children.map((o) => o.value), PROVIDER_OPTIONS.map((o) => o.value));
    const buttons = () => [...sec.el.querySelectorAll('button')].filter((x) => !isHidden(x, sec.el));

    // Nothing allowed yet: exactly one button, "Use free AI", and one sentence.
    sec.update({ ai: { provider: 'auto', backend: 'auto', model: null, permission: false } });
    assert.deepEqual(buttons().map((x) => x.textContent), ['Use free AI']);
    assert.equal(sec.useBtn.hidden, false);
    assert.equal(sec.modelRow.hidden, true);
    assert.match(sec.setupText.textContent, /127\.0\.0\.1/);
    assert.equal(sec.link.hidden, true);
    sec.useBtn.click();
    assert.deepEqual(sent.at(-1), ['useFreeAi', {}]);

    // Checking: the button is busy.
    sec.update({ ai: { provider: 'auto', backend: 'auto', model: null, setup: 'checking' } });
    assert.equal(sec.useBtn.disabled, true);
    assert.equal(sec.useBtn.textContent, 'Setting up…');
    assert.match(sec.setupText.textContent, /Looking for the free AI/);

    // The permission tab is open.
    sec.update({ ai: { provider: 'auto', backend: 'auto', model: null, permission: false, setup: 'permission' } });
    assert.equal(sec.useBtn.disabled, false);
    assert.match(sec.setupText.textContent, /Allow free AI/);

    // No Ollama: one sentence about the desktop app, linked to the app when it answers, else the docs.
    const none = { ollama: { running: false, error: 'not running' }, lmstudio: { running: false } };
    sec.update({ ai: { provider: 'auto', backend: 'auto', model: null, permission: true, status: none, selected: null, setup: 'install', sonara: { running: true } } });
    assert.match(sec.setupText.textContent, /SONARA desktop app \(Settings → "Set up free AI"\) installs everything/);
    assert.equal(sec.link.hidden, false);
    assert.equal(sec.link.getAttribute('href'), 'http://localhost:4870/');
    assert.equal(sec.link.getAttribute('target'), '_blank');
    assert.match(sec.link.getAttribute('rel'), /noopener/);
    assert.equal(sec.link.textContent, 'Open SONARA (localhost:4870)');
    assert.equal(sec.modelRow.hidden, true);
    assert.deepEqual(buttons().map((x) => x.textContent), ['Use free AI']);
    sec.update({ ai: { provider: 'auto', backend: 'auto', model: null, permission: true, status: none, selected: null, setup: 'install', sonara: { running: false } } });
    assert.equal(sec.link.getAttribute('href'), 'https://csabika-dev.github.io/SONARA-AI-DJ/docs/');
    assert.equal(sec.link.textContent, 'Get the SONARA desktop app');

    // Ollama 403.
    const blocked = { ollama: { running: false, error: 'forbidden (403)' }, lmstudio: { running: false } };
    sec.update({ ai: { provider: 'auto', permission: true, status: blocked, selected: null, setup: 'forbidden' } });
    assert.match(sec.setupText.textContent, /blocks the extension/);
    assert.equal(sec.setupText.classList.contains('error'), true);

    // A model is there: the button goes away; lines, model choice and Test show.
    sec.update({ ai: { provider: 'auto', backend: 'ollama', model: 'qwen3:8b', permission: true, status, selected: { backend: 'ollama', model: 'qwen3:8b' }, setup: 'ready' } });
    assert.equal(sec.useBtn.hidden, true);
    assert.equal(sec.setupText.hidden, true);
    assert.equal(sec.modelRow.hidden, false);
    assert.equal(sec.lines.ollama.textContent, 'Ollama: running, qwen3:8b (8.2B) + 1 more');
    assert.equal(sec.lines.lmstudio.textContent, 'LM Studio: not running');
    assert.equal(sec.model.value, 'ollama|qwen3:8b');
    assert.equal(sec.model.children.length, 3);

    sec.model.value = 'ollama|llama3.1:8b';
    sec.model.dispatchEvent(new Event('change'));
    assert.deepEqual(sent.at(-1), ['setAi', { backend: 'ollama', model: 'llama3.1:8b' }]);
    sec.provider.value = 'local';
    sec.provider.dispatchEvent(new Event('change'));
    assert.deepEqual(sent.at(-1), ['setAi', { provider: 'local' }]);
    sec.testBtn.click();
    assert.deepEqual(sent.at(-1), ['testAi', {}]);

    sec.update({ ai: { provider: 'auto', backend: 'lmstudio', model: 'gone-model', permission: true, status, selected: { backend: 'ollama', model: 'qwen3:8b' }, testing: true } });
    assert.ok(sec.model.children.some((o) => /not detected/.test(o.textContent)), 'saved model kept visible');
    assert.equal(sec.testBtn.disabled, true);
    assert.equal(sec.testBtn.textContent, 'Testing…');
    assert.match(sec.hint.textContent, /Testing/);

    sec.update({ ai: { provider: 'builtin' } });
    assert.equal(sec.el.children.at(-1).hidden, true, 'local block hidden for Built-in');
  });

  test('setupMessage and aiReady (pure)', () => {
    assert.equal(aiReady({ permission: true, selected: { backend: 'ollama', model: 'q' } }), true);
    assert.equal(aiReady({ permission: false, selected: { backend: 'ollama', model: 'q' } }), false);
    assert.equal(aiReady({ permission: true, selected: null }), false);
    assert.match(setupMessage({}).text, /no API key/);
    assert.equal(setupMessage({ permission: true, selected: { backend: 'ollama', model: 'q' } }).text, '');
    assert.equal(setupMessage({ setup: 'permission', permission: false, openFailed: true }).error, true);
    assert.equal(setupMessage({ setup: 'error', error: 'The SONARA extension did not answer.' }).text, 'The SONARA extension did not answer.');
    const blocked = setupMessage({ permission: true, status: { ollama: { running: false, error: 'forbidden (403)' } } });
    assert.equal(blocked.error, true);
    assert.equal(blocked.link.href, 'https://csabika-dev.github.io/SONARA-AI-DJ/docs/');
    assert.equal(setupMessage({ permission: true, status: { ollama: { running: true, models: [] } }, sonara: { running: true } }).link.href, 'http://localhost:4870/');
  });

  // The full panel (Mix tab contains this block) is covered in ytm-ui-panel.test.js.
});
