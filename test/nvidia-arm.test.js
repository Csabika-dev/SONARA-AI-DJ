// NVIDIA ARM machines: RTX Spark laptops (N1/N1X, Windows on ARM64) and DGX Spark (Linux aarch64). Hardware
// detection (the machine's architecture, an x64 Node.js under emulation, NVIDIA cards on Linux, NPU classes by PCI
// ID), the remix engine's PyTorch choice and package steps per platform, and what the page says. Everything is fake:
// no PowerShell, no uv, no Python, no download.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { classifyNpu, createHardware, describeNpu, normalizeArch, parsePciId, windowsBuild } from '../server/hardware.js';
import {
  DEMUCS_DEPS, NVIDIA_WOA_INDEX, NVIDIA_WOA_TORCH, TORCH_INDEX, UV_ASSETS, createRemixRuntime, packageInstalls, packagesProbe,
  pythonRequest, torchPackages, torchVariant, uvUrl,
} from '../server/remix/runtime.js';
import { archText, npuText } from '../web/ui/performance.js';
import { runtimeView } from '../web/remixStudio.js';
import { setLanguage } from '../web/i18n/index.js';
import en from '../web/i18n/en.js';
import hu from '../web/i18n/hu.js';
import { waitFor } from './remix-fakes.js';

const roots = [];
after(async () => { for (const r of roots) await rm(r, { recursive: true, force: true }); });
async function tmp() {
  const d = await mkdtemp(path.join(os.tmpdir(), 'sonara-arm-'));
  roots.push(d);
  return d;
}

const SPARK = 'NVIDIA RTX Spark N1X (6144-core Blackwell RTX GPU)';

/** A PowerShell that prints `json` once. */
function powershell(json) {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => { child.stdout.emit('data', JSON.stringify(json)); child.emit('close', 0); });
    return child;
  };
}
const osOf = ({ threads = 20, ramGB = 32, machine = 'arm64', release = '10.0.26200' } = {}) => ({
  cpus: () => Array(threads).fill({ model: 'Test ARM CPU' }), totalmem: () => ramGB * 1024 ** 3, machine: () => machine, release: () => release,
});

