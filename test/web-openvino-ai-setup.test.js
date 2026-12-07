// "Run the free AI on this laptop's graphics" on the page (web/ui/openvinoAiSetup.js, docs/FREE-AI.md 2.8): the view
// for each state, the box following the server job, the remix-engine-first path, the NPU driver hint, and the
// OpenVINO entries in the AI planner's lists. Fake DOM, fake API.

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  createOpenvinoAiSetup, createOpenvinoClient, driverHint, measuredText, ovBackendLine, ovSetupView, ovStageText,
} from '../web/ui/openvinoAiSetup.js';
import { aiSummary, modelOptions, modelValue, parseModelValue } from '../web/ui/settingsPanel.js';
import { setLanguage } from '../web/i18n/index.js';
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

const NPU = { name: 'Intel AI Boost', driver: '32.0.100.3159', minDriver: '32.0.100.4841', driverOutdated: true };
const info = (over = {}) => ({
  platform: 'win32',
  devices: { igpu: { name: 'Intel Arc 140T GPU (16GB)' }, npu: NPU },
  supported: true,
  preferred: true,
  reason: null,
  engine: { available: true, installed: true, settingUp: false },
  device: null,
  measured: null,
  model: { id: 'qwen2.5-1.5b-instruct-int4-ov', name: 'Qwen2.5 1.5B Instruct', license: 'Apache-2.0', bytes: 920_123_013, installed: false },
  setup: { state: 'idle' },
  ...over,
});
const running = (over = {}) => ({ state: 'running', stage: 'check', percent: 1, completed: 0, total: 0, cancellable: true, error: null, test: null, ...over });
const MEASURED = { igpu: { ok: true, tokPerS: 52.5, ttftMs: 3987 }, npu: { ok: true, tokPerS: 5.32, ttftMs: 3726 } };

