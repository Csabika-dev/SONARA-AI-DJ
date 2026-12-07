// What this computer can do, so SONARA picks its own quality settings:
//  - processor threads, memory, graphics cards and AI accelerators (NPU: Intel AI Boost, AMD Ryzen AI, Qualcomm
//    Hexagon, Apple Neural Engine),
//  - a tier ('high' | 'balanced' | 'low') and what it means: how many threads the remix engine may use while a
//    set plays, how much the page animates, how much room background analysis leaves the decks.
// Detection runs once per server start (one short, fixed system query on Windows; nothing is downloaded or
// installed) and the result never contains paths, user names or serial numbers. On Windows it also reads the NPU's
// driver version: Intel's NPU driver before NPU_MIN_DRIVER.intel is much slower, and the page suggests updating it
// (SONARA never installs drivers). Whether the NPU is used (`npuUsable`) is not guessed: it is what the remix engine's
// setup chose (server/remix/runtime.js: graphics first, the NPU only when it was faster than the processor).
// NPUs are classified by their PCI ID (vendor + device), never by name: an AMD XDNA1 NPU (Ryzen 7040/8040) is found
// but cannot run this kind of AI, and the page says so. The processor architecture is read from the system too:
// Windows on ARM runs x64 programs under emulation, and an x64 Node.js there reports 'x64' although the machine
// (an NVIDIA RTX Spark laptop, a Snapdragon) is ARM64: that Node cannot use the graphics for remixing.

import os from 'node:os';
import { readdir, readFile } from 'node:fs/promises';
import { spawn as nodeSpawn } from 'node:child_process';

export const TIERS = Object.freeze(['high', 'balanced', 'low']);
const PROBE_TIMEOUT_MS = 8000;
const NAME_MAX = 80;

// One fixed query (no user input reaches it): display adapters (name + PCI ID), Windows "Compute accelerator"
// devices (NPUs) with their driver and PCI ID, and the processor architecture (Win32_Processor: 12 = ARM64; the
// same check Ollama's Windows build uses, because .NET's OSArchitecture can report X64 under emulation).
// Only the vendor and device numbers are kept from a PCI ID: the instance part after them is never stored.
const WIN_QUERY = [
  '$ErrorActionPreference="SilentlyContinue";',
  '$g=@(Get-CimInstance Win32_VideoController | ForEach-Object { [pscustomobject]@{name=$_.Name;pnp=$_.PNPDeviceID} });',
  '$n=@(Get-CimInstance Win32_PnPEntity -Filter "PNPClass=\'ComputeAccelerator\'" | ForEach-Object { $_.Name });',
  '$d=@(Get-CimInstance Win32_PnPSignedDriver -Filter "DeviceClass=\'COMPUTEACCELERATOR\'" | ForEach-Object { [pscustomobject]@{name=$_.DeviceName;version=$_.DriverVersion;hw=$_.HardwareID} });',
  '$a=(Get-CimInstance Win32_Processor | Select-Object -First 1).Architecture;',
  '[pscustomobject]@{gpus=$g;npus=$n;drivers=$d;arch=$a} | ConvertTo-Json -Compress -Depth 3',
].join(' ');

/** Win32_Processor.Architecture → Node's names (12 = ARM64 even when this Node is x64 under emulation). */
const WIN_ARCH = Object.freeze({ 0: 'ia32', 5: 'arm', 9: 'x64', 12: 'arm64' });
/** NVIDIA RTX Spark (N1/N1X) graphics: memory is shared with the processor (labelling only, NVIDIA's porting guide). */
const NVIDIA_UNIFIED_DEVICES = Object.freeze(['2E03', '2E13', '2E06']);
/** Windows 11 23H2: the oldest Windows the vendors' NPU software supports. */
export const NPU_MIN_WINDOWS_BUILD = 22631;

/**
 * The oldest NPU driver the vendor recommends (Intel: 32.0.100.4841, older ones run models much slower; AMD XDNA2:
 * 32.0.203.280, the floor of AMD's Ryzen AI software).
 */
export const NPU_MIN_DRIVER = Object.freeze({ intel: '32.0.100.4841', amd: '32.0.203.280' });

