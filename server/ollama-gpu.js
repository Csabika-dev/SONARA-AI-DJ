// Where Ollama runs the planner model: on the graphics card, partly on the processor, or only on the processor.
// Ollama looks for graphics cards once, when its server starts: if the NVIDIA card was switched off then, every plan
// runs on the processor (about four times slower) until Ollama is restarted. A long context (OLLAMA_CONTEXT_LENGTH)
// can also push part of the model off the card. This module reads Ollama's GET /api/ps (read-only, ~1.5 s timeout)
// and says whether to warn. It never starts, stops or restarts Ollama.

import { isLoopbackUrl } from '../src/ai/localLlm.js';

export const GPU_CHECK_TIMEOUT_MS = 1500;
export const PLACEMENTS = Object.freeze(['gpu', 'partial', 'cpu', 'unknown']);

const sameModel = (a, b) => {
  const norm = (s) => String(s || '').toLowerCase().replace(/:latest$/, '');
  return Boolean(a) && Boolean(b) && norm(a) === norm(b);
};

/**
 * One /api/ps model entry → 'gpu' | 'partial' | 'cpu' | 'unknown'. Pure.
 * size_vram 0 → 'cpu'; 0 < size_vram < size → 'partial'; otherwise 'gpu'.
 */
export function modelPlacement(m) {
  if (!m || typeof m !== 'object') return 'unknown';
  const size = Number(m.size);
  const vram = Number(m.size_vram);
  if (!Number.isFinite(size) || size <= 0 || !Number.isFinite(vram) || vram < 0) return 'unknown';
  if (vram === 0) return 'cpu';
  if (vram < size) return 'partial';
  return 'gpu';
}

/**
 * The /api/ps reply → { placement, model, size?, sizeVram? }. With `model`, only that loaded model counts; without
 * it, the first loaded model. No loaded model (or not the selected one) → 'unknown'. Pure.
 */
export function psPlacement(body, model = null) {
  const list = Array.isArray(body?.models) ? body.models.filter((m) => m && typeof m === 'object') : [];
  const entry = model ? list.find((m) => sameModel(m.name, model) || sameModel(m.model, model)) : list[0];
  if (!entry) return { placement: 'unknown', model: model || null };
  const placement = modelPlacement(entry);
  return {
    placement,
    model: String(entry.name || entry.model || model || '') || null,
    ...(placement === 'unknown' ? {} : { size: Number(entry.size), sizeVram: Number(entry.size_vram) }),
    ...(Number.isInteger(entry.context_length) && entry.context_length > 0 ? { contextLength: entry.context_length } : {}),
  };
}

/** True when the hardware profile lists an NVIDIA graphics card. */
export function hasNvidia(profile) {
  return Array.isArray(profile?.gpus) && profile.gpus.some((g) => g?.vendor === 'nvidia');
}

/** placement + NVIDIA present → the warning to show ('cpu' | 'partial') or null. Pure. */
export function gpuWarning(placement, nvidia) {
  if (!nvidia) return null;
  return placement === 'cpu' || placement === 'partial' ? placement : null;
}

function withTimeout(promise, ms, fallback) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => { timer = setTimeout(() => resolve(fallback), ms); timer.unref?.(); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * createOllamaGpuCheck({ fetchImpl, hardware, timeoutMs, now, log }) → {
 *   check({ url, model }) → Promise<GpuInfo>, never throws, bounded by timeoutMs,
 *   last() → GpuInfo | null (the latest result, for a status reply that must not wait),
 * }
 * GpuInfo = { placement: 'gpu'|'partial'|'cpu'|'unknown', model, nvidia: boolean, warning: 'cpu'|'partial'|null,
 *             checkedAt, size?, sizeVram?, error?, stale? }
 * stale: true → no model is loaded right now; this is the last warning seen for the same model (not confirmed fixed).
 * `hardware`: server/hardware.js ({ profile() }) or null (then no NVIDIA is known and nothing is ever warned).
 */
export function createOllamaGpuCheck({ fetchImpl = globalThis.fetch, hardware = null, timeoutMs = GPU_CHECK_TIMEOUT_MS, now = Date.now, log = () => {}, power = null } = {}) {
  let latest = null;
  let lastLogged = null;
  let warned = null; // the latest fresh result with a warning, shown while the model is unloaded
  // The first hardware probe can take several seconds (longer than one check waits); the profile is cached, so start
  // it now and later checks get the answer at once.
  if (hardware && typeof hardware.profile === 'function') Promise.resolve().then(() => hardware.profile()).catch(() => {});

  async function readPs(url) {
    if (!isLoopbackUrl(url)) return { error: 'not a local address' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetchImpl(`${url.replace(/\/+$/, '')}/api/ps`, { method: 'GET', headers: { Accept: 'application/json' }, signal: controller.signal });
      if (!res?.ok) return { error: 'unexpected reply' };
      const body = await res.json();
      return body && typeof body === 'object' ? { body } : { error: 'unexpected reply' };
    } catch {
      return { error: controller.signal.aborted ? 'timed out' : 'not running' };
    } finally {
      clearTimeout(timer);
    }
  }

  async function nvidiaPresent() {
    if (!hardware || typeof hardware.profile !== 'function') return false;
    return hasNvidia(await withTimeout(hardware.profile(), timeoutMs, null));
  }

  async function check({ url, model = null } = {}) {
    let fresh;
    try {
      const [ps, nvidia, onPower] = await Promise.all([
        readPs(url), nvidiaPresent(),
        typeof power === 'function' ? withTimeout(power(), timeoutMs, 'unknown') : 'unknown',
      ]);
      const base = ps.body ? psPlacement(ps.body, model) : { placement: 'unknown', model: model || null, error: ps.error };
      // power: 'battery' explains a 'cpu' warning (the card is off on battery); contextLength a 'partial' one.
      fresh = { ...base, nvidia, warning: gpuWarning(base.placement, nvidia), power: onPower, checkedAt: now() };
    } catch {
      fresh = { placement: 'unknown', model: model || null, nvidia: false, warning: null, checkedAt: now(), error: 'check failed' };
    }
    // Ollama unloads an idle model after about 5 minutes: then /api/ps says nothing, which does not mean the problem is
    // gone. Keep the last warning for the same model until a check sees where the model runs again (or the model changes).
    if (fresh.placement !== 'unknown') warned = fresh.warning ? fresh : null;
    else if (warned && model && !sameModel(warned.model, model)) warned = null;
    latest = fresh.placement === 'unknown' && warned ? { ...warned, stale: true } : fresh;

    // Log once per new warning; only a known placement without a warning counts as fixed.
    if (fresh.warning) {
      const key = `${fresh.warning}|${fresh.model}`;
      if (key !== lastLogged) {
        log('warn', fresh.warning === 'cpu'
          ? `Ollama runs ${fresh.model} on the processor, not the NVIDIA graphics card: plans are slow. Quit Ollama and open it again so it finds the card.`
          : `Ollama runs ${fresh.model} partly on the processor: the model does not fit in graphics memory (a smaller model or a shorter OLLAMA_CONTEXT_LENGTH helps).`);
      }
      lastLogged = key;
    } else if (fresh.placement !== 'unknown') {
      lastLogged = null;
    }
    return latest;
  }

  return { check, last: () => latest };
}
