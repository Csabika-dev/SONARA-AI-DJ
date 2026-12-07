// The one model the on-device planner downloads, pinned by commit, size and SHA-256 (values read from the
// Hugging Face API for the pinned commit). Pure JavaScript: localPlanner.js, the setup card and node:test use it.
//
// Qwen2.5 1.5B Instruct, Q4_0 GGUF, from Qwen's own repository (Apache-2.0). Q4_0 is the quantisation both
// accelerators in llama.cpp handle: the Hexagon NPU backend and the Adreno OpenCL GPU backend; the CPU runs it too.

export const MODEL = Object.freeze({
  id: 'qwen2.5-1.5b-instruct-q4_0',
  name: 'Qwen2.5 1.5B Instruct',
  quant: 'Q4_0',
  file: 'qwen2.5-1.5b-instruct-q4_0.gguf',
  url: 'https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/91cad51170dc346986eccefdc2dd33a9da36ead9/qwen2.5-1.5b-instruct-q4_0.gguf',
  sizeBytes: 1066227232,
  sha256: 'dcd819ff094852c38faba6873d8ff0c9d51eadb2844539e52042ae5d647bbfdb',
  license: 'Apache-2.0',
  page: 'https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF',
});

/**
 * Hosts the download may start at. huggingface.co answers with an HTTPS redirect to its own CDN (*.hf.co); the
 * downloaded bytes are trusted only after the size and SHA-256 check, wherever the redirect led.
 */
export const MODEL_HOSTS = Object.freeze(['huggingface.co']);

/** Phones below this much RAM are not offered the on-device AI (a "6 GB" phone reports about 5.5 GiB). */
export const MIN_RAM_BYTES = 5 * 1024 ** 3;

/** Free space kept on top of the model when checking the disk before a download. */
export const DISK_MARGIN_BYTES = 200 * 1024 ** 2;

/** True for an https:// URL on one of MODEL_HOSTS (no credentials, default port). */
export function isAllowedModelUrl(url, hosts = MODEL_HOSTS) {
  if (typeof url !== 'string') return false;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === 'https:' && !u.username && !u.password && (u.port === '' || u.port === '443')
    && hosts.includes(u.hostname.toLowerCase());
}

/** Bytes -> "1.07 GB" (decimal, like Android's storage screen). */
export function formatGb(bytes) {
  return `${(Math.max(0, Number(bytes) || 0) / 1e9).toFixed(2)} GB`;
}
