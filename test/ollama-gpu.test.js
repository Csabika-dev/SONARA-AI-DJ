// Ollama on the processor although this computer has an NVIDIA card: detection (server/ollama-gpu.js), the host-only
// routes (GET /api/ai → gpu, GET /api/ai/gpu, the check after a plan) and the Settings warning text.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createOllamaGpuCheck, gpuWarning, hasNvidia, modelPlacement, psPlacement } from '../server/ollama-gpu.js';
import { createServer } from '../server/index.js';
import { setLanguage } from '../web/i18n/index.js';
import { gpuCheckToast, gpuWarningText } from '../web/ui/settingsPanel.js';

const URL_ = 'http://127.0.0.1:11434';
const NVIDIA = { profile: async () => ({ gpus: [{ name: 'NVIDIA GeForce RTX 5070 Laptop GPU', vendor: 'nvidia', discrete: true }] }) };
const INTEL_ONLY = { profile: async () => ({ gpus: [{ name: 'Intel(R) Arc(TM) 140T GPU', vendor: 'intel', discrete: true }] }) };
const GB = 1024 ** 3;
const ps = (...models) => ({ models });
const loaded = (name, size, vram) => ({ name, model: name, size, size_vram: vram });

/** A fake fetch answering GET /api/ps with `body` (or failing / hanging). */
function fakePs(body, { fail = false, hang = false, status = 200 } = {}) {
  const calls = [];
  const fetchImpl = (url, init = {}) => {
    calls.push({ url, method: init.method });
    if (fail) return Promise.reject(new TypeError('fetch failed'));
    if (hang) {
      return new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }));
    }
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  return { fetchImpl, calls };
}

describe('placement from /api/ps', () => {
  test('size_vram 0 → cpu, below size → partial, equal → gpu, missing numbers → unknown', () => {
    assert.equal(modelPlacement(loaded('m', 8 * GB, 0)), 'cpu');
    assert.equal(modelPlacement(loaded('m', 8 * GB, 5 * GB)), 'partial');
    assert.equal(modelPlacement(loaded('m', 8 * GB, 8 * GB)), 'gpu');
    assert.equal(modelPlacement({ name: 'm' }), 'unknown');
    assert.equal(modelPlacement(null), 'unknown');
  });

  test('the selected model counts; nothing loaded (or another model) → unknown', () => {
    const body = ps(loaded('other:7b', 4 * GB, 0), loaded('gemma4:12b', 9 * GB, 9 * GB));
    assert.equal(psPlacement(body, 'gemma4:12b').placement, 'gpu');
    assert.equal(psPlacement(body, 'other:7b').placement, 'cpu');
    assert.equal(psPlacement(ps(loaded('qwen3:latest', 5, 5)), 'qwen3').placement, 'gpu');
    assert.equal(psPlacement(body, 'missing:1b').placement, 'unknown');
    assert.equal(psPlacement(ps(), 'gemma4:12b').placement, 'unknown');
    assert.equal(psPlacement({}, null).placement, 'unknown');
  });

  test('warn only with an NVIDIA card, and only for cpu / partial', () => {
    assert.equal(hasNvidia(null), false);
    assert.equal(gpuWarning('cpu', true), 'cpu');
    assert.equal(gpuWarning('partial', true), 'partial');
    assert.equal(gpuWarning('gpu', true), null);
    assert.equal(gpuWarning('unknown', true), null);
    assert.equal(gpuWarning('cpu', false), null);
  });
});

