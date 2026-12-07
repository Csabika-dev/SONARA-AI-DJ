// Hardware profile (server/hardware.js) and the page's performance tier (web/ui/performance.js).

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHardware, decideProfile, gpuVendor, isDiscrete } from '../server/hardware.js';
import { PERF_MODES, browserTier, createPerformance, effectiveTier, perfMode } from '../web/ui/performance.js';
import en from '../web/i18n/en.js';
import hu from '../web/i18n/hu.js';

const gpu = (name) => ({ name, vendor: gpuVendor(name) });

describe('hardware: tier', () => {
  test('vendors and discrete cards', () => {
    assert.equal(gpuVendor('NVIDIA GeForce RTX 5070 Ti Laptop GPU'), 'nvidia');
    assert.equal(gpuVendor('Intel Arc 140T GPU (16GB)'), 'intel');
    assert.equal(gpuVendor('Microsoft Basic Display Adapter'), 'virtual');
    assert.equal(isDiscrete(gpu('NVIDIA GeForce GTX 1650')), true);
    assert.equal(isDiscrete(gpu('Intel UHD Graphics 620')), false);
    assert.equal(isDiscrete(gpu('Intel Arc 140T GPU (16GB)')), true);
  });

  test('a strong laptop is high and leaves two threads for the decks', () => {
    const p = decideProfile({ threads: 16, ramGB: 31.4, gpus: [gpu('NVIDIA GeForce RTX 5070 Ti Laptop GPU')], npu: { name: 'Intel AI Boost' }, platform: 'win32', arch: 'x64' });
    assert.equal(p.tier, 'high');
    assert.equal(p.settings.remixThreads, 14);
    assert.equal(p.settings.analysisGapMs, 0);
    assert.equal(p.npuUsable, false);
  });

  test('4 threads or under 8 GB is low', () => {
    assert.equal(decideProfile({ threads: 4, ramGB: 16, gpus: [], npu: null, platform: 'win32', arch: 'x64' }).tier, 'low');
    const p = decideProfile({ threads: 8, ramGB: 6, gpus: [], npu: null, platform: 'linux', arch: 'x64' });
    assert.equal(p.tier, 'low');
    assert.equal(p.settings.glass, 'lite');
    assert.equal(decideProfile({ threads: 2, ramGB: 4, gpus: [], npu: null, platform: 'linux', arch: 'x64' }).settings.remixThreads, 1);
  });

  test('no dedicated graphics is balanced; Apple silicon counts as strong', () => {
    assert.equal(decideProfile({ threads: 8, ramGB: 16, gpus: [gpu('Intel UHD Graphics')], npu: null, platform: 'win32', arch: 'x64' }).tier, 'balanced');
    assert.equal(decideProfile({ threads: 10, ramGB: 16, gpus: [], npu: null, platform: 'darwin', arch: 'arm64' }).tier, 'high');
  });

  test('createHardware parses the Windows query and keeps NPU names only', async () => {
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => {
        child.stdout.emit('data', JSON.stringify({ gpus: ['NVIDIA GeForce RTX 4060', 'Microsoft Basic Display Adapter'], npus: ['Intel(R) AI Boost', 'Some Other Accelerator'] }));
        child.emit('close', 0);
      });
      return child;
    };
    const osImpl = { cpus: () => Array(12).fill({ model: 'Test CPU(R)' }), totalmem: () => 32 * 1024 ** 3 };
    const p = await createHardware({ platform: 'win32', arch: 'x64', osImpl, spawnImpl }).profile();
    assert.deepEqual(p.gpus.map((g) => g.name), ['NVIDIA GeForce RTX 4060']);
    assert.deepEqual(p.npu, { name: 'Intel AI Boost' });
    assert.equal(p.cpu.name, 'Test CPU');
    assert.equal(p.tier, 'high');
  });

  test('a failing probe still gives a profile', async () => {
    const spawnImpl = () => { throw new Error('no powershell'); };
    const osImpl = { cpus: () => Array(4).fill({ model: 'x' }), totalmem: () => 8 * 1024 ** 3 };
    const p = await createHardware({ platform: 'win32', arch: 'x64', osImpl, spawnImpl }).profile();
    assert.equal(p.tier, 'low');
    assert.deepEqual(p.gpus, []);
  });
});

describe('performance: page tier', () => {
  test('modes and fallbacks', () => {
    assert.deepEqual(PERF_MODES, ['auto', 'high', 'balanced', 'low']);
    assert.equal(perfMode('nope'), 'auto');
    assert.equal(browserTier({ hardwareConcurrency: 4 }), 'low');
    assert.equal(browserTier({ hardwareConcurrency: 16, deviceMemory: 8 }), 'high');
    assert.equal(effectiveTier('low', { tier: 'high' }), 'low');
    assert.equal(effectiveTier('auto', { tier: 'balanced' }), 'balanced');
  });

  test('a low tier suggests Lite glass and longer analysis gaps; the user choice wins', async () => {
    const store = new Map();
    const storage = { get: (k) => (store.has(k) ? store.get(k) : null), set: (k, v) => store.set(k, v) };
    const suggested = [];
    const glass = { suggest: (m) => suggested.push(m) };
    const perf = createPerformance({ storage, glass, nav: { hardwareConcurrency: 16 }, fetchSystem: async () => ({ system: { tier: 'low' } }) });
    await perf.load();
    assert.equal(perf.tier(), 'low');
    assert.equal(perf.settings().analysisGapMs, 6000);
    assert.equal(suggested.at(-1), 'lite');
    assert.equal(store.get('sonara.perfTier'), 'low');
    perf.setMode('high');
    assert.equal(perf.tier(), 'high');
    assert.equal(store.get('sonara.perf'), 'high');
    assert.equal(suggested.at(-1), 'full');
  });

  test('strings exist in both languages', () => {
    for (const k of ['perf.title', 'perf.hint', 'perf.label', 'perf.auto', 'perf.high', 'perf.balanced', 'perf.low', 'perf.now', 'perf.threads', 'perf.npu']) {
      assert.ok(en[k], `en ${k}`);
      assert.ok(hu[k], `hu ${k}`);
    }
  });
});