describe('ovSetupView', () => {
  test('hidden without Intel graphics or an NPU; a note for devices SONARA cannot use yet', () => {
    assert.equal(ovSetupView(null).hidden, true);
    assert.equal(ovSetupView(info({ devices: { igpu: null, npu: null } })).hidden, true);
    const amd = ovSetupView(info({ supported: false, reason: 'vendor', devices: { igpu: null, npu: { name: 'AMD IPU Device' } } }));
    assert.equal(amd.hidden, false);
    assert.equal(amd.button, 'hidden');
    assert.match(amd.result, /only use Intel graphics and Intel NPUs/);
  });

  test('idle: the button, with the devices, model, size and license in the lead; the driver hint', () => {
    const v = ovSetupView(info());
    assert.equal(v.button, 'start');
    assert.match(v.lead, /Intel graphics \(Intel Arc 140T GPU \(16GB\)\) and an NPU \(Intel AI Boost\)/);
    assert.match(v.lead, /Qwen2\.5 1\.5B Instruct, 0\.9 GB, Apache-2\.0 license/);
    assert.match(v.hint, /NPU driver \(32\.0\.100\.3159\) is older than Intel recommends \(32\.0\.100\.4841\)/);
    assert.match(v.hint, /does not install drivers/);
    assert.equal(driverHint({ npu: { ...NPU, driverOutdated: false } }), '');
    assert.equal(ovSetupView(info({ devices: { igpu: { name: 'Intel Arc 140T GPU' }, npu: null } })).hint, '');
    assert.match(ovSetupView(info({ preferred: false, devices: { igpu: { name: 'Intel Arc' } } })).hint, /NVIDIA/);
  });

  test('running: stage lines with sizes, the bar and Cancel', () => {
    assert.equal(ovStageText(running({ stage: 'download', completed: 450_000_000, total: 920_000_000 })), 'Downloading the model: 450 MB of 920 MB');
    assert.match(ovStageText(running({ stage: 'measure' })), /Measuring the graphics and the NPU/);
    assert.equal(ovStageText(null), 'Checking the graphics, the NPU and the remix engine…');
    const v = ovSetupView(info(), running({ stage: 'download', percent: 40 }));
    assert.equal(v.busy, true);
    assert.equal(v.percent, 40);
    assert.equal(v.showCancel, true);
    assert.equal(v.button, 'hidden');
  });

  test('no remix engine: the button sets it up first; Remix Studio off: no button', () => {
    const v = ovSetupView(info({ engine: { available: true, installed: false } }));
    assert.equal(v.button, 'engine');
    assert.match(v.result, /remix engine’s Python/);
    assert.equal(ovSetupView(info(), { state: 'needs-engine', error: { code: 'needs-engine' } }).button, 'engine');
    const off = ovSetupView(info({ engine: { available: false, installed: false } }));
    assert.equal(off.button, 'hidden');
    assert.match(off.result, /Remix Studio is switched off/);
    const eng = ovSetupView(info({ engine: { available: true, installed: false } }), { state: 'idle' }, { engine: { state: 'running', percent: 30 } });
    assert.equal(eng.busy, true);
    assert.equal(eng.percent, 30);
    assert.match(eng.stage, /Setting up the remix engine/);
  });

  test('done with the device and the measurements; errors with a reason; cancelled', () => {
    const done = ovSetupView(info(), { state: 'done', device: 'igpu', measured: MEASURED, test: { ok: true, device: 'igpu', ms: 6100, label: 'Night drive', ttftMs: 420, tokPerS: 19.25 } });
    assert.equal(done.kind, 'ok');
    assert.equal(done.result, 'The free AI runs on the Intel graphics ✓ Test: planned “Night drive” in 6.1 s. (first word after 0.4 s, 19.3 tokens/s) Measured: Intel graphics 52.5 tokens/s, NPU 5.3 tokens/s.');
    assert.match(ovSetupView(info(), { state: 'error', error: { code: 'checksum', message: 'x' } }).result, /did not match its checksum/);
    assert.match(ovSetupView(info(), { state: 'error', error: { code: 'download', message: 'Could not download the AI model: timeout' } }).result, /download failed \(Could not download/);
    const slower = ovSetupView(info(), { state: 'error', error: { code: 'slower', message: 'x' }, measured: { npu: { ok: true, tokPerS: 5.3 }, cpu: { ok: true, tokPerS: 41 } } });
    assert.match(slower.result, /NPU was slower than the processor.*Measured: NPU 5\.3 tokens\/s, processor 41\.0 tokens\/s\./);
    assert.equal(ovSetupView(info(), { state: 'cancelled' }).button, 'continue');
    const ready = ovSetupView(info({ device: 'npu' }), { state: 'idle' }, { ready: true });
    assert.equal(ready.button, 'hidden');
    assert.match(ready.result, /runs on the NPU ✓/);
    assert.equal(measuredText({ igpu: { ok: false, error: 'x' } }), 'Measured: Intel graphics did not work.');
  });

  test('Hungarian', () => {
    setLanguage('hu');
    try {
      assert.match(ovSetupView(info()).lead, /Intel grafika/);
      assert.match(ovSetupView(info()).hint, /illesztőprogram/);
      assert.equal(ovSetupView(info({ device: 'igpu' }), { state: 'idle' }, { ready: true }).result, 'Az ingyenes AI itt fut: Intel grafika ✓');
      assert.match(ovStageText(running({ stage: 'verify' })), /ellenőrzése/);
    } finally { setLanguage('en'); }
  });
});

describe('OpenVINO in the AI planner lists', () => {
  const ov = { running: true, url: null, models: [{ id: 'qwen2.5-1.5b-instruct-int4-ov', label: 'Qwen2.5 1.5B Instruct (Intel graphics)' }], model: 'qwen2.5-1.5b-instruct-int4-ov', device: 'igpu', name: 'Intel Arc 140T GPU' };
  const off = { running: false, models: [] };

  test('the model list offers it; choosing it saves backend openvino', () => {
    const opts = modelOptions({ ollama: off, lmstudio: off, openvino: ov }, {});
    assert.deepEqual(opts.at(-1), { value: 'openvino', label: 'Qwen2.5 1.5B Instruct (Intel graphics) · Intel graphics' });
    assert.deepEqual(parseModelValue('openvino'), { local: { backend: 'openvino', model: null } });
    assert.equal(modelValue({ backend: 'openvino', model: null }, { openvino: ov }), 'openvino');
    assert.equal(modelOptions({ ollama: off, lmstudio: off, openvino: { ...ov, running: false } }, {}).length, 1);
  });

  test('the status lines', () => {
    assert.equal(ovBackendLine(ov), 'Intel graphics (Intel Arc 140T GPU): ready, Qwen2.5 1.5B Instruct (Intel graphics)');
    assert.equal(ovBackendLine({ running: false, name: null, error: 'no engine' }), 'Intel graphics: needs the remix engine');
    assert.equal(ovBackendLine({ running: false, device: 'npu', name: 'Intel AI Boost', error: 'not set up' }), 'NPU (Intel AI Boost): not set up');
    assert.equal(aiSummary({ provider: 'auto', active: 'local', local: { openvino: ov, selected: { backend: 'openvino', model: ov.model } } }),
      'Now planning described vibes on the Intel graphics (Qwen2.5 1.5B Instruct), free on this computer.');
  });
});

describe('the box follows the server job', () => {
  let saved;
  beforeEach(() => {
    saved = { document: globalThis.document, Node: globalThis.Node };
    globalThis.document = createFakeDocument();
    globalThis.Node = FakeElement;
  });
  afterEach(() => {
    globalThis.document = saved.document;
    globalThis.Node = saved.Node;
  });

  function fakeApi(start = info()) {
    const api = { info0: start, job: start.setup, calls: [], engineRt: { installed: start.engine.installed, setup: { state: 'idle' } } };
    api.info = async () => { api.calls.push('info'); return { openvino: { ...api.info0, setup: api.job } }; };
    api.setup = async () => { api.calls.push('setup'); api.job = running(); return { setup: api.job }; };
    api.setupState = async () => { api.calls.push('state'); return { setup: api.job }; };
    api.cancelSetup = async () => { api.calls.push('cancel'); api.job = { ...api.job, state: 'cancelled', cancellable: false }; return { ok: true, setup: api.job }; };
    api.engine = async () => { api.calls.push('engine'); return { runtime: api.engineRt }; };
    api.engineSetup = async () => { api.calls.push('engineSetup'); api.engineRt = { installed: false, setup: { state: 'running', percent: 5 } }; return { setup: api.engineRt.setup }; };
    return api;
  }
  const btn = (box) => box.el.querySelector('.ov-ai-btn');

  test('hidden until the server reports Intel graphics or an NPU', async () => {
    const api = fakeApi(info({ devices: { igpu: null, npu: null } }));
    const box = createOpenvinoAiSetup({ api, pollMs: 5 });
    await box.refresh();
    assert.equal(box.el.hidden, true);
  });

  test('start → progress → done calls onDone once; cancel', async () => {
    const api = fakeApi();
    const ended = [];
    const box = createOpenvinoAiSetup({ api, pollMs: 5, onDone: (j) => ended.push(j.state) });
    await box.refresh();
    assert.equal(box.el.hidden, false);
    assert.equal(btn(box).hidden, false);
    await box.onButton();
    assert.deepEqual(api.calls.filter((c) => c === 'setup'), ['setup']);
    assert.equal(btn(box).hidden, true);
    api.job = running({ stage: 'download', percent: 50, completed: 1, total: 2 });
    await waitFor(() => box.el.textContent.includes('Downloading the model'));
    api.job = { state: 'done', device: 'igpu', test: { ok: true, device: 'igpu', ms: 1000, label: 'Glow' } };
    await waitFor(() => ended.length === 1);
    assert.deepEqual(ended, ['done']);
    assert.match(box.el.textContent, /runs on the Intel graphics ✓/);
    box.stop();

    const api2 = fakeApi();
    const box2 = createOpenvinoAiSetup({ api: api2, pollMs: 5 });
    await box2.refresh();
    await box2.start();
    await box2.cancel();
    assert.equal(box2.job.state, 'cancelled');
    box2.stop();
  });

  test('no remix engine: the button sets it up through the remix routes, then this setup starts by itself', async () => {
    const api = fakeApi(info({ engine: { available: true, installed: false, settingUp: false } }));
    const box = createOpenvinoAiSetup({ api, pollMs: 5 });
    await box.refresh();
    assert.match(btn(box).textContent, /remix engine first/);
    await box.onButton();
    assert.ok(api.calls.includes('engineSetup'));
    assert.ok(!api.calls.includes('setup'));
    await waitFor(() => box.el.textContent.includes('Setting up the remix engine'));
    api.engineRt = { installed: true, setup: { state: 'done' } };
    await waitFor(() => api.calls.includes('setup'));
    assert.equal(box.job.state, 'running');
    box.stop();
  });

  test('the client sends the host token and calls the host-only routes', async () => {
    const seen = [];
    const fetchImpl = async (p, init) => { seen.push([init.method, p, init.headers.Authorization]); return new Response('{"openvino":null,"setup":{}}', { status: 200 }); };
    const c = createOpenvinoClient(async () => ({ token: 'tok' }), fetchImpl);
    await c.info(true);
    await c.setup();
    await c.cancelSetup();
    await c.engineSetup();
    assert.deepEqual(seen, [
      ['GET', '/api/ai/openvino?refresh=1', 'Bearer tok'], ['POST', '/api/ai/openvino/setup', 'Bearer tok'],
      ['POST', '/api/ai/openvino/setup/cancel', 'Bearer tok'], ['POST', '/api/remix/runtime/setup', 'Bearer tok']]);
  });
});
