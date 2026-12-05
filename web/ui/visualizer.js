// Live view visualizer: beat-reactive purple spectrum bars on a canvas: a mirrored strip in the playing deck's lane
// (the Live view), or a ring behind an artwork tile.
//
// Sources, best first:
//  - audio:     an AnalyserNode on the master output (after the limiter, see engine.visualizerTap()), when the set's
//               sound runs through Web Audio (Your music, YouTube Music full mixing);
//  - synthetic: a gentle generated spectrum driven by the track's BPM, for plain YouTube (iframe players: no audio
//               access), no engine, or a silent analyser.
// Beats: the track's BPM and position give a beat grid (phase-locked to detected onsets when audio is available);
// without a BPM, onsets in the low band (energy above its running average) trigger the pulse.
//
// Cost: one requestAnimationFrame loop that runs only while the set plays, the tab is visible and the visualizer is
// on. Every per-frame buffer is allocated once; a frame is one getByteFrequencyData, one fill, one stroked path.
// prefers-reduced-motion draws one static, dim ring and no loop. The on/off choice is kept in localStorage.
//
// Everything above createVisualizer is DOM-free and Node-testable.

import { currentAudioEngine } from '../../src/audio/engine.js';

export const VIZ_STORAGE_KEY = 'sonara.visualizer';
export const VIZ_BARS = 120;                 // bars around the ring (mirrored: left and right halves match)
export const VIZ_BANDS = VIZ_BARS / 2 + 1;   // spectrum bands: bass at the bottom of the ring, treble at the top
const MIN_BPM = 40;
const MAX_BPM = 220;
const SILENT_FALLBACK_MS = 1200;             // analyser silent this long → synthetic animation
const ATTACK_S = 0.035;
const RELEASE_S = 0.2;
const ONSET_DECAY_S = 0.16;
const LOW_BANDS = 6;                         // bands used for onset energy (≈ 40–100 Hz kick/bass)

// UI labels: English defaults, translated through web/i18n's t() under the VIZ_I18N_KEYS keys once the dictionaries
// have them (looked up at runtime, so this module works with or without web/i18n).
export const VIZ_LABELS = Object.freeze({
  toggle: 'Visualizer',
  show: 'Show the beat visualizer',
  hide: 'Hide the beat visualizer',
});
export const VIZ_I18N_KEYS = Object.freeze({ toggle: 'viz.toggle', show: 'viz.show', hide: 'viz.hide' });

/**
 * A label function over an i18n module ({ t, hasKey }): the translation when the English dictionary has the key
 * (so a missing key never shows as "viz.toggle"), else the English default.
 */