describe('createOllamaGpuCheck', () => {
  test('cpu: warns with an NVIDIA card, reads only GET /api/ps, logs once', async () => {
    const { fetchImpl, calls } = fakePs(ps(loaded('gemma4:12b', 9 * GB, 0)));
    const logs = [];
    const check = createOllamaGpuCheck({ fetchImpl, hardware: NVIDIA, log: (level, msg) => logs.push([level, msg]) });
    const r = await check.check({ url: URL_, model: 'gemma4:12b' });
    assert.equal(r.placement, 'cpu');
    assert.equal(r.warning, 'cpu');
    assert.equal(r.nvidia, true);
    assert.deepEqual(calls, [{ url: `${URL_}/api/ps`, method: 'GET' }]);
    await check.check({ url: URL_, model: 'gemma4:12b' });
    assert.equal(logs.length, 1);
    assert.equal(logs[0][0], 'warn');
    assert.equal(check.last().warning, 'cpu');
  });

  test('partial and gpu', async () => {
    const partial = createOllamaGpuCheck({ fetchImpl: fakePs(ps(loaded('gemma4:12b', 12 * GB, 7 * GB))).fetchImpl, hardware: NVIDIA });
    assert.equal((await partial.check({ url: URL_, model: 'gemma4:12b' })).warning, 'partial');
    const gpu = createOllamaGpuCheck({ fetchImpl: fakePs(ps(loaded('gemma4:12b', 9 * GB, 9 * GB))).fetchImpl, hardware: NVIDIA });
    const r = await gpu.check({ url: URL_, model: 'gemma4:12b' });
    assert.equal(r.placement, 'gpu');
    assert.equal(r.warning, null);
  });

  test('no model loaded → unknown, no warning', async () => {
    const c = createOllamaGpuCheck({ fetchImpl: fakePs(ps()).fetchImpl, hardware: NVIDIA });
    const r = await c.check({ url: URL_, model: 'gemma4:12b' });
    assert.equal(r.placement, 'unknown');
    assert.equal(r.warning, null);
  });

  test('no NVIDIA card (or no hardware profile) → no warning', async () => {
    const body = ps(loaded('gemma4:12b', 9 * GB, 0));
    const intel = createOllamaGpuCheck({ fetchImpl: fakePs(body).fetchImpl, hardware: INTEL_ONLY });
    const r = await intel.check({ url: URL_, model: 'gemma4:12b' });
    assert.equal(r.placement, 'cpu');
    assert.equal(r.warning, null);
    const none = createOllamaGpuCheck({ fetchImpl: fakePs(body).fetchImpl, hardware: null });
    assert.equal((await none.check({ url: URL_, model: 'gemma4:12b' })).warning, null);
    const broken = createOllamaGpuCheck({ fetchImpl: fakePs(body).fetchImpl, hardware: { profile: async () => { throw new Error('x'); } } });
    assert.equal((await broken.check({ url: URL_, model: 'gemma4:12b' })).warning, null);
  });

  test('Ollama down or an odd reply → unknown, no warning, never throws', async () => {
    const down = createOllamaGpuCheck({ fetchImpl: fakePs(null, { fail: true }).fetchImpl, hardware: NVIDIA });
    const r = await down.check({ url: URL_, model: 'gemma4:12b' });
    assert.equal(r.placement, 'unknown');
    assert.equal(r.warning, null);
    assert.equal(r.error, 'not running');
    const http500 = createOllamaGpuCheck({ fetchImpl: fakePs({}, { status: 500 }).fetchImpl, hardware: NVIDIA });
    assert.equal((await http500.check({ url: URL_, model: 'x' })).placement, 'unknown');
  });

  test('a hanging Ollama or hardware probe is cut off at the timeout', async () => {
    const slowHw = { profile: () => new Promise(() => {}) };
    const c = createOllamaGpuCheck({ fetchImpl: fakePs(null, { hang: true }).fetchImpl, hardware: slowHw, timeoutMs: 50 });
    const started = Date.now();
    const r = await c.check({ url: URL_, model: 'gemma4:12b' });
    assert.ok(Date.now() - started < 1000);
    assert.equal(r.placement, 'unknown');
    assert.equal(r.error, 'timed out');
    assert.equal(r.warning, null);
  });

  test('an unloaded model keeps the last warning (stale) until a check sees the model again; logged once', async () => {
    let body = ps(loaded('gemma4:12b', 9 * GB, 0));
    const logs = [];
    const c = createOllamaGpuCheck({ fetchImpl: async () => new Response(JSON.stringify(body)), hardware: NVIDIA, log: (l, m) => logs.push([l, m]) });
    assert.equal((await c.check({ url: URL_, model: 'gemma4:12b' })).warning, 'cpu');
    body = ps(); // keep_alive ran out
    const idle = await c.check({ url: URL_, model: 'gemma4:12b' });
    assert.equal(idle.warning, 'cpu');
    assert.equal(idle.stale, true);
    assert.equal(c.last().stale, true);
    body = ps(loaded('gemma4:12b', 9 * GB, 0)); // the next plan loads it on the processor again
    const again = await c.check({ url: URL_, model: 'gemma4:12b' });
    assert.equal(again.stale, undefined);
    assert.equal(logs.length, 1, 'the same warning is not logged again after an idle gap');
    assert.equal((await c.check({ url: URL_, model: 'qwen3:8b' })).warning, null, 'another model drops the old warning');
    body = ps(loaded('gemma4:12b', 9 * GB, 9 * GB));
    assert.equal((await c.check({ url: URL_, model: 'gemma4:12b' })).warning, null);
    body = ps();
    assert.equal((await c.check({ url: URL_, model: 'gemma4:12b' })).warning, null, 'fixed stays fixed while unloaded');
    body = ps(loaded('gemma4:12b', 9 * GB, 0));
    await c.check({ url: URL_, model: 'gemma4:12b' });
    assert.equal(logs.length, 2, 'a new warning after a fix is logged');
  });

  test('only loopback addresses are asked', async () => {
    const { fetchImpl, calls } = fakePs(ps(loaded('m', 1, 0)));
    const c = createOllamaGpuCheck({ fetchImpl, hardware: NVIDIA });
    const r = await c.check({ url: 'http://192.168.1.2:11434', model: 'm' });
    assert.equal(r.placement, 'unknown');
    assert.equal(calls.length, 0);
  });
});