/**
 * NPU families by PCI ID (vendor:device). Intel from the Linux ivpu driver's ID list, AMD from the amdxdna driver.
 * AMD's revisions overlap between chips, so only the family is named.
 */
const NPU_PCI = Object.freeze({
  '8086:7D1D': 'npu37xx', '8086:AD1D': 'npu37xx', '8086:643E': 'npu40xx', '8086:B03E': 'npu50xx', '8086:FD3E': 'npu50xx', '8086:D71D': 'npu60xx',
  '1022:1502': 'xdna1', '1022:17F0': 'xdna2',
});
/** Families that are found but that no vendor software runs language or separation models on. */
export const NPU_UNSUPPORTED = Object.freeze(['xdna1']);

/** 'PCI\\VEN_8086&DEV_7D1D&SUBSYS_…' (or a list of them) → { vendorId, deviceId } | null. Nothing else is kept. */
export function parsePciId(hardwareId) {
  for (const id of Array.isArray(hardwareId) ? hardwareId : [hardwareId]) {
    const m = /VEN_([0-9A-Z]{4})&DEV_([0-9A-F]{4})/i.exec(String(id ?? ''));
    if (m) return { vendorId: m[1].toUpperCase(), deviceId: m[2].toUpperCase() };
  }
  return null;
}

/** PCI ID → { vendor: 'intel'|'amd'|'qualcomm'|'other', family: string|null } | null. Never from the device name. */
export function classifyNpu(pci) {
  if (!pci) return null;
  const vendor = pci.vendorId === '8086' ? 'intel' : pci.vendorId === '1022' ? 'amd' : pci.vendorId === 'QCOM' ? 'qualcomm' : 'other';
  const family = NPU_PCI[`${pci.vendorId}:${pci.deviceId}`] || (vendor === 'qualcomm' ? 'hexagon' : null);
  return { vendor, family };
}

/** '10.0.22631' → 22631 | null. */
export function windowsBuild(release) {
  const m = /^10\.0\.(\d+)/.exec(String(release ?? ''));
  return m ? Number(m[1]) : null;
}

/** 'aarch64' / 'arm64' / 'x86_64' / 'AMD64' … → Node's 'arm64' | 'x64' | 'ia32' | 'arm' | null. */
export function normalizeArch(machine) {
  const m = String(machine ?? '').trim().toLowerCase();
  if (m === 'aarch64' || m === 'arm64') return 'arm64';
  if (m === 'x86_64' || m === 'amd64' || m === 'x64') return 'x64';
  if (/^i[3-6]86$|^x86$|^ia32$/.test(m)) return 'ia32';
  if (/^arm/.test(m)) return 'arm';
  return null;
}