describe('hardware: ARM64 machines', () => {
  const sparkQuery = {
    gpus: [{ name: SPARK, pnp: 'PCI\\VEN_10DE&DEV_2E03&SUBSYS_00000000&REV_A1\\4&123ABC&0&0008' }],
    npus: [], drivers: [], arch: 12,
  };

  test('RTX Spark with the ARM64 Node.js: high tier, unified graphics memory, not emulated', async () => {
    const p = await createHardware({ platform: 'win32', arch: 'arm64', osImpl: osOf(), spawnImpl: powershell(sparkQuery) }).profile();
    assert.equal(p.tier, 'high');
    assert.equal(p.osArch, 'arm64');
    assert.equal(p.arch, 'arm64');
    assert.equal(p.emulated, false);
    assert.equal(p.gpus[0].vendor, 'nvidia');
    assert.equal(p.gpus[0].unified, true);
    assert.equal(p.gpus[0].discrete, true);
    assert.ok(!JSON.stringify(p).includes('123ABC'), 'the PCI instance part is never kept');
  });

  test('the x64 Node.js under emulation on the same laptop is reported as emulated', async () => {
    const p = await createHardware({ platform: 'win32', arch: 'x64', osImpl: osOf(), spawnImpl: powershell(sparkQuery) }).profile();
    assert.equal(p.osArch, 'arm64');
    assert.equal(p.arch, 'x64');
    assert.equal(p.emulated, true);
    assert.equal(p.tier, 'high');
  });

  test('an x64 PC is not emulated; the older query shape (names only) still works', async () => {
    const p = await createHardware({ platform: 'win32', arch: 'x64', osImpl: osOf({ machine: 'x86_64' }), spawnImpl: powershell({ gpus: ['NVIDIA GeForce RTX 4060'], npus: [], arch: 9 }) }).profile();
    assert.equal(p.osArch, 'x64');
    assert.equal(p.emulated, false);
    assert.equal(p.gpus[0].unified, undefined);
  });

  test('DGX Spark (Linux aarch64): the NVIDIA card comes from the driver’s /proc files and makes the tier high', async () => {
    const files = { '/proc/driver/nvidia/gpus/000f:01:00.0/information': 'Model: \t\t NVIDIA GB10\nIRQ: 1\n' };
    const readdirImpl = async (dir) => {
      if (dir === '/proc/driver/nvidia/gpus') return ['000f:01:00.0', '../etc'];
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };
    const readFileImpl = async (f) => { if (files[f] != null) return files[f]; throw new Error('ENOENT'); };
    const p = await createHardware({ platform: 'linux', arch: 'arm64', osImpl: osOf({ machine: 'aarch64' }), readdirImpl, readFileImpl }).profile();
    assert.deepEqual(p.gpus.map((g) => g.name), ['NVIDIA GB10']);
    assert.equal(p.gpus[0].vendor, 'nvidia');
    assert.equal(p.tier, 'high');
    assert.equal(p.osArch, 'arm64');
    assert.equal(p.emulated, false);
  });

  test('a Linux machine without NVIDIA stays balanced', async () => {
    const readdirImpl = async () => { throw new Error('ENOENT'); };
    const p = await createHardware({ platform: 'linux', arch: 'arm64', osImpl: osOf({ machine: 'aarch64' }), readdirImpl, readFileImpl: readdirImpl }).profile();
    assert.deepEqual(p.gpus, []);
    assert.equal(p.tier, 'balanced');
  });

  test('Linux NPU: classified by the PCI ID in sysfs, never by name', async () => {
    const machine = (vendor, device) => {
      const files = { '/sys/class/accel/accel0/device/vendor': `${vendor}
`, '/sys/class/accel/accel0/device/device': `${device}
` };
      return {
        readdirImpl: async (dir) => { if (dir === '/sys/class/accel') return ['accel0']; throw new Error('ENOENT'); },
        readFileImpl: async (f) => { if (files[f] != null) return files[f]; throw new Error('ENOENT'); },
      };
    };
    const intel = await createHardware({ platform: 'linux', arch: 'x64', osImpl: osOf({ machine: 'x86_64' }), ...machine('0x8086', '0x7d1d') }).profile();
    assert.equal(intel.npu.vendor, 'intel');
    assert.equal(intel.npu.family, 'npu37xx');
    assert.equal(intel.npu.name, 'Intel AI Boost NPU');
    const xdna1 = await createHardware({ platform: 'linux', arch: 'x64', osImpl: osOf({ machine: 'x86_64' }), ...machine('0x1022', '0x1502') }).profile();
    assert.equal(xdna1.npu.family, 'xdna1');
    assert.equal(xdna1.npu.unsupported, true);
    const odd = await createHardware({ platform: 'linux', arch: 'x64', osImpl: osOf({ machine: 'x86_64' }), ...machine('garbage', '0x1') }).profile();
    assert.deepEqual(odd.npu, { name: 'NPU' });
  });

  test('architecture names', () => {
    assert.equal(normalizeArch('aarch64'), 'arm64');
    assert.equal(normalizeArch('AMD64'), 'x64');
    assert.equal(normalizeArch('x86_64'), 'x64');
    assert.equal(normalizeArch('i686'), 'ia32');
    assert.equal(normalizeArch(''), null);
    assert.equal(windowsBuild('10.0.22621'), 22621);
    assert.equal(windowsBuild('6.1.7601'), null);
  });
});

