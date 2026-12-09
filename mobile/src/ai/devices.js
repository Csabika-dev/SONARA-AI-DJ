// Which accelerator the on-device planner runs on. Pure JavaScript over the list llama.rn's getBackendDevicesInfo()
// returns ({ backend, type, deviceName, maxMemorySize }), so node:test covers it.
//
// Order (the same rule as the desktop): 1) the GPU, 2) the NPU, but only when the measured self-test shows it faster
// than the processor, 3) the processor. The choice is made once by a measured self-test at setup and stored; a plan
// never switches device silently halfway through.
//
// - gpu: an OpenCL GPU (llama.cpp's OpenCL backend targets Qualcomm Adreno 7xx/8xx) or Metal on an iPhone.
// - npu: Qualcomm Hexagon HTP (llama.cpp ggml-hexagon, device names HTP0, HTP1, ...). llama.rn ships HTP
//   libraries v73 / v75 / v79 / v81 / v85: Snapdragon 8 Gen 2 and newer.
// - cpu: always there; the CPU device also reports the phone's total RAM.

export const KINDS = Object.freeze(['gpu', 'npu', 'cpu']);

/** One backend device -> 'npu' | 'gpu' | 'cpu' | null. */
export function classifyDevice(d) {
  if (!d || typeof d !== 'object') return null;
  const name = String(d.deviceName || '');
  const backend = String(d.backend || '');
  const type = String(d.type || '').toLowerCase();
  if (/^htp/i.test(name) || /hexagon|htp/i.test(backend)) return 'npu';
  if (type === 'cpu' || /^cpu$/i.test(name) || /^cpu$/i.test(backend)) return 'cpu';
  if (type === 'gpu' || type === 'igpu' || /opencl|metal|vulkan/i.test(backend)) return 'gpu';
  return null;
}

/** The phone's total RAM in bytes from the CPU device, or null when it is not reported. */
export function totalRamFrom(devices) {
  if (!Array.isArray(devices)) return null;
  const cpu = devices.find((d) => classifyDevice(d) === 'cpu');
  const bytes = Number(cpu?.maxMemorySize);
  return Number.isFinite(bytes) && bytes > 1 ? bytes : null;
}

/** Kinds the self-test measures, in preference order: present on this phone. The CPU is always a candidate. */
export function deviceOrder(devices) {
  const present = new Set((Array.isArray(devices) ? devices : []).map(classifyDevice).filter(Boolean));
  present.add('cpu');
  return KINDS.filter((k) => present.has(k));
}

/**
 * The self-test's verdict. results: { gpu?, npu?, cpu? } each { ok: boolean, tokensPerSecond: number|null }.
 * -> 'gpu' | 'npu' | 'cpu' | null (nothing worked).
 *  - a working GPU wins;
 *  - else the NPU, only when it is measurably faster than the processor (or the processor failed);
 *  - else the processor.
 */
export function chooseDevice(results) {
  const r = results && typeof results === 'object' ? results : {};
  const works = (k) => r[k]?.ok === true;
  const speed = (k) => (Number.isFinite(r[k]?.tokensPerSecond) ? r[k].tokensPerSecond : 0);
  if (works('gpu')) return 'gpu';
  if (works('npu') && (!works('cpu') || speed('npu') > speed('cpu'))) return 'npu';
  if (works('cpu')) return 'cpu';
  return null;
}

/** initLlama() options that pick the accelerator. */
export function initParamsFor(kind, devices = []) {
  if (kind === 'npu') return { devices: ['HTP*'], n_gpu_layers: 99 };
  if (kind === 'gpu') {
    const gpu = (Array.isArray(devices) ? devices : []).find((d) => classifyDevice(d) === 'gpu');
    // Flash attention off: some Adreno driver compilers crash building its kernels (llama.cpp ggml-opencl), which
    // closes the app. A 1.5B model plans fast enough without it.
    const base = { n_gpu_layers: 99, flash_attn_type: 'off' };
    return gpu?.deviceName ? { devices: [gpu.deviceName], ...base } : base;
  }
  return { n_gpu_layers: 0 };
}

/** Did the loaded context really land on the accelerator we asked for? (llama.cpp falls back silently.) */
export function confirmDevice(kind, ctx) {
  if (!ctx) return false;
  const used = Array.isArray(ctx.devices) ? ctx.devices.map(String) : [];
  if (kind === 'npu') return used.some((n) => /^htp/i.test(n));
  if (kind === 'gpu') return ctx.gpu === true || used.some((n) => !/^(htp|cpu)/i.test(n));
  return true;
}

/** Tokens per second from a llama.rn completion result (timings.predicted_per_second), else from tokens / time. */
export function tokensPerSecond(result, elapsedMs) {
  const t = result?.timings;
  if (Number.isFinite(t?.predicted_per_second) && t.predicted_per_second > 0) return t.predicted_per_second;
  const n = Number(result?.tokens_predicted ?? t?.predicted_n);
  if (Number.isFinite(n) && n > 0 && elapsedMs > 0) return (n * 1000) / elapsedMs;
  return null;
}