describe('Settings warning text', () => {
  test('cpu and partial in English and Hungarian; nothing otherwise', () => {
    setLanguage('en', { doc: null });
    assert.match(gpuWarningText({ warning: 'cpu' }), /processor, not your NVIDIA graphics card.*quit Ollama/);
    assert.match(gpuWarningText({ warning: 'partial' }), /smaller model under Advanced.*OLLAMA_CONTEXT_LENGTH.*8192.*restart Ollama/);
    assert.equal(gpuWarningText({ warning: null, placement: 'gpu' }), null);
    assert.equal(gpuWarningText(null), null);
    setLanguage('hu', { doc: null });
    assert.match(gpuWarningText({ warning: 'cpu' }), /processzoron fut/);
    assert.match(gpuWarningText({ warning: 'partial' }), /OLLAMA_CONTEXT_LENGTH/);
    setLanguage('en', { doc: null });
  });

  test('Check again says what it found: still slow, fixed, nothing loaded yet, or not in use', () => {
    setLanguage('en', { doc: null });
    assert.match(gpuCheckToast({ placement: 'cpu', warning: 'cpu' }), /Still the same/);
    assert.match(gpuCheckToast({ placement: 'gpu', warning: null }), /now runs on the graphics card/);
    assert.match(gpuCheckToast({ placement: 'cpu', warning: 'cpu', stale: true }), /Press Test/);
    assert.match(gpuCheckToast({ placement: 'unknown', warning: null }), /Press Test/);
    assert.match(gpuCheckToast(null), /not the planner in use/);
    assert.doesNotMatch(gpuCheckToast({ placement: 'unknown', warning: null }), /Nothing to fix/);
    setLanguage('hu', { doc: null });
    assert.match(gpuCheckToast({ placement: 'unknown', warning: null }), /Teszt/);
    assert.match(gpuCheckToast({ placement: 'cpu', warning: 'cpu' }), /Nincs változás/);
    setLanguage('en', { doc: null });
  });
});