/** Compares dotted version numbers ('32.0.100.3159' < '32.0.100.4841'). → -1 | 0 | 1, or null when unreadable. */
export function compareVersions(a, b) {
  const pa = String(a ?? '').split('.');
  const pb = String(b ?? '').split('.');
  if (![...pa, ...pb].every((x) => /^\d{1,9}$/.test(x))) return null;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = Number(pa[i] ?? 0) - Number(pb[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * The NPU with its driver: { name, vendor?, family?, unsupported?, windowsOld?, driver?, minDriver?, driverOutdated? }.
 * `hardwareId` (the PCI ID) names the vendor and family; without it an Intel name still gets Intel's driver hint.
 * `windowsBuild` below NPU_MIN_WINDOWS_BUILD marks `windowsOld` (the vendors' NPU software needs Windows 11 23H2).
 */
export function describeNpu(name, driver, { hardwareId, windowsBuild: build } = {}) {
  const npu = { name };
  const kind = classifyNpu(parsePciId(hardwareId));
  if (kind) {
    npu.vendor = kind.vendor;
    if (kind.family) npu.family = kind.family;
    if (NPU_UNSUPPORTED.includes(kind.family)) npu.unsupported = true;
  }
  if (Number.isInteger(build) && build < NPU_MIN_WINDOWS_BUILD) npu.windowsOld = true;
  const version = String(driver ?? '').trim();
  if (!/^\d+(\.\d+){1,4}$/.test(version)) return npu;
  npu.driver = version;
  const vendor = kind?.vendor || (/intel|ai boost/i.test(name) ? 'intel' : null);
  // AMD's floor applies to XDNA2 only: XDNA1 is unsupported whatever the driver.
  const min = vendor === 'intel' ? NPU_MIN_DRIVER.intel : vendor === 'amd' && kind?.family === 'xdna2' ? NPU_MIN_DRIVER.amd : null;
  if (min) {
    npu.minDriver = min;
    npu.driverOutdated = compareVersions(version, min) === -1;
  }
  return npu;
}

/**
 * What the remix engine's setup measured on the NPU (runtime.accel.npu) and the device it stored (runtime.device)
 * → { npuUsable, npuMeasured, npuFailed }. Used only when the setup chose it; failed when it was there but did not run
 * or returned wrong results.
 */
export function npuMeasurement(npu, device = null) {
  if (!npu || typeof npu !== 'object') return { npuUsable: false, npuMeasured: false, npuFailed: false };
  const measured = npu.present !== false;
  return { npuUsable: device === 'npu' && npu.ok === true, npuMeasured: measured, npuFailed: measured && npu.ok !== true };
}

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
    // Set from the remix engine's measurement (createHardware's `measured`), never assumed from the name.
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

const arr = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]);
const list = (v) => arr(v).map(clean).filter(Boolean);

/** Display adapters from the query: names (older shape) or { name, pnp } → { name, pci }[]. */
function winGpus(v) {
  return arr(v).map((g) => (g && typeof g === 'object' ? { name: clean(g.name), pci: parsePciId(g.pnp) } : { name: clean(g), pci: null }))
    .filter((g) => g.name);
}

/** Linux NVIDIA cards from the driver's /proc files (no program is started): 'Model: NVIDIA GB10' → names. */
async function linuxNvidia(readdirImpl, readFileImpl) {
  const base = '/proc/driver/nvidia/gpus';
  let buses;
  try { buses = await readdirImpl(base); } catch { return []; }
  const names = [];
  for (const bus of buses.slice(0, 8)) {
    if (!/^[0-9a-f:.]+$/i.test(String(bus))) continue;
    try {
      const m = /^Model:\s*(.+)$/m.exec(String(await readFileImpl(`${base}/${bus}/information`, 'utf8')));
      if (m) names.push(clean(/nvidia/i.test(m[1]) ? m[1] : `NVIDIA ${m[1]}`));
    } catch { /* unreadable */ }
  }
  return names.filter(Boolean);
}

/** NPU family names for the page (Linux has no device name to show). */
const NPU_FAMILY_NAMES = Object.freeze({
  npu37xx: 'Intel AI Boost NPU', npu40xx: 'Intel AI Boost NPU', npu50xx: 'Intel AI Boost NPU', npu60xx: 'Intel AI Boost NPU',
  xdna1: 'AMD Ryzen AI NPU', xdna2: 'AMD Ryzen AI NPU',
});

/**
 * Linux: the first kernel accel device (intel_vpu, amdxdna, …) with its PCI ID from sysfs ('0x8086' / '0x7d1d'), no
 * program started → describeNpu record | null. The driver version is not read here (the kernel driver has none).
 */
async function linuxNpu(readdirImpl, readFileImpl) {
  let accel;
  try { accel = await readdirImpl('/sys/class/accel'); } catch { return null; }
  const names = (Array.isArray(accel) ? accel : []).filter((n) => /^accel\d{1,3}$/.test(String(n))).sort();
  if (!names.length) return accel?.length ? { name: 'NPU' } : null;
  const hex = async (f) => {
    try {
      const m = /^0x([0-9a-f]{4})\s*$/i.exec(String(await readFileImpl(f, 'utf8')));
      return m ? m[1].toUpperCase() : null;
    } catch { return null; }
  };
  const dev = `/sys/class/accel/${names[0]}/device`;
  const [vendorId, deviceId] = [await hex(`${dev}/vendor`), await hex(`${dev}/device`)];
  const hardwareId = vendorId && deviceId ? `PCI\\VEN_${vendorId}&DEV_${deviceId}` : null;
  const kind = classifyNpu(parsePciId(hardwareId));
  return describeNpu((kind?.family && NPU_FAMILY_NAMES[kind.family]) || 'NPU', null, { hardwareId });
}

async function probeDevices({ platform, arch, spawnImpl, readdirImpl, readFileImpl, osImpl }) {
  const machineArch = () => { try { return normalizeArch(osImpl.machine?.()); } catch { return null; } };
  if (platform === 'win32') {
    const r = await runJson(spawnImpl, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_QUERY]);
    const gpus = winGpus(r?.gpus);
    const osArch = WIN_ARCH[r?.arch] ?? null;
    const npus = list(r?.npus).filter((n) => NPU_NAME.test(n));
    if (!npus[0]) return { gpus, npu: null, osArch };
    const drivers = arr(r?.drivers).filter((d) => d && typeof d === 'object');
    const own = drivers.find((d) => clean(d.name) === npus[0]) || drivers.find((d) => NPU_NAME.test(clean(d.name)));
    let build = null;
    try { build = windowsBuild(osImpl.release?.()); } catch { build = null; }
    return { gpus, npu: describeNpu(npus[0], own?.version, { hardwareId: own?.hw, windowsBuild: build }), osArch };
  }
  if (platform === 'darwin') {
    return arch === 'arm64'
      ? { gpus: [{ name: 'Apple GPU', pci: null }], npu: { name: 'Apple Neural Engine' }, osArch: 'arm64' }
      : { gpus: [], npu: null, osArch: machineArch() };
  }
  // Linux: kernel accel devices (intel_vpu, amdxdna, qaic) and NVIDIA cards (DGX Spark's GB10 among them) from the
  // driver's /proc files. Everything else about the GPU is left to the remix engine's own nvidia-smi probe.
  const npu = await linuxNpu(readdirImpl, readFileImpl);
  const gpus = (await linuxNvidia(readdirImpl, readFileImpl)).map((name) => ({ name, pci: null }));
  return { gpus, npu, osArch: machineArch() };
}

/**
 * createHardware({ platform, arch, osImpl, spawnImpl, measured }) → { profile() → Promise<HardwareProfile> } (the
 * probe is cached; `npuUsable` / `npuMeasured` / `npuFailed` follow `measured()`: { npu: the remix engine's last NPU measurement,
 * device: the device its setup stored } or null).
 */
export function createHardware({
  platform = process.platform,
  arch = process.arch,
  osImpl = os,
  spawnImpl = nodeSpawn,
  readdirImpl = readdir,
  readFileImpl = readFile,
  measured = () => null,
} = {}) {
  let cached = null;
  async function profile() {
    const base = await probe();
    let m = null;
    try { m = measured(); } catch { m = null; }
    return base.npu ? { ...base, ...npuMeasurement(m?.npu, m?.device) } : base;
  }
  function probe() {
    if (!cached) {
      cached = (async () => {
        const cpus = osImpl.cpus?.() || [];
        const threads = (typeof osImpl.availableParallelism === 'function' ? osImpl.availableParallelism() : 0) || cpus.length || 1;
        const ramGB = Math.round((osImpl.totalmem() / 1024 ** 3) * 10) / 10;
        let devices = { gpus: [], npu: null, osArch: null };
        try { devices = await probeDevices({ platform, arch, spawnImpl, readdirImpl, readFileImpl, osImpl }); } catch { /* keep empty */ }
        const gpus = devices.gpus.map((g) => ({ name: g.name, vendor: gpuVendor(g.name), pci: g.pci })).filter((g) => g.vendor !== 'virtual');
        const hw = { threads, ramGB, gpus, npu: devices.npu, platform, arch };
        const osArch = devices.osArch || null;
        return {
          cpu: { name: clean(cpus[0]?.model) || null, threads },
          ramGB,
          gpus: gpus.map(({ pci, ...g }) => ({
            ...g, discrete: isDiscrete(g),
            ...(pci?.vendorId === '10DE' && NVIDIA_UNIFIED_DEVICES.includes(pci.deviceId) ? { unified: true } : {}),
          })),
          npu: devices.npu,
          // arch: this Node.js; osArch: the machine. An x64 Node on an ARM64 Windows runs emulated (no GPU for remixing).
          arch,
          osArch,
          emulated: osArch === 'arm64' && arch !== 'arm64',
          ...decideProfile(hw),
        };
      })();
    }
    return cached;
  }
  return { profile };
}
