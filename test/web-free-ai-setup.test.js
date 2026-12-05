// "Set up free AI" on the page (docs/FREE-AI.md 2.7): the view for each job state, the box following a server job
// (start, progress, cancel, re-attach after a reload) and the same button in the welcome guide. Fake DOM, fake API.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { createOnboarding } from '../web/ui/onboarding.js';
import { createFreeAiSetup, createOllamaClient, freeAiView, setupStageText } from '../web/ui/settingsPanel.js';
import { setLanguage } from '../web/i18n/index.js';
import { memoryStorage } from './web-fakes.js';
import { FakeElement, createFakeDocument } from './ytm-helpers.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 2000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(5);
  }
}

const running = (over = {}) => ({ state: 'running', stage: 'check', percent: 1, completed: 0, total: 0, cancellable: true, model: null, error: null, manual: null, test: null, ...over });

describe('freeAiView: one button, one bar, plain words', () => {
  test('idle → the button; ready status → "Free AI is ready ✓" and no button', () => {
    assert.equal(freeAiView(null).button, 'start');
    assert.equal(freeAiView({ state: 'idle' }).busy, false);
    const ready = freeAiView({ state: 'idle' }, { ready: true });
    assert.equal(ready.button, 'hidden');
    assert.equal(ready.result, 'Free AI is ready ✓');
  });

  test('running: stage sentences with sizes, the bar and Cancel only when it can be cancelled', () => {
    assert.equal(setupStageText(running({ stage: 'download-ollama', completed: 350_000_000, total: 1_100_000_000 })), 'Downloading Ollama: 350 MB of 1.1 GB');
    assert.equal(setupStageText(running({ stage: 'verify' })), 'Checking that the download really comes from Ollama…');
    assert.equal(setupStageText(running({ stage: 'install' })), 'Installing Ollama (about a minute)…');
    assert.equal(setupStageText(running({ stage: 'download-model', model: 'qwen2.5:3b', completed: 950_000_000, total: 1_900_000_000 })), 'Downloading the AI model (qwen2.5:3b): 950 MB of 1.9 GB');
    assert.match(setupStageText(running({ stage: 'test' })), /^Testing it with a sample vibe/);
    const v = freeAiView(running({ stage: 'download-model', percent: 62.5, model: 'qwen2.5:3b' }));
    assert.equal(v.busy, true);
    assert.equal(v.button, 'hidden');
    assert.equal(v.percent, 62.5);
    assert.equal(v.showCancel, true);
    assert.equal(freeAiView(running({ stage: 'install', cancellable: false })).showCancel, false);
  });

  test('done, cancelled, error and manual', () => {
    const done = freeAiView({ state: 'done', model: 'qwen2.5:3b', test: { ok: true, ms: 8400, model: 'qwen2.5:3b', label: 'Night drive' } });
    assert.equal(done.kind, 'ok');
    assert.equal(done.result, 'Free AI is ready ✓ Test: planned “Night drive” in 8.4 s with qwen2.5:3b.');
    const c = freeAiView({ state: 'cancelled' });
    assert.equal(c.button, 'continue');
    assert.match(c.result, /Continue setup/);
    const e = freeAiView({ state: 'error', error: { code: 'port-busy', message: 'Something else answers' } });
    assert.equal(e.kind, 'error');
    assert.match(e.result, /another program is using Ollama.s address/);
    assert.match(freeAiView({ state: 'error', error: { code: 'test', message: 'Ollama answered HTTP 500' } }).result, /test plan failed \(Ollama answered HTTP 500\)/);
    const sig = freeAiView({ state: 'manual', manual: { reason: 'signature', platform: 'win32', url: 'https://ollama.com/download', command: null } });
    assert.equal(sig.kind, 'manual');
    assert.match(sig.result, /could not be verified/);
    assert.equal(sig.manual.url, 'https://ollama.com/download');
    const linux = freeAiView({ state: 'manual', manual: { reason: 'not-installed', platform: 'linux', url: 'https://ollama.com/download', command: 'curl -fsSL https://ollama.com/install.sh | sh' } });
    assert.match(linux.result, /command in a terminal/);
    assert.equal(linux.manual.command, 'curl -fsSL https://ollama.com/install.sh | sh');
    assert.match(freeAiView({ state: 'manual', manual: { reason: 'not-installed', platform: 'darwin' } }).result, /open it once/);
  });

  test('the extension is blocked by Ollama: "ready" keeps the button (it repairs it), with words for each platform', () => {
    // Ready but blocked: the extension's hint sends people to this button, so it must be there.
    const v = freeAiView({ state: 'idle' }, { ready: true, extensionBlocked: true, platform: 'win32' });
    assert.equal(v.button, 'start');
    assert.equal(v.kind, 'manual');
    assert.match(v.result, /^Free AI is ready ✓ But Ollama still blocks the SONARA browser extension\. Press Set up free AI/);
    // After a finished job too.
    const d = freeAiView({ state: 'done', model: 'qwen2.5:3b', extension: 'ok' }, { extensionBlocked: true, platform: 'win32' });
    assert.equal(d.button, 'start');
    assert.match(d.result, /restarts Ollama/);
    // The page's newer look wins: repaired since → no button.
    assert.equal(freeAiView({ state: 'done', extension: 'blocked' }, { extensionBlocked: false, platform: 'win32' }).button, 'hidden');
    // No look yet: the job's own result counts.
    assert.equal(freeAiView({ state: 'done', extension: 'blocked' }).button, 'start');
    // macOS / Linux: SONARA cannot make it last there, so the words say how.
    const mac = freeAiView({ state: 'idle' }, { ready: true, extensionBlocked: true, platform: 'darwin' });
    assert.match(mac.result, /OLLAMA_ORIGINS to chrome-extension:\/\/\*,moz-extension:\/\/\*/);
    // Not blocked: as before.
    assert.equal(freeAiView({ state: 'idle' }, { ready: true, extensionBlocked: false }).button, 'hidden');
    assert.equal(setupStageText(running({ stage: 'restart' })), 'Restarting Ollama so the browser extension can use it…');
    assert.match(freeAiView({ state: 'error', error: { code: 'restart', message: 'x' } }).result, /could not be restarted\. Quit it from the tray/);
  });

  test('Hungarian', () => {
    setLanguage('hu');
    try {
      assert.equal(freeAiView(null).button, 'start');
      assert.equal(freeAiView({ state: 'idle' }, { ready: true }).result, 'Az ingyenes AI készen áll ✓');
      assert.match(setupStageText(running({ stage: 'install' })), /Az Ollama telepítése/);
      assert.match(freeAiView({ state: 'idle' }, { ready: true, extensionBlocked: true, platform: 'win32' }).result, /letiltja a SONARA böngészőbővítményt/);
      assert.match(setupStageText(running({ stage: 'restart' })), /újraindítása/);
    } finally { setLanguage('en'); }
  });
});