describe('host-only routes', () => {
  let app;
  let dir;
  let placement = 'cpu';
  let psCalls = 0;
  let hangPs = false;
  const SPEC = {
    label: 'GPU check',
    segments: [{ share: 1, genres: ['deep house'], energyStart: 0.3, energyEnd: 0.6, bpmMin: 118, bpmMax: 123 }],
    familiarity: 0.5,
    searchQueries: ['Bicep Glue'],
  };
  const fetchImpl = async (url) => {
    if (url === `${URL_}/api/ps`) {
      psCalls++;
      if (hangPs) return new Promise(() => {});
      const vram = placement === 'cpu' ? 0 : placement === 'partial' ? 4 * GB : 8 * GB;
      return new Response(JSON.stringify(placement === 'none' ? ps() : ps(loaded('qwen3:8b', 8 * GB, vram))));
    }
    if (url === `${URL_}/api/chat`) return new Response(JSON.stringify({ message: { content: JSON.stringify(SPEC) } }));
    throw new TypeError('fetch failed');
  };
  const detect = async (e) => ({
    ollama: { running: true, url: e.ollama, models: [{ id: 'qwen3:8b', label: 'qwen3:8b (8.2B)' }] },
    lmstudio: { running: false, url: e.lmstudio, models: [], error: 'not running' },
  });
  const logs = [];

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'sonara-ollama-gpu-'));
    const dataDir = path.join(dir, 'data');
    await mkdir(dataDir, { recursive: true });
    app = await createServer({
      port: 0, host: '127.0.0.1', dataDir, musicDir: dir, fetchImpl, aiDetect: detect,
      aiSettings: { provider: 'local', local: { backend: 'ollama', model: 'qwen3:8b' } },
      remixOptions: { hardware: NVIDIA }, log: (level, msg) => logs.push([level, msg]),
    });
    await app.ready;
  });
  after(async () => {
    await app?.close();
    await rm(dir, { recursive: true, force: true });
  });
  const host = () => ({ Authorization: `Bearer ${app.auth.hostToken}` });

  test('GET /api/ai carries the gpu check; GET /api/ai/gpu checks again', async () => {
    placement = 'cpu';
    const body = await (await fetch(`${app.url}/api/ai`, { headers: host() })).json();
    assert.equal(body.gpu.placement, 'cpu');
    assert.equal(body.gpu.warning, 'cpu');
    placement = 'gpu';
    const again = await (await fetch(`${app.url}/api/ai/gpu`, { headers: host() })).json();
    assert.equal(again.gpu.placement, 'gpu');
    assert.equal(again.gpu.warning, null);
    placement = 'partial';
    assert.equal((await (await fetch(`${app.url}/api/ai/gpu`, { headers: host() })).json()).gpu.warning, 'partial');
    placement = 'none'; // unloaded: the last warning stays, marked stale
    const idle = (await (await fetch(`${app.url}/api/ai/gpu`, { headers: host() })).json()).gpu;
    assert.equal(idle.warning, 'partial');
    assert.equal(idle.stale, true);
    placement = 'gpu';
    await fetch(`${app.url}/api/ai/gpu`, { headers: host() });
    placement = 'none';
    assert.equal((await (await fetch(`${app.url}/api/ai/gpu`, { headers: host() })).json()).gpu.placement, 'unknown');
  });

  test('/api/ai/gpu needs the host token', async () => {
    assert.equal((await fetch(`${app.url}/api/ai/gpu`)).status, 401);
  });

  test('a plan by Ollama checks where the model ran and logs the slow case', async () => {
    placement = 'cpu';
    const before = psCalls;
    logs.length = 0;
    const paired = await app.auth.pair(app.auth.pairingCode, 'gpu-test');
    const res = await fetch(`${app.url}/api/plan`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${paired.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ moodId: 'custom', text: 'warm deep house' }),
    });
    assert.equal((await res.json()).source, 'local');
    for (let i = 0; i < 50 && psCalls === before; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(psCalls > before, 'GET /api/ps after the plan');
    for (let i = 0; i < 50 && !logs.some(([, m]) => /on the processor/.test(m)); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(logs.some(([level, m]) => level === 'warn' && /on the processor/.test(m)));
  });

  test('a hanging /api/ps does not delay the plan reply', async () => {
    hangPs = true;
    try {
      const before = psCalls;
      const paired = await app.auth.pair(app.auth.pairingCode, 'gpu-hang');
      const started = Date.now();
      const res = await fetch(`${app.url}/api/plan`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${paired.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ moodId: 'custom', text: 'warm deep house' }),
      });
      assert.equal((await res.json()).source, 'local');
      assert.ok(Date.now() - started < 1000, 'the plan does not wait for the 1.5 s gpu check');
      for (let i = 0; i < 50 && psCalls === before; i++) await new Promise((r) => setTimeout(r, 10));
      assert.ok(psCalls > before, 'the check still started');
    } finally {
      hangPs = false;
    }
  });

  test('no gpu check when Ollama is not the planner in use', async () => {
    await fetch(`${app.url}/api/ai/settings`, { method: 'POST', headers: { ...host(), 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'builtin' }) });
    const body = await (await fetch(`${app.url}/api/ai`, { headers: host() })).json();
    assert.equal(body.gpu, null);
  });
});
