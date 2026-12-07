// Hardware profile (server/hardware.js) and the page's performance tier (web/ui/performance.js).

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { NPU_MIN_DRIVER, compareVersions, createHardware, decideProfile, describeNpu, gpuVendor, isDiscrete, npuMeasurement } from '../server/hardware.js';
import { PERF_MODES, browserTier, createPerformance, effectiveTier, npuText, perfMode } from '../web/ui/performance.js';
import { setLanguage } from '../web/i18n/index.js';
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

  test('the NPU driver: Intel recommends 32.0.100.4841 or newer; never a guess when unreadable', () => {
    assert.equal(NPU_MIN_DRIVER.intel, '32.0.100.4841');
    assert.equal(compareVersions('32.0.100.3159', '32.0.100.4841'), -1);
    assert.equal(compareVersions('32.0.100.4841', '32.0.100.4841'), 0);
    assert.equal(compareVersions('32.0.101.1', '32.0.100.4841'), 1);
    assert.equal(compareVersions('x', '1'), null);
    assert.deepEqual(describeNpu('Intel AI Boost', '32.0.100.3159'), { name: 'Intel AI Boost', driver: '32.0.100.3159', minDriver: '32.0.100.4841', driverOutdated: true });
    assert.equal(describeNpu('Intel AI Boost', '32.0.100.4841').driverOutdated, false);
    assert.deepEqual(describeNpu('Intel AI Boost', 'garbage; rm -rf'), { name: 'Intel AI Boost' });
    assert.deepEqual(describeNpu('AMD IPU Device', '10.1.0.1'), { name: 'AMD IPU Device', driver: '10.1.0.1' });
  });

  test('npuUsable is what the remix engine measured, never assumed', async () => {
    const no = { npuUsable: false, npuMeasured: false, npuFailed: false };
    assert.deepEqual(npuMeasurement(null), no);
    assert.deepEqual(npuMeasurement({ ok: true, present: true, speed: 3.4 }, 'npu'), { npuUsable: true, npuMeasured: true, npuFailed: false });
    // Faster than the processor, but the setup chose the graphics: not used.
    assert.deepEqual(npuMeasurement({ ok: true, present: true, speed: 3.4 }, 'igpu'), { npuUsable: false, npuMeasured: true, npuFailed: false });
    assert.deepEqual(npuMeasurement({ ok: true, present: true, speed: 3.4, slower: true }, 'cpu'), { npuUsable: false, npuMeasured: true, npuFailed: false });
    assert.deepEqual(npuMeasurement({ ok: false, present: true, error: 'x' }, 'cpu'), { npuUsable: false, npuMeasured: true, npuFailed: true });
    assert.deepEqual(npuMeasurement({ ok: false, present: false, error: 'not found' }, 'cpu'), no);
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.kill = () => {};
      setImmediate(() => {
        child.stdout.emit('data', JSON.stringify({ gpus: ['Intel(R) Arc(TM) 140T GPU (16GB)'], npus: 'Intel(R) AI Boost', drivers: { name: 'Intel(R) AI Boost', version: '32.0.100.3159' } }));
        child.emit('close', 0);
      });
      return child;
    };
    const osImpl = { cpus: () => Array(16).fill({ model: 'Intel Core Ultra 9 285H' }), totalmem: () => 32 * 1024 ** 3 };
    let measured = null;
    const hw = createHardware({ platform: 'win32', arch: 'x64', osImpl, spawnImpl, measured: () => measured });
    const before = await hw.profile();
    assert.deepEqual(before.npu, { name: 'Intel AI Boost', driver: '32.0.100.3159', minDriver: '32.0.100.4841', driverOutdated: true });
    assert.equal(before.npuUsable, false);
    assert.equal(before.npuMeasured, false);
    measured = { npu: { ok: true, present: true, speed: 3.44 }, device: 'npu' };
    assert.equal((await hw.profile()).npuUsable, true, 'follows the measurement without probing again');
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

  test('the NPU note: used, measured and not used, or not measured yet; the driver hint', () => {
    const npu = { name: 'Intel AI Boost', driver: '32.0.100.3159', minDriver: '32.0.100.4841', driverOutdated: true };
    assert.equal(npuText({ npu: null }), '');
    assert.match(npuText({ npu, npuUsable: false, npuMeasured: false }), /only uses it when it is faster than the processor.*\(32\.0\.100\.3159\) is older than Intel recommends \(32\.0\.100\.4841\)/);
    assert.match(npuText({ npu: { name: 'x' }, npuUsable: true, npuMeasured: true }), /^The NPU is used/);
    assert.match(npuText({ npu: { name: 'x' }, npuUsable: false, npuMeasured: true }), /measured and is not used: the graphics come first/);
    assert.match(npuText({ npu: { name: 'x' }, npuUsable: false, npuMeasured: true, npuFailed: true }), /did not pass/);
    setLanguage('hu', { doc: null });
    try {
      assert.match(npuText({ npu, npuUsable: true, npuMeasured: true }), /Az NPU végzi.*illesztőprogramja/);
    } finally { setLanguage('en', { doc: null }); }
  });

  test('strings exist in both languages', () => {
    for (const k of ['perf.title', 'perf.hint', 'perf.label', 'perf.auto', 'perf.high', 'perf.balanced', 'perf.low', 'perf.now', 'perf.threads', 'perf.npu', 'perf.npuUsed', 'perf.npuSlower', 'perf.npuFailed', 'perf.npuDriver']) {
      assert.ok(en[k], `en ${k}`);
      assert.ok(hu[k], `hu ${k}`);
    }
  });
});
