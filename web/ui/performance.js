// Performance: Auto / High / Balanced / Low (Settings -> Performance), remembered in sonara.perf.
// Auto uses the tier the server picked from this computer's hardware (GET /api/system, server/hardware.js); when
// that is not available, a rough guess from the browser (threads, memory). The tier sets:
//  - the glass default (Lite on Low) while the user never picked one (web/ui/glass.js suggest()),
//  - the pause between background analyses of the library, so the decks keep the processor (analyzerClient.js).
// The last effective tier is kept in sonara.perfTier so web/glass-boot.js can start a slow computer in Lite.
// Pure helpers are exported for tests (test/web-performance.test.js).

import { L, onLanguageChange, t } from '../i18n/index.js';
import { h } from './dom.js';

export const PERF_KEY = 'sonara.perf';
export const PERF_TIER_KEY = 'sonara.perfTier';
export const PERF_MODES = Object.freeze(['auto', 'high', 'balanced', 'low']);
const TIERS = ['high', 'balanced', 'low'];

/** What each tier changes on this page. */
export const TIER_SETTINGS = Object.freeze({
  high: Object.freeze({ glass: 'full', analysisGapMs: 0 }),
  balanced: Object.freeze({ glass: 'full', analysisGapMs: 1500 }),
  low: Object.freeze({ glass: 'lite', analysisGapMs: 6000 }),
});

export function perfMode(value) {
  return PERF_MODES.includes(value) ? value : 'auto';
}

/** Rough tier from what the browser tells (used only when the server's profile is missing). */
export function browserTier(nav = globalThis.navigator) {
  const threads = Number(nav?.hardwareConcurrency) || 0;
  const memGB = Number(nav?.deviceMemory) || 0; // Chromium only, capped at 8
  if ((threads && threads <= 4) || (memGB && memGB < 4)) return 'low';
  if (threads >= 8 && (!memGB || memGB >= 8)) return 'high';
  return 'balanced';
}

/** The tier in effect: the user's choice, else the server's, else the browser's guess. */
export function effectiveTier(mode, system, nav) {
  if (mode !== 'auto') return mode;
  if (TIERS.includes(system?.tier)) return system.tier;
  return browserTier(nav);
}

/**
 * createPerformance({ storage, fetchSystem, glass, nav }) -> {
 *   mode(), setMode(m), tier(), system(), settings(), load() -> Promise, onChange(fn)
 * }
 */
export function createPerformance({ storage = null, fetchSystem = null, glass = null, nav = globalThis.navigator } = {}) {
  let mode = perfMode(storage?.get?.(PERF_KEY));
  let system = null;
  const listeners = new Set();
  const tier = () => effectiveTier(mode, system, nav);

  function apply() {
    const t = tier();
    storage?.set?.(PERF_TIER_KEY, t);
    glass?.suggest?.(TIER_SETTINGS[t].glass);
    for (const fn of listeners) { try { fn(t); } catch { /* a listener's own problem */ } }
  }

  apply();
  return {
    mode: () => mode,
    tier,
    system: () => system,
    settings: () => TIER_SETTINGS[tier()],
    async load() {
      if (typeof fetchSystem !== 'function') return;
      try { system = (await fetchSystem())?.system ?? null; } catch { system = null; }
      apply();
    },
    setMode(next) {
      const m = perfMode(next);
      if (m === mode) return;
      mode = m;
      storage?.set?.(PERF_KEY, m);
      apply();
    },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

/** One line about this computer, e.g. "16 threads · 31 GB · NVIDIA GeForce RTX 5070 Ti · NPU: Intel AI Boost". */
export function describeSystem(system) {
  if (!system) return '';
  const parts = [];
  if (system.cpu?.threads) parts.push(t('perf.threads', { n: system.cpu.threads }));
  if (system.ramGB) parts.push(`${Math.round(system.ramGB)} GB RAM`);
  const gpus = (system.gpus || []).filter((g) => g.discrete).map((g) => g.name);
  parts.push(...(gpus.length ? gpus : (system.gpus || []).slice(0, 1).map((g) => g.name)));
  if (system.npu?.name) parts.push(`NPU: ${system.npu.name}`);
  return parts.join(' · ');
}

/**
 * What SONARA does with the NPU: used / measured and not used / not measured yet (from the remix engine's setup),
 * plus Intel's driver hint when the NPU driver is older than recommended. '' without an NPU.
 */
export function npuText(system) {
  const npu = system?.npu;
  if (!npu) return '';
  if (npu.unsupported) return t('perf.npuUnsupported');
  const what = system.npuUsable ? t('perf.npuUsed') : system.npuFailed ? t('perf.npuFailed')
    : system.npuMeasured ? t('perf.npuSlower') : t('perf.npu');
  const driver = !npu.driverOutdated ? ''
    : t(npu.vendor === 'amd' ? 'perf.npuDriverAmd' : 'perf.npuDriver', { version: npu.driver, min: npu.minDriver });
  return [what, driver, npu.windowsOld ? t('perf.npuWindowsOld') : ''].filter(Boolean).join(' ');
}

/** The note for an x64 Node.js running emulated on an ARM64 Windows (RTX Spark, Snapdragon). '' otherwise. */
export function archText(system) {
  return system?.emulated === true ? t('perf.emulated') : '';
}

/** The Settings control: Auto / High / Balanced / Low, and what Auto found. */
export function createPerformanceSwitch(perf) {
  const buttons = PERF_MODES.map((m) => h('button.seg', {
    type: 'button', role: 'radio', dataset: { perf: m }, onclick: () => { perf.setMode(m); sync(); },
  }, L(`perf.${m}`)));
  const info = h('p.hint.perf-info', {});
  const npuNote = h('p.hint.perf-npu', {});
  const archNote = h('p.hint.perf-arch', {});
  const el = h('div.perf-switch', {},
    h('div.segmented', { role: 'radiogroup', 'aria-label': L('perf.label') }, ...buttons), info, npuNote, archNote);
  function sync() {
    const cur = perf.mode();
    for (const b of buttons) b.setAttribute('aria-checked', String(b.dataset.perf === cur));
    const sys = perf.system();
    const line = describeSystem(sys);
    info.textContent = t('perf.now', { tier: t(`perf.${perf.tier()}`) }) + (line ? ` — ${line}` : '');
    npuNote.textContent = npuText(sys);
    npuNote.hidden = !sys?.npu;
    archNote.textContent = archText(sys);
    archNote.hidden = !archNote.textContent;
  }
  perf.onChange(sync);
  onLanguageChange(sync);
  sync();
  return { el, sync };
}
