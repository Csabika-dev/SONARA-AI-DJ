// What this computer can do, so SONARA picks its own quality settings:
//  - processor threads, memory, graphics cards and AI accelerators (NPU: Intel AI Boost, AMD Ryzen AI, Qualcomm
//    Hexagon, Apple Neural Engine),
//  - a tier ('high' | 'balanced' | 'low') and what it means: how many threads the remix engine may use while a
//    set plays, how much the page animates, how much room background analysis leaves the decks.
// Detection runs once per server start (one short, fixed system query on Windows; nothing is downloaded or
// installed) and the result never contains paths, user names or serial numbers.

import os from 'node:os';
import { readdir } from 'node:fs/promises';
import { spawn as nodeSpawn } from 'node:child_process';

export const TIERS = Object.freeze(['high', 'balanced', 'low']);
const PROBE_TIMEOUT_MS = 8000;
const NAME_MAX = 80;

// One fixed query (no user input reaches it): display adapters and Windows "Compute accelerator" devices (NPUs).
const WIN_QUERY = [
  '$ErrorActionPreference="SilentlyContinue";',
  '$g=@(Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name });',
  '$n=@(Get-CimInstance Win32_PnPEntity -Filter "PNPClass=\'ComputeAccelerator\'" | ForEach-Object { $_.Name });',
  '[pscustomobject]@{gpus=$g;npus=$n} | ConvertTo-Json -Compress',
].join(' ');

const NPU_NAME = /\b(npu|ai boost|neural|ryzen ai|ipu|hexagon|xdna)\b/i;

function clean(name) {
  return String(name ?? '').replace(/\(R\)|\(TM\)|\(C\)/gi, '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
}

export function gpuVendor(name) {
  const n = String(name).toLowerCase();
  if (/nvidia|geforce|quadro|rtx|gtx/.test(n)) return 'nvidia';
  if (/\bamd\b|radeon/.test(n)) return 'amd';
  if (/intel|arc\b|iris|uhd graphics/.test(n)) return 'intel';
  if (/apple/.test(n)) return 'apple';
  if (/qualcomm|adreno/.test(n)) return 'qualcomm';
  if (/microsoft basic|remote display|virtual|parsec|vmware|virtualbox|hyper-v/.test(n)) return 'virtual';
  return 'other';
}

/** A dedicated graphics card worth running models on (integrated Intel UHD/Iris and virtual adapters are not). */
export function isDiscrete(gpu) {
  if (gpu.vendor === 'nvidia') return true;
  if (gpu.vendor === 'amd') return !/radeon\(tm\)? graphics$|vega \d+ graphics|radeon \d{3}m/i.test(gpu.name);
  if (gpu.vendor === 'intel') return /\barc\b/i.test(gpu.name); // Arc (incl. Arc 140T/130T iGPUs: XMX units)
  return gpu.vendor === 'apple';
}

/**
 * The tier and what follows from it. Pure, for tests.
 * @param {{ threads:number, ramGB:number, gpus:{name,vendor}[], npu:{name}|null, platform:string, arch:string }} hw
 */
export function decideProfile(hw) {
  const threads = Math.max(1, Math.floor(hw.threads) || 1);
  const ramGB = Number.isFinite(hw.ramGB) ? hw.ramGB : 0;
  const appleSilicon = hw.platform === 'darwin' && hw.arch === 'arm64';
  const strongGpu = appleSilicon || hw.gpus.some((g) => isDiscrete(g));
  let tier;
  if (threads <= 4 || ramGB < 8) tier = 'low';
  else if (threads >= 8 && ramGB >= 16 && strongGpu) tier = 'high';
  else tier = 'balanced';

  // The remix engine (Demucs) runs below normal priority, but on the processor it still competes with the decks
  // for cores: leave two (one on a small machine) for playback and the page.
  const reserve = threads <= 4 ? 1 : 2;
  const remixThreads = Math.max(1, Math.min(threads - reserve, 16));

  return {
    tier,
    settings: {
      remixThreads,
      glass: tier === 'low' ? 'lite' : 'full',
      // Pause between background analyses of the library (ms): the decks get the processor back in between.
      analysisGapMs: tier === 'low' ? 6000 : tier === 'balanced' ? 1500 : 0,
    },
    // No model SONARA runs today (Demucs through PyTorch, Ollama) can use an NPU: reported, not used.
    npuUsable: false,
  };
}

function runJson(spawnImpl, bin, args) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    let child;
    const finish = (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => { try { child?.kill(); } catch { /* gone */ } finish(null); }, PROBE_TIMEOUT_MS);
    timer.unref?.();
    try {
      child = spawnImpl(bin, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { finish(null); return; }
    child.stdout?.on('data', (d) => { if (out.length < 64_000) out += d; });
    child.on('error', () => finish(null));
    child.on('close', () => { try { finish(JSON.parse(out)); } catch { finish(null); } });
  });
}

const list = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]).map(clean).filter(Boolean);

async function probeDevices({ platform, arch, spawnImpl, readdirImpl }) {
  if (platform === 'win32') {
    const r = await runJson(spawnImpl, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_QUERY]);
    const npus = list(r?.npus).filter((n) => NPU_NAME.test(n));
    return { gpus: list(r?.gpus), npu: npus[0] ? { name: npus[0] } : null };
  }
  if (platform === 'darwin') {
    return arch === 'arm64'
      ? { gpus: ['Apple GPU'], npu: { name: 'Apple Neural Engine' } }
      : { gpus: [], npu: null };
  }
  // Linux: kernel accel devices (intel_vpu, amdxdna, qaic). GPUs are left to the remix engine's own nvidia-smi probe.
  let npu = null;
  try {
    const accel = await readdirImpl('/sys/class/accel');
    if (accel.length) npu = { name: 'NPU' };
  } catch { /* no accel class */ }
  return { gpus: [], npu };
}

/**
 * createHardware({ platform, arch, osImpl, spawnImpl }) → { profile() → Promise<HardwareProfile> } (cached).
 */
export function createHardware({
  platform = process.platform,
  arch = process.arch,
  osImpl = os,
  spawnImpl = nodeSpawn,
  readdirImpl = readdir,
} = {}) {
  let cached = null;
  function profile() {
    if (!cached) {
      cached = (async () => {
        const cpus = osImpl.cpus?.() || [];
        const threads = (typeof osImpl.availableParallelism === 'function' ? osImpl.availableParallelism() : 0) || cpus.length || 1;
        const ramGB = Math.round((osImpl.totalmem() / 1024 ** 3) * 10) / 10;
        let devices = { gpus: [], npu: null };
        try { devices = await probeDevices({ platform, arch, spawnImpl, readdirImpl }); } catch { /* keep empty */ }
        const gpus = devices.gpus.map((name) => ({ name, vendor: gpuVendor(name) })).filter((g) => g.vendor !== 'virtual');
        const hw = { threads, ramGB, gpus, npu: devices.npu, platform, arch };
        return {
          cpu: { name: clean(cpus[0]?.model) || null, threads },
          ramGB,
          gpus: gpus.map((g) => ({ ...g, discrete: isDiscrete(g) })),
          npu: devices.npu,
          ...decideProfile(hw),
        };
      })();
    }
    return cached;
  }
  return { profile };
}