export function vizLabelFn(i18n) {
  return (name) => {
    const key = VIZ_I18N_KEYS[name];
    try {
      if (key && typeof i18n?.t === 'function' && i18n.hasKey?.(key, 'en')) return i18n.t(key);
    } catch { /* fall back */ }
    return VIZ_LABELS[name];
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------------------------------------------------

/** On unless the listener turned it off. `storage` is a Web Storage (getItem/setItem); failures mean "on". */
export function loadVisualizerEnabled(storage = globalThis.localStorage) {
  try {
    return storage?.getItem?.(VIZ_STORAGE_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function saveVisualizerEnabled(on, storage = globalThis.localStorage) {
  try { storage?.setItem?.(VIZ_STORAGE_KEY, on ? 'on' : 'off'); } catch { /* private mode or quota: in memory only */ }
}

// ---------------------------------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------------------------------

/** 'audio' when the master output can be analysed, else 'synthetic' (plain YouTube iframes never reach Web Audio). */
export function vizMode({ provider, engine } = {}) {
  if (provider === 'youtube') return 'synthetic';
  return engine && typeof engine.visualizerTap === 'function' ? 'audio' : 'synthetic';
}

/** Should the animation loop run? */
export function shouldAnimate({ enabled, hidden, running, paused, reducedMotion }) {
  return !!enabled && !hidden && !!running && !paused && !reducedMotion;
}

/** A usable BPM or null. */
export function validBpm(bpm) {
  return typeof bpm === 'number' && Number.isFinite(bpm) && bpm >= MIN_BPM && bpm <= MAX_BPM ? bpm : null;
}

/** Beat phase in [0, 1) at track position `seconds` (0 = on the beat). `offset` (s) shifts the grid. */
export function beatPhase(seconds, bpm, offset = 0) {
  if (!validBpm(bpm) || !Number.isFinite(seconds)) return 0;
  const beats = ((seconds - offset) * bpm) / 60;
  return beats - Math.floor(beats);
}

/** Pulse envelope for a beat phase: 1 on the beat, a fast exponential decay after it. */
export function pulseFromPhase(phase) {
  const p = Number.isFinite(phase) ? phase - Math.floor(phase) : 0;
  return Math.exp(-p * 7);
}

/**
 * Pull the grid offset toward an onset heard at `seconds` (the analysed track's grid is assumed to start at 0, so
 * real tracks land somewhere off-grid; a few kicks lock it). Onsets far from any beat (|error| > 0.3 beat) are ignored.
 */
export function nudgeBeatOffset(offset, seconds, bpm, gain = 0.2) {
  if (!validBpm(bpm) || !Number.isFinite(seconds)) return offset;
  const beatLen = 60 / bpm;
  let err = beatPhase(seconds, bpm, offset);
  if (err >= 0.5) err -= 1;                  // −0.5 … 0.5 beat: negative = the onset came early
  if (Math.abs(err) > 0.3) return offset;
  const next = offset + err * beatLen * gain;
  return next - Math.floor(next / beatLen) * beatLen; // keep it in [0, beatLen)
}

/**
 * Log-spaced band edges over the analyser's bins: Uint16Array [start0, end0, start1, end1, …] (end exclusive, never
 * empty, so several low bands may share one bin).
 */
export function bandRanges(binCount, sampleRate, bands = VIZ_BANDS, { minHz = 40, maxHz = 14000 } = {}) {
  const out = new Uint16Array(bands * 2);
  const nyquist = sampleRate / 2;
  const top = Math.min(maxHz, nyquist);
  const binOf = (hz) => Math.min(binCount - 1, Math.max(0, Math.floor((hz / nyquist) * binCount)));
  for (let b = 0; b < bands; b++) {
    const lo = minHz * (top / minHz) ** (b / bands);
    const hi = minHz * (top / minHz) ** ((b + 1) / bands);
    const start = binOf(lo);
    const end = Math.max(start + 1, Math.min(binCount, binOf(hi)));
    out[b * 2] = start;
    out[b * 2 + 1] = end;
  }
  return out;
}

/**
 * Byte spectrum → band levels 0…1 written into `out` (peak per band, a gentle treble lift so the top of the ring
 * moves too). Returns the mean level. No allocation.
 */
export function fillBands(bytes, ranges, out) {
  const bands = out.length;
  let sum = 0;
  for (let b = 0; b < bands; b++) {
    const start = ranges[b * 2];
    const end = ranges[b * 2 + 1];
    let peak = 0;
    for (let i = start; i < end; i++) if (bytes[i] > peak) peak = bytes[i];
    let v = (peak / 255) * (0.85 + (0.4 * b) / bands);
    if (v > 1) v = 1;
    v *= v;                                  // contrast: quiet bands stay low, hits stand out
    out[b] = v;
    sum += v;
  }
  return bands ? sum / bands : 0;
}

/** Mean of the first `n` levels (the onset energy). */
export function lowEnergy(levels, n = LOW_BANDS) {
  const m = Math.min(n, levels.length);
  let s = 0;
  for (let i = 0; i < m; i++) s += levels[i];
  return m ? s / m : 0;
}

/**
 * Generated spectrum for when there is no audio: bass-heavy, slowly drifting, breathing with the pulse. Written into
 * `out` (0…1, gentle: never above ~0.7). `t` in seconds.
 */
export function syntheticBands(out, t, pulse = 0) {
  const bands = out.length;
  for (let b = 0; b < bands; b++) {
    const x = b / bands;
    const shape = 0.12 + 0.5 * (1 - x) ** 1.6;
    const drift = 0.65 + 0.35 * Math.sin(t * 1.3 + b * 0.37) * Math.sin(t * 0.47 + b * 0.13);
    out[b] = shape * drift * (0.6 + 0.4 * pulse * (1 - 0.6 * x));
  }
  return out;
}

/** Beat-free breathing (0…1) for synthetic mode without a BPM: one slow breath every 4 s. */
export function breathe(t) {
  return 0.5 - 0.5 * Math.cos((2 * Math.PI * t) / 4);
}

/** Moves `levels` toward `target` (fast attack, slower release), frame-rate independent. No allocation. */
export function smoothLevels(levels, target, dt) {
  const a = 1 - Math.exp(-dt / ATTACK_S);
  const r = 1 - Math.exp(-dt / RELEASE_S);
  for (let i = 0; i < levels.length; i++) {
    const d = target[i] - levels[i];
    levels[i] += d * (d > 0 ? a : r);
  }
  return levels;
}

/**
 * Onset detector on a single energy value per frame: an onset is energy clearly above its running mean (mean +
 * 1.5 × mean deviation, and a floor), at most one per `refractoryMs`.
 */
export function createOnsetDetector({ refractoryMs = 280, floor = 0.06, k = 1.5, tau = 0.45 } = {}) {
  let mean = 0;
  let dev = 0;
  let lastAt = -Infinity;
  let lastFrame = null;
  return {
    update(energy, nowMs) {
      const dt = lastFrame === null ? 1 / 60 : Math.min(0.1, Math.max(0, (nowMs - lastFrame) / 1000));
      lastFrame = nowMs;
      const hit = energy > floor && energy > mean + k * dev + 0.02 && nowMs - lastAt >= refractoryMs;
      const a = 1 - Math.exp(-dt / tau);
      dev += (Math.abs(energy - mean) - dev) * a;
      mean += (energy - mean) * a;
      if (hit) lastAt = nowMs;
      return hit;
    },
    reset() { mean = 0; dev = 0; lastAt = -Infinity; lastFrame = null; },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Core: state, beat clock, analyser tap and the frame loop (no DOM)
// ---------------------------------------------------------------------------------------------------------------------

/**
 * createVisualizerCore({ render: { draw(levels, pulse, intensity), clear() }, getEngine?, raf?, caf?, enabled?,
 *   hidden?, reducedMotion? })
 *  → { setState(djState, nowMs?), setEnabled(on), setHidden(h), setReducedMotion(r), frame(nowMs), running(), mode(),
 *      levels, destroy() }
 */
export function createVisualizerCore({
  render, getEngine = currentAudioEngine,
  raf = (fn) => globalThis.requestAnimationFrame(fn), caf = (id) => globalThis.cancelAnimationFrame(id),
  now = () => globalThis.performance?.now?.() ?? Date.now(),
  enabled = true, hidden = false, reducedMotion = false,
} = {}) {
  const levels = new Float32Array(VIZ_BANDS);
  const target = new Float32Array(VIZ_BANDS);
  const onset = createOnsetDetector();
  const flags = { enabled: !!enabled, hidden: !!hidden, reducedMotion: !!reducedMotion, running: false, paused: false };
  let provider = null;
  let bpm = null;
  let anchorPos = 0;
  let anchorAt = 0;
  let trackKey = '';
  let beatOffset = 0;
  let tap = null;
  let tapEngine = null;
  let bytes = null;
  let ranges = null;
  let rafId = null;
  let last = null;
  let t = 0;
  let onsetPulse = 0;
  let lastPulse = 0;                 // pulse and intensity of the last drawn frame (redrawn while paused)
  let lastIntensity = 1;
  let silentMs = SILENT_FALLBACK_MS; // start synthetic until the analyser hears something
  let currentMode = 'synthetic';
  let destroyed = false;

  function safeEngine() {
    try { return getEngine?.() ?? null; } catch { return null; }
  }

  function releaseTap() {
    if (tap) { try { tap.release?.(); } catch { /* engine already gone */ } }
    tap = null;
    tapEngine = null;
    bytes = null;
    ranges = null;
  }

  function syncTap() {
    const engine = safeEngine();
    currentMode = vizMode({ provider, engine });
    const want = !destroyed && flags.enabled && flags.running && !flags.reducedMotion && currentMode === 'audio';
    if (!want) { releaseTap(); return; }
    if (tap && tapEngine === engine) return;
    releaseTap();
    let next = null;
    try { next = engine.visualizerTap(); } catch { next = null; }
    const analyser = next?.analyser;
    if (!analyser || typeof analyser.getByteFrequencyData !== 'function') {
      if (next) { try { next.release?.(); } catch { /* ignore */ } }
      currentMode = 'synthetic';
      return;
    }
    tap = next;
    tapEngine = engine;
    const bins = analyser.frequencyBinCount || (analyser.fftSize ? analyser.fftSize / 2 : 1024);
    bytes = new Uint8Array(bins);
    ranges = bandRanges(bins, next.sampleRate || 48000, VIZ_BANDS);
    silentMs = SILENT_FALLBACK_MS;
    onset.reset();
  }

  function animating() {
    return !destroyed && shouldAnimate(flags);
  }

  function drawStatic() {
    syntheticBands(levels, 0, 0);
    for (let i = 0; i < levels.length; i++) levels[i] *= 0.6;
    render.draw(levels, 0, 0.45);
  }

  function refresh() {
    syncTap();
    if (animating()) {
      if (rafId === null) { last = null; rafId = raf(loop); }
      return;
    }
    if (rafId !== null) { caf(rafId); rafId = null; }
    if (destroyed || !flags.running) { levels.fill(0); lastPulse = 0; lastIntensity = 1; render.clear(); return; }
    // Turned off: clear the canvas but keep the levels, so turning it back on while paused restores the same frame.
    if (!flags.enabled) { render.clear(); return; }
    if (flags.reducedMotion) { drawStatic(); return; }
    // Paused or hidden: redraw the last frame (the Live view dims it while paused). A resize clears the bitmap and
    // turning the visualizer back on starts from a cleared canvas, so this cannot rely on the old pixels.
    render.draw(levels, lastPulse, lastIntensity);
  }

  function loop(ts) {
    rafId = null;
    if (!animating()) return;
    rafId = raf(loop);
    frame(ts);
  }

  /** One frame at time `nowMs` (exported for tests; the loop calls it). */
  function frame(nowMs) {
    const dt = last === null ? 1 / 60 : Math.min(0.1, Math.max(0, (nowMs - last) / 1000));
    last = nowMs;
    t += dt;
    const pos = anchorPos + (flags.paused ? 0 : Math.max(0, (nowMs - anchorAt) / 1000));

    let audio = false;
    if (tap && bytes) {
      tap.analyser.getByteFrequencyData(bytes);
      const mean = fillBands(bytes, ranges, target);
      silentMs = mean > 0.004 ? 0 : silentMs + dt * 1000;
      audio = silentMs < SILENT_FALLBACK_MS;
    }

    if (audio) {
      if (onset.update(lowEnergy(target), nowMs)) {
        onsetPulse = 1;
        if (bpm) beatOffset = nudgeBeatOffset(beatOffset, pos, bpm);
      }
    }
    onsetPulse *= Math.exp(-dt / ONSET_DECAY_S);

    let pulse;
    if (bpm) pulse = pulseFromPhase(beatPhase(pos, bpm, beatOffset));
    else pulse = audio ? onsetPulse : 0.35 * breathe(t);

    if (!audio) syntheticBands(target, t, pulse);
    smoothLevels(levels, target, dt);
    lastPulse = pulse;
    lastIntensity = audio ? 1 : 0.7;
    render.draw(levels, lastPulse, lastIntensity);
  }

  function setState(state, nowMs = now()) {
    if (!state || typeof state !== 'object') return;
    flags.running = !!state.running && !!state.track;
    flags.paused = !!state.paused;
    provider = typeof state.provider === 'string' ? state.provider : null;
    const track = state.track;
    const key = track ? `${track.title}|${track.artist}` : '';
    if (key !== trackKey) { trackKey = key; beatOffset = 0; }
    bpm = validBpm(track?.bpm);
    anchorPos = Number.isFinite(track?.position) ? track.position : 0;
    anchorAt = nowMs;
    refresh();
  }

  return {
    setState,
    setEnabled(on) { flags.enabled = !!on; refresh(); },
    setHidden(h) { flags.hidden = !!h; refresh(); },
    setReducedMotion(r) { flags.reducedMotion = !!r; refresh(); },
    /** Re-check the engine (e.g. it was created after the Live view). */
    refresh,
    frame,
    running: () => rafId !== null,
    /** 'audio' while the analyser hears the mix, else 'synthetic'. */
    mode: () => (tap && silentMs < SILENT_FALLBACK_MS ? 'audio' : 'synthetic'),
    hasTap: () => !!tap,
    levels,
    destroy() {
      destroyed = true;
      if (rafId !== null) { caf(rafId); rafId = null; }
      releaseTap();
      render.clear();
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Canvas renderer: bars that follow the square artwork's edges, purple gradient, a soft glow that pulses
// ---------------------------------------------------------------------------------------------------------------------

export const VIZ_COLORS = Object.freeze({
  deep: '#4c1d95', base: '#6d28d9', mid: '#a855f7', tip: '#ddd6fe',
  glow: 'rgba(139, 92, 246, 0.42)', glowEdge: 'rgba(76, 29, 149, 0)',
});

/**
 * createRingRenderer(ctx2d) → { resize({ width, height, artSize, dpr }), draw(levels, pulse, intensity), clear() }
 * Sizes are CSS pixels; `artSize` is the artwork's side. Geometry and gradients are rebuilt on resize only.
 */
export function createRingRenderer(ctx, colors = VIZ_COLORS) {
  const cos = new Float32Array(VIZ_BARS);
  const sin = new Float32Array(VIZ_BARS);
  const k = new Float32Array(VIZ_BARS);     // 1 / max(|cos|, |sin|): distance factor to a square's edge
  const band = new Uint8Array(VIZ_BARS);
  for (let i = 0; i < VIZ_BARS; i++) {
    const a = Math.PI / 2 + (2 * Math.PI * i) / VIZ_BARS; // start at the bottom (y grows downward)
    cos[i] = Math.cos(a);
    sin[i] = Math.sin(a);
    k[i] = 1 / Math.max(Math.abs(cos[i]), Math.abs(sin[i]));
    band[i] = i <= VIZ_BARS / 2 ? i : VIZ_BARS - i;
  }
  const geo = { w: 0, h: 0, cx: 0, cy: 0, base: 0, minLen: 0, range: 0, barW: 0, dpr: 1, ready: false };
  let barGrad = null;
  let glowGrad = null;

  function resize({ width, height, artSize, dpr = 1 }) {
    geo.w = width;
    geo.h = height;
    geo.dpr = dpr;
    geo.cx = width / 2;
    geo.cy = height / 2;
    const half = Math.min(width, height) / 2;
    const art = Math.min(artSize || half * 1.4, half * 2);
    geo.base = art / 2 + Math.max(4, art * 0.025);
    geo.minLen = Math.max(2, art * 0.012);
    geo.range = Math.max(0, half - geo.base - geo.minLen - Math.max(3, art * 0.02));
    geo.barW = Math.max(1.5, ((4 * geo.base * 2) / VIZ_BARS) * 0.5);
    geo.ready = width > 0 && height > 0 && geo.range > 0;
    if (!geo.ready) return;
    const outer = half * Math.SQRT2;
    barGrad = ctx.createRadialGradient(geo.cx, geo.cy, geo.base, geo.cx, geo.cy, outer);
    barGrad.addColorStop(0, colors.base);
    barGrad.addColorStop(0.35, colors.mid);
    barGrad.addColorStop(1, colors.tip);
    glowGrad = ctx.createRadialGradient(geo.cx, geo.cy, art * 0.35, geo.cx, geo.cy, outer);
    glowGrad.addColorStop(0, colors.glow);
    glowGrad.addColorStop(0.55, colors.glow);
    glowGrad.addColorStop(1, colors.glowEdge);
  }

  function clear() {
    ctx.setTransform(geo.dpr, 0, 0, geo.dpr, 0, 0);
    ctx.clearRect(0, 0, geo.w, geo.h);
  }

  function draw(levels, pulse = 0, intensity = 1) {
    clear();
    if (!geo.ready) return;
    const p = pulse > 1 ? 1 : pulse < 0 ? 0 : pulse;
    // glow
    ctx.globalAlpha = (0.12 + 0.5 * p) * intensity;
    ctx.fillStyle = glowGrad;
    ctx.fillRect(0, 0, geo.w, geo.h);
    // bars: one path, one stroke
    ctx.globalAlpha = 0.55 + 0.45 * intensity;
    ctx.strokeStyle = barGrad;
    ctx.lineWidth = geo.barW;
    ctx.lineCap = 'round';
    ctx.beginPath();
    const base = geo.base * (1 + 0.02 * p);
    const boost = 1 + 0.22 * p;
    for (let i = 0; i < VIZ_BARS; i++) {
      let v = levels[band[i]] * boost;
      if (v > 1) v = 1;
      const r0 = base * k[i];
      const r1 = r0 + (geo.minLen + v * geo.range) * k[i];
      ctx.moveTo(geo.cx + cos[i] * r0, geo.cy + sin[i] * r0);
      ctx.lineTo(geo.cx + cos[i] * r1, geo.cy + sin[i] * r1);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  return { resize, draw, clear, geometry: () => ({ ...geo }) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Spectrum strip renderer: mirrored bars across a deck lane (bass left, treble right), the Live deck's moving lane
// ---------------------------------------------------------------------------------------------------------------------

/**
 * createSpectrumRenderer(ctx2d) → { resize({ width, height, dpr }), draw(levels, pulse, intensity), clear() }
 * One bar per band, mirrored around the lane's centre line. Geometry and the gradient are rebuilt on resize only;
 * a frame is one path and one stroke.
 */
export function createSpectrumRenderer(ctx, colors = VIZ_COLORS) {
  const geo = { w: 0, h: 0, cy: 0, step: 0, barW: 0, minHalf: 0, range: 0, dpr: 1, ready: false };
  let grad = null;

  function resize({ width, height, dpr = 1 }) {
    geo.w = width;
    geo.h = height;
    geo.dpr = dpr;
    geo.cy = height / 2;
    geo.step = width / VIZ_BANDS;
    geo.barW = Math.max(1, geo.step * 0.56);
    geo.minHalf = Math.max(0.75, height * 0.02);
    geo.range = Math.max(0, height / 2 - geo.minHalf - 1);
    geo.ready = width > 0 && height > 0 && geo.range > 0;
    if (!geo.ready) return;
    grad = ctx.createLinearGradient(0, 0, 0, height);
    grad.addColorStop(0, colors.tip);
    grad.addColorStop(0.3, colors.mid);
    grad.addColorStop(0.5, colors.base);
    grad.addColorStop(0.7, colors.mid);
    grad.addColorStop(1, colors.tip);
  }

  function clear() {
    ctx.setTransform(geo.dpr, 0, 0, geo.dpr, 0, 0);
    ctx.clearRect(0, 0, geo.w, geo.h);
  }

  function draw(levels, pulse = 0, intensity = 1) {
    clear();
    if (!geo.ready) return;
    const p = pulse > 1 ? 1 : pulse < 0 ? 0 : pulse;
    ctx.globalAlpha = (0.55 + 0.25 * p) * (0.6 + 0.4 * intensity);
    ctx.strokeStyle = grad;
    ctx.lineWidth = geo.barW;
    ctx.lineCap = 'butt';
    ctx.beginPath();
    const n = Math.min(levels.length, VIZ_BANDS);
    for (let i = 0; i < n; i++) {
      let v = levels[i] * (1 + 0.15 * p);
      if (v > 1) v = 1;
      const half = geo.minHalf + v * geo.range;
      const x = (i + 0.5) * geo.step;
      ctx.moveTo(x, geo.cy - half);
      ctx.lineTo(x, geo.cy + half);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  return { resize, draw, clear, geometry: () => ({ ...geo }) };
}

// ---------------------------------------------------------------------------------------------------------------------
// DOM: stage around the artwork (ring) or inside a host lane (strip), canvas, toggle button
// ---------------------------------------------------------------------------------------------------------------------

const REDUCED_MOTION = '(prefers-reduced-motion: reduce)';

/**
 * createVisualizer({ controller, art?: HTMLElement, host?: HTMLElement, label?(key) })
 *   → { stage, canvas, toggle, update(state), destroy() }
 * With `host` (the Live deck's lane), a spectrum strip fills the host behind its other children. Otherwise it wraps
 * `art` in a stage that holds the ring canvas behind it. `toggle` is a button for the Live view. Follows the
 * controller's state (subscribe) by itself; `update(state)` is there for callers that prefer to push it.
 */
export function createVisualizer({
  controller, art, host = null, label = null, getEngine = currentAudioEngine,
  doc = globalThis.document, win = globalThis.window, storage = globalThis.localStorage,
} = {}) {
  const strip = !!host;
  const stage = doc.createElement('div');
  stage.className = strip ? 'viz-stage viz-strip' : 'viz-stage';
  const canvas = doc.createElement('canvas');
  canvas.className = 'viz-canvas';
  canvas.setAttribute('aria-hidden', 'true');
  stage.append(canvas);
  if (strip) {
    if (host.firstChild) host.insertBefore(stage, host.firstChild);
    else host.append(stage);
  } else {
    if (art?.parentNode) art.parentNode.insertBefore(stage, art);
    if (art) stage.append(art);
  }

  const ctx2d = canvas.getContext?.('2d') ?? null;
  const renderer = ctx2d ? (strip ? createSpectrumRenderer(ctx2d) : createRingRenderer(ctx2d)) : null;
  const render = renderer ? { draw: renderer.draw, clear: renderer.clear } : { draw() {}, clear() {} };

  let enabled = loadVisualizerEnabled(storage);
  const media = typeof win?.matchMedia === 'function' ? win.matchMedia(REDUCED_MOTION) : null;
  const core = createVisualizerCore({
    render, getEngine, enabled,
    raf: (fn) => win.requestAnimationFrame(fn),
    caf: (id) => win.cancelAnimationFrame?.(id),
    hidden: doc.visibilityState === 'hidden',
    reducedMotion: !!media?.matches,
  });

  let labelOf = typeof label === 'function' ? label : (key) => VIZ_LABELS[key];
  let unsubLanguage = null;
  let destroyed = false;
  const toggle = doc.createElement('button');
  toggle.type = 'button';
  toggle.className = 'btn-ghost viz-toggle';
  toggle.addEventListener('click', () => setEnabled(!enabled));

  if (typeof label !== 'function') {
    // Optional: follow the interface language when web/i18n is there (a failed import keeps English).
    import('../i18n/index.js').then((i18n) => {
      if (destroyed) return;
      labelOf = vizLabelFn(i18n);
      renderToggle();
      if (typeof i18n.onLanguageChange === 'function') unsubLanguage = i18n.onLanguageChange(() => renderToggle());
    }, () => {});
  }

  function renderToggle() {
    const label = (key) => labelOf(key);
    if (toggle.textContent !== label('toggle')) toggle.textContent = label('toggle');
    toggle.setAttribute('aria-pressed', String(enabled));
    toggle.title = label(enabled ? 'hide' : 'show');
    stage.classList.toggle('viz-off', !enabled);
  }

  function setEnabled(on) {
    enabled = !!on;
    saveVisualizerEnabled(enabled, storage);
    renderToggle();
    if (enabled) resize();
    core.setEnabled(enabled);
  }

  function resize() {
    if (!renderer) return;
    const rect = canvas.getBoundingClientRect();
    const artRect = strip ? null : art?.getBoundingClientRect?.();
    if (!rect.width || !rect.height) return;
    const dpr = Math.min(2, win?.devicePixelRatio || 1); // cap: a 3× canvas costs more than it shows
    const w = Math.round(rect.width * dpr);
    const hgt = Math.round(rect.height * dpr);
    if (canvas.width !== w || canvas.height !== hgt) { canvas.width = w; canvas.height = hgt; }
    renderer.resize({ width: rect.width, height: rect.height, artSize: artRect?.width || rect.width / 1.36, dpr });
    if (!core.running()) core.refresh();
  }

  // Hidden = the tab is in the background, or the canvas is off screen (Start view shown, scrolled away).
  let inView = true;
  const syncHidden = () => core.setHidden(doc.visibilityState === 'hidden' || !inView);
  const onVisibility = () => syncHidden();
  const onMotion = (e) => core.setReducedMotion(!!e.matches);
  doc.addEventListener?.('visibilitychange', onVisibility);
  media?.addEventListener?.('change', onMotion);
  let viewObserver = null;
  if (typeof win?.IntersectionObserver === 'function') {
    viewObserver = new win.IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (!entry) return;
      inView = !!entry.isIntersecting;
      if (inView) resize();
      syncHidden();
    });
    viewObserver.observe(canvas);
  }
  let observer = null;
  if (typeof win?.ResizeObserver === 'function') {
    observer = new win.ResizeObserver(() => resize());
    observer.observe(canvas);
  } else {
    win?.addEventListener?.('resize', resize);
  }

  function update(state) {
    core.setState(state);
  }

  const unsubscribe = typeof controller?.subscribe === 'function' ? controller.subscribe(update) : null;
  renderToggle();
  try { const s = controller?.getState?.(); if (s) update(s); } catch { /* no state yet */ }
  win?.requestAnimationFrame?.(() => resize());

  return {
    stage, canvas, toggle, update, core,
    setEnabled,
    enabled: () => enabled,
    destroy() {
      destroyed = true;
      unsubLanguage?.();
      unsubscribe?.();
      doc.removeEventListener?.('visibilitychange', onVisibility);
      media?.removeEventListener?.('change', onMotion);
      observer?.disconnect?.();
      viewObserver?.disconnect?.();
      win?.removeEventListener?.('resize', resize);
      core.destroy();
    },
  };
}