describe('the box follows the server job', () => {
  let saved;
  beforeEach(() => {
    saved = { document: globalThis.document, Node: globalThis.Node };
    globalThis.document = createFakeDocument();
    globalThis.Node = FakeElement;
    FakeElement.prototype.showModal ??= function showModal() { this.open = true; };
    FakeElement.prototype.close ??= function close() { this.open = false; };
  });
  afterEach(() => {
    globalThis.document = saved.document;
    globalThis.Node = saved.Node;
  });

  /** A fake server job: setup() starts it, tick() advances it. */
  function fakeApi() {
    const api = { job: { state: 'idle' }, calls: [] };
    api.setup = async () => { api.calls.push('setup'); if (api.job.state !== 'running') api.job = running(); return { setup: api.job }; };
    api.setupState = async () => { api.calls.push('state'); return { setup: api.job }; };
    api.cancelSetup = async () => { api.calls.push('cancel'); api.job = { ...api.job, state: 'cancelled', cancellable: false }; return { ok: true, setup: api.job }; };
    return api;
  }
  const button = (box) => box.el.querySelector('.free-ai-btn');
  const text = (box) => box.el.textContent;

  test('the box shows the repair button once the page learns the extension is blocked', () => {
    const box = createFreeAiSetup({ api: { setupState: async () => ({ setup: { state: 'idle' } }) } });
    box.setReady(true);
    const btn = box.el.querySelector('.free-ai-btn');
    assert.equal(btn.hidden, true);
    box.setExtension({ running: true, extensionAccess: 'blocked', platform: 'win32' });
    assert.equal(btn.hidden, false);
    box.setExtension({ running: true, extensionAccess: 'ok', platform: 'win32' });
    assert.equal(btn.hidden, true);
    box.setExtension(null);
    assert.equal(btn.hidden, true);
    box.stop();
  });

  test('click → progress → ready; onDone runs once', async () => {
    const api = fakeApi();
    const done = [];
    const box = createFreeAiSetup({ api, pollMs: 10, onDone: (job) => done.push(job.state) });
    assert.equal(button(box).hidden, false);
    assert.match(text(box), /Set up free AI/);
    button(box).dispatchEvent(new Event('click'));
    await waitFor(() => api.calls.includes('setup'));
    await sleep(5);
    assert.equal(button(box).hidden, true);
    assert.match(text(box), /Checking this computer/);
    api.job = running({ stage: 'download-model', model: 'qwen2.5:3b', percent: 55, completed: 1e9, total: 1.9e9 });
    await waitFor(() => /Downloading the AI model \(qwen2\.5:3b\): 1\.0 GB of 1\.9 GB 55%/.test(text(box)));
    const bar = box.el.querySelector('.free-ai-progress');
    assert.equal(bar.getAttribute('aria-valuenow'), '55');
    api.job = { state: 'done', stage: 'ready', percent: 100, model: 'qwen2.5:3b', test: { ok: true, ms: 3000, model: 'qwen2.5:3b', label: 'Warm build' } };
    await waitFor(() => done.length === 1);
    assert.deepEqual(done, ['done']);
    assert.match(text(box), /Free AI is ready ✓/);
    const n = api.calls.length;
    await sleep(40);
    assert.equal(api.calls.length, n, 'stops polling once the job ended');
    box.stop();
  });

  test('a reloaded page re-attaches to a running job; Cancel cancels it', async () => {
    const api = fakeApi();
    api.job = running({ stage: 'download-ollama', percent: 12, completed: 100e6, total: 1.1e9 });
    const box = createFreeAiSetup({ api, pollMs: 10 });
    await box.attach();
    assert.equal(api.calls.includes('setup'), false, 're-attaching never starts a job');
    assert.match(text(box), /Downloading Ollama: 100 MB of 1\.1 GB/);
    const cancel = box.el.querySelectorAll('button').find((b) => b !== button(box));
    assert.equal(cancel.hidden, false);
    cancel.dispatchEvent(new Event('click'));
    await waitFor(() => /Setup cancelled/.test(text(box)));
    assert.equal(button(box).hidden, false);
    assert.match(button(box).textContent, /Continue setup/);
    box.stop();
  });

  test('the welcome guide offers the same button and re-attaches on its AI step', async () => {
    const api = fakeApi();
    api.job = running({ stage: 'install', cancellable: false, percent: 38 });
    const w = createOnboarding({
      storage: memoryStorage(),
      services: { ollama: api, health: async () => ({ musicDir: null, tracks: 0 }), hostInfo: async () => ({}), getSource: () => 'local' },
    });
    w.open({ step: 1 });
    await waitFor(() => /Installing Ollama/.test(w.el.textContent));
    assert.equal(api.calls.includes('setup'), false);
    assert.ok(w.el.querySelector('.free-ai-btn'));
    w.close();
  });

  test('the client calls the host-only setup routes with the host token', async () => {
    const calls = [];
    const client = createOllamaClient(async () => ({ token: 'tok' }), async (p, init) => { calls.push([init.method, p, init.headers.Authorization]); return new Response('{"setup":{"state":"idle"}}'); });
    await client.setup();
    await client.setupState();
    await client.cancelSetup();
    assert.deepEqual(calls, [['POST', '/api/ai/setup', 'Bearer tok'], ['GET', '/api/ai/setup', 'Bearer tok'], ['POST', '/api/ai/setup/cancel', 'Bearer tok']]);
  });

  test('Settings keeps the separate controls under a collapsed "Advanced"', () => {
    const src = readFileSync(new URL('../web/ui/settingsPanel.js', import.meta.url), 'utf8');
    assert.ok(src.includes("h('details.ai-advanced'"));
    assert.ok(!/details\.ai-advanced', \{ open/.test(src));
    const en = readFileSync(new URL('../web/i18n/en.js', import.meta.url), 'utf8');
    const hu = readFileSync(new URL('../web/i18n/hu.js', import.meta.url), 'utf8');
    assert.ok(en.includes("'ai.free.button': 'Set up free AI'"));
    assert.ok(hu.includes("'ai.free.button': 'Ingyenes AI beállítása'"));
  });
});