describe('hardware: NPU classes by PCI ID', () => {
  test('PCI IDs, never names', () => {
    assert.deepEqual(parsePciId('PCI\\VEN_8086&DEV_7D1D&SUBSYS_1&REV_04'), { vendorId: '8086', deviceId: '7D1D' });
    assert.equal(parsePciId('garbage'), null);
    assert.deepEqual(classifyNpu(parsePciId('PCI\\VEN_8086&DEV_643E')), { vendor: 'intel', family: 'npu40xx' });
    assert.deepEqual(classifyNpu(parsePciId('PCI\\VEN_1022&DEV_1502')), { vendor: 'amd', family: 'xdna1' });
    assert.deepEqual(classifyNpu(parsePciId('PCI\\VEN_1022&DEV_17F0')), { vendor: 'amd', family: 'xdna2' });
    assert.deepEqual(classifyNpu(parsePciId(['ACPI\\VEN_QCOM&DEV_0D0A'])), { vendor: 'qualcomm', family: 'hexagon' });
    // A misleading name does not make an AMD NPU an Intel one.
    assert.equal(describeNpu('Intel-ish accelerator', '32.0.100.1', { hardwareId: 'PCI\\VEN_1022&DEV_17F0' }).vendor, 'amd');
  });

  test('AMD XDNA1 is unsupported; old drivers and old Windows get hints', () => {
    const xdna1 = describeNpu('AMD IPU Device', '10.1.0.1', { hardwareId: 'PCI\\VEN_1022&DEV_1502' });
    assert.equal(xdna1.unsupported, true);
    assert.equal(xdna1.minDriver, undefined);
    const xdna2 = describeNpu('NPU Compute Accelerator Device', '32.0.201.448', { hardwareId: 'PCI\\VEN_1022&DEV_17F0' });
    assert.equal(xdna2.family, 'xdna2');
    assert.equal(xdna2.driverOutdated, true);
    assert.equal(xdna2.minDriver, '32.0.203.280');
    const intel = describeNpu('Intel AI Boost', '32.0.100.3159', { hardwareId: 'PCI\\VEN_8086&DEV_7D1D', windowsBuild: 22621 });
    assert.equal(intel.family, 'npu37xx');
    assert.equal(intel.driverOutdated, true);
    assert.equal(intel.windowsOld, true);
    assert.equal(describeNpu('Intel AI Boost', '32.0.100.4841', { windowsBuild: 26200 }).windowsOld, undefined);
  });

  test('the Windows query’s driver HardwareID reaches the profile', async () => {
    const q = { gpus: [], npus: ['AMD IPU Device'], drivers: [{ name: 'AMD IPU Device', version: '10.1.0.1', hw: 'PCI\\VEN_1022&DEV_1502&REV_00' }], arch: 9 };
    const p = await createHardware({ platform: 'win32', arch: 'x64', osImpl: osOf({ machine: 'x86_64', release: '10.0.22631' }), spawnImpl: powershell(q) }).profile();
    assert.equal(p.npu.unsupported, true);
    assert.equal(p.npu.windowsOld, undefined);
  });

  test('the page’s NPU and architecture notes, in English and Hungarian', () => {
    assert.match(npuText({ npu: { name: 'AMD IPU Device', vendor: 'amd', family: 'xdna1', unsupported: true } }), /AMD’s software doesn’t support it/);
    assert.match(npuText({ npu: { name: 'x', vendor: 'amd', driver: '32.0.201.448', minDriver: '32.0.203.280', driverOutdated: true } }), /older than AMD’s NPU software needs \(32\.0\.203\.280\)/);
    assert.match(npuText({ npu: { name: 'x', windowsOld: true } }), /Windows 11 23H2 or newer/);
    assert.equal(archText({ emulated: false }), '');
    assert.match(archText({ emulated: true }), /x64 Node\.js under emulation.*ARM64 Node\.js from nodejs\.org/);
    setLanguage('hu', { doc: null });
    try {
      assert.match(archText({ emulated: true }), /emulációban/);
      assert.match(npuText({ npu: { name: 'x', unsupported: true } }), /AMD szoftvere nem támogatja/);
    } finally { setLanguage('en', { doc: null }); }
    for (const k of ['perf.npuDriverAmd', 'perf.npuUnsupported', 'perf.npuWindowsOld', 'perf.emulated', 'remix.engine.manualNode', 'remix.engine.cpuFallback', 'remix.engine.effectsReduced', 'remix.err.effects']) {
      assert.ok(en[k], `en ${k}`);
      assert.ok(hu[k], `hu ${k}`);
      assert.doesNotMatch(`${en[k]}${hu[k]}`, /'/, `${k}: typographic apostrophes only`);
    }
  });
});

describe('remix engine: PyTorch and packages per platform', () => {
  const gb = { name: 'NVIDIA GB10', computeCap: 12.1, memoryMb: null, driver: '580.95' };

  test('Windows on ARM with NVIDIA: NVIDIA’s build from its own index, next to PyPI', () => {
    const tv = torchVariant({ name: SPARK, computeCap: null }, 'win32', 'arm64');
    assert.equal(tv.variant, 'cu134-woa');
    assert.equal(tv.index, null, 'PyPI stays the default index (the dependencies)');
    assert.equal(tv.extraIndex, NVIDIA_WOA_INDEX);
    assert.equal(NVIDIA_WOA_INDEX, 'https://pypi.nvidia.com/nvtorch_oot/');
    assert.deepEqual(torchPackages(tv.variant), [NVIDIA_WOA_TORCH]);
    assert.equal(NVIDIA_WOA_TORCH, 'torch==2.14.0+cu134');
  });

  test('Windows on ARM without NVIDIA, and Linux ARM64: CPU build / cu130', () => {
    assert.equal(torchVariant(null, 'win32', 'arm64').variant, 'cpu');
    assert.equal(torchVariant(null, 'win32', 'arm64').index, TORCH_INDEX.cpu);
    const dgx = torchVariant(gb, 'linux', 'arm64');
    assert.equal(dgx.variant, 'cu130');
    assert.equal(dgx.index, 'https://download.pytorch.org/whl/cu130');
    assert.deepEqual(torchPackages('cu130'), ['torch>=2.10']);
    assert.equal(torchVariant(null, 'linux', 'arm64').variant, 'cpu');
    // x64 is unchanged.
    assert.equal(torchVariant(gb, 'linux', 'x64').variant, 'cu128');
    assert.equal(torchVariant(gb, 'win32').variant, 'cu128');
  });

  test('uv for Linux ARM64 is pinned with its published SHA-256', () => {
    const a = UV_ASSETS['linux-arm64'];
    assert.equal(a.file, 'uv-aarch64-unknown-linux-gnu.tar.gz');
    assert.equal(a.sha256, '0fde2c32458c8679c6abfd391a99a3c313527d777859ac2331aa9882bff0aa9e');
    assert.match(uvUrl(a.file), /^https:\/\/github\.com\/astral-sh\/uv\/releases\/download\/0\.13\.13\/uv-aarch64-unknown-linux-gnu\.tar\.gz$/);
    assert.equal(UV_ASSETS['win32-arm64'].file, 'uv-aarch64-pc-windows-msvc.zip');
  });

  test('packages: demucs without sphn on ARM64; no pedalboard on Windows on ARM', () => {
    assert.deepEqual(packageInstalls('win32', 'x64'), [['demucs>=4.1,<5', 'soundfile>=0.12', 'pedalboard>=0.9', 'numpy']]);
    const woa = packageInstalls('win32', 'arm64');
    assert.deepEqual(woa[0], ['--no-deps', 'demucs>=4.1,<5']);
    assert.ok(!woa.flat().some((x) => /pedalboard|sphn/.test(x)));
    for (const d of DEMUCS_DEPS) assert.ok(woa[1].includes(d), d);
    const dgx = packageInstalls('linux', 'arm64');
    assert.deepEqual(dgx[0], ['--no-deps', 'demucs>=4.1,<5']);
    assert.ok(dgx[1].includes('pedalboard>=0.9'), 'Linux ARM64 has pedalboard wheels');
    assert.ok(!dgx.flat().some((x) => /sphn/.test(x)));
    assert.doesNotMatch(packagesProbe('win32', 'arm64'), /pedalboard/);
    assert.match(packagesProbe('linux', 'arm64'), /pedalboard/);
    assert.equal(pythonRequest('win32', 'arm64'), 'cpython-3.12-windows-aarch64-none');
    assert.equal(pythonRequest('win32', 'x64'), '3.12');
  });
});

// ------------------------------------------------------------------------------------------ the setup on WoA

function fakeChild() {
  const c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.pid = 4243;
  c.stdin = { write: (t) => { c.emit('stdin', t); return true; }, end: () => {} };
  c.kill = () => setTimeout(() => { c.emit('exit', null); c.emit('close', null); }, 1);
  c.exit = (code, out = '', err = '') => setTimeout(() => {
    if (out) c.stdout.emit('data', Buffer.from(out));
    if (err) c.stderr.emit('data', Buffer.from(err));
    c.emit('exit', code);
    c.emit('close', code);
  }, 1);
  return c;
}

/** A Windows-on-ARM laptop: uv on hand, nvidia-smi present or not, NVIDIA's torch installing or failing. */
function woaLaptop(root, { smi = true, woaTorchFails = false } = {}) {
  const w = { calls: [], torch: null, pkgs: false, device: 'cuda' };
  w.spawn = (bin, args = [], opts = {}) => {
    const name = path.basename(String(bin)).toLowerCase();
    const call = { name, args: [...args], env: opts.env };
    w.calls.push(call);
    const c = fakeChild();
    if (name === 'nvidia-smi') {
      if (smi) c.exit(0, `${SPARK}, 12.1, [N/A], 616.41\n`);
      else setTimeout(() => c.emit('error', Object.assign(new Error('spawn nvidia-smi ENOENT'), { code: 'ENOENT' })), 1);
      return c;
    }
    if (name === 'uv.exe') {
      call.step = args[0] === 'python' ? 'python' : args[0] === 'venv' ? 'venv' : args.includes('--reinstall-package') ? 'torch' : 'packages';
      (async () => {
        if (call.step === 'python') {
          const dir = path.join(root, 'rt', 'python', 'cpython-3.12.14-windows-aarch64-none');
          await mkdir(dir, { recursive: true });
          await writeFile(path.join(dir, 'python.exe'), 'py');
        } else if (call.step === 'venv') {
          const venv = args[args.length - 1];
          await mkdir(path.join(venv, 'Scripts'), { recursive: true });
          await writeFile(path.join(venv, 'Scripts', 'python.exe'), 'py');
        } else if (call.step === 'torch') {
          if (args.includes(NVIDIA_WOA_INDEX) && woaTorchFails) { c.exit(1, '', 'error: no matching distribution'); return; }
          w.torch = args.includes(NVIDIA_WOA_INDEX) ? '2.14.0+cu134 13.4' : '2.15.0+cpu None';
        } else if (call.step === 'packages' && args.includes('soundfile>=0.12')) w.pkgs = true;
        c.exit(0);
      })();
      return c;
    }
    if (name === 'python.exe' && args[0] === '-I') {
      if (args[2] === 'print("ok")') c.exit(0, 'ok\n');
      else if (args[2].includes('import torch')) { if (w.torch) c.exit(0, w.torch); else c.exit(1, '', 'ModuleNotFoundError'); }
      else { w.probes = [...(w.probes || []), args[2]]; if (w.pkgs) c.exit(0, 'ok\n'); else c.exit(1, '', 'ModuleNotFoundError'); }
      return c;
    }
    if (name === 'python.exe') {
      setTimeout(() => c.stdout.emit('data', Buffer.from('{"type":"ready","protocol":1}\n')), 1);
      c.on('stdin', (text) => {
        for (const line of String(text).split('\n').filter(Boolean)) {
          const req = JSON.parse(line);
          const send = (o) => c.stdout.emit('data', Buffer.from(`${JSON.stringify({ id: req.id, ...o })}\n`));
          if (req.cmd === 'ping') send({ type: 'result', result: { protocol: 1 } });
          else if (req.cmd === 'selftest') {
            const cuda = /cu134/.test(w.torch || '');
            send({ type: 'result', result: { device: cuda ? 'cuda' : 'cpu', gpu: cuda ? SPARK : null, torch: w.torch.split(' ')[0], cuda: cuda ? '13.4' : null, speed: cuda ? 20 : 2 } });
          } else send({ type: 'error', code: 'bad-request', message: 'Unknown command' });
        }
      });
      return c;
    }
    throw Object.assign(new Error(`spawn ${bin} ENOENT`), { code: 'ENOENT' });
  };
  w.runtime = (extra = {}) => createRemixRuntime({
    dataDir: root, runtimeDir: path.join(root, 'rt'), spawnImpl: w.spawn, platform: 'win32', arch: 'arm64',
    env: { PATH: '', UV_INDEX_URL: 'https://mirror.invalid/simple', PIP_INDEX_URL: 'https://mirror.invalid/simple', KEEP_ME: '1' },
    findUv: async () => path.join(root, 'bin', 'uv.exe'), setPriorityImpl: () => {},
    hardwareProfile: async () => ({ osArch: 'arm64', emulated: false, gpus: [{ name: SPARK, vendor: 'nvidia' }] }),
    ...extra,
  });
  return w;
}

const finished = (rt) => waitFor(() => { const s = rt.setupState(); return s.state !== 'running' ? s : null; });

describe('remix engine setup on Windows on ARM', () => {
  test('NVIDIA’s torch through --extra-index-url, demucs without sphn, no pedalboard, ARM64 Python', async () => {
    const root = await tmp();
    const w = woaLaptop(root);
    const rt = w.runtime();
    const before = await rt.state();
    assert.equal(before.variant, 'cu134-woa');
    assert.equal(before.emulated, false);
    assert.equal(before.effects, 'reduced');
    rt.setup();
    const done = await finished(rt);
    assert.equal(done.state, 'done', JSON.stringify(done.error));
    assert.equal(done.test.device, 'cuda');
    assert.equal(done.test.effects, 'reduced');
    const torch = w.calls.filter((c) => c.step === 'torch');
    assert.equal(torch.length, 1);
    assert.ok(torch[0].args.includes('--extra-index-url'));
    assert.equal(torch[0].args[torch[0].args.indexOf('--extra-index-url') + 1], NVIDIA_WOA_INDEX);
    assert.ok(!torch[0].args.includes('--index-url'), 'PyPI stays the default index');
    assert.ok(torch[0].args.includes('torch==2.14.0+cu134'));
    const pkgs = w.calls.filter((c) => c.step === 'packages');
    assert.equal(pkgs.length, 2);
    assert.deepEqual(pkgs[0].args.slice(-2), ['--no-deps', 'demucs>=4.1,<5']);
    assert.ok(!pkgs.some((c) => c.args.some((a) => /pedalboard|sphn/.test(a))));
    // A second press finds everything in place: the packages probe does not ask for pedalboard.
    rt.setup();
    assert.equal((await finished(rt)).state, 'done');
    assert.equal(w.calls.filter((c) => c.step === 'packages').length, 2, 'nothing reinstalled');
    assert.ok(w.probes.length > 0 && w.probes.every((code) => !/pedalboard/.test(code)));
    const py = w.calls.find((c) => c.step === 'python');
    assert.ok(py.args.includes('cpython-3.12-windows-aarch64-none'));
    // Index and interpreter overrides from the environment never reach uv; everything else does.
    assert.equal(py.env.UV_INDEX_URL, undefined);
    assert.equal(py.env.PIP_INDEX_URL, undefined);
    assert.equal(py.env.KEEP_ME, '1');
    const marker = JSON.parse(await readFile(path.join(root, 'rt', 'runtime.json'), 'utf8'));
    assert.equal(marker.variant, 'cu134-woa');
    assert.equal(marker.torchFallback, undefined);
    rt.stop();
  });

  test('NVIDIA’s torch fails to install: the processor build, recorded at setup and kept on the next press', async () => {
    const root = await tmp();
    const w = woaLaptop(root, { smi: false, woaTorchFails: true });
    const rt = w.runtime();
    rt.setup();
    const done = await finished(rt);
    assert.equal(done.state, 'done', JSON.stringify(done.error));
    assert.equal(done.fallback, 'cpu');
    assert.equal(done.test.device, 'cpu');
    const torch = w.calls.filter((c) => c.step === 'torch');
    assert.equal(torch.length, 2);
    assert.ok(torch[0].args.includes(NVIDIA_WOA_INDEX), 'the NVIDIA card from the system list counts without nvidia-smi');
    assert.ok(torch[1].args.includes(TORCH_INDEX.cpu));
    const state = await rt.state();
    assert.equal(state.torchFallback, 'cpu');
    assert.match(runtimeView(state).result, /Install the latest NVIDIA RTX Spark driver/);
    assert.match(runtimeView(state).result, /Studio effects are reduced/);
    rt.setup();
    const again = await finished(rt);
    assert.equal(again.state, 'done');
    assert.equal(w.calls.filter((c) => c.step === 'torch').length, 2, 'no new attempt at the big download');
    rt.stop();
  });

  test('an x64 Node.js under emulation: no download, the page asks for the ARM64 Node.js', async () => {
    const root = await tmp();
    const w = woaLaptop(root);
    const rt = w.runtime({ arch: 'x64', hardwareProfile: async () => ({ osArch: 'arm64', emulated: true, gpus: [] }) });
    const state = await rt.state();
    assert.equal(state.emulated, true);
    const idle = runtimeView(state);
    assert.equal(idle.button, 'hidden');
    assert.equal(idle.kind, 'manual');
    assert.match(idle.result, /x64 Node\.js under emulation.*ARM64 Node\.js \(https:\/\/nodejs\.org\/en\/download\)/);
    rt.setup();
    const done = await finished(rt);
    assert.equal(done.state, 'manual');
    assert.equal(done.manual.reason, 'native-node');
    assert.equal(w.calls.filter((c) => c.name === 'uv.exe').length, 0, 'nothing x64 is installed');
    assert.match(runtimeView(await rt.state()).result, /ARM64 Node\.js/);
    setLanguage('hu', { doc: null });
    try { assert.match(runtimeView(await rt.state()).result, /ARM64-es Node\.js/); } finally { setLanguage('en', { doc: null }); }
  });
});
