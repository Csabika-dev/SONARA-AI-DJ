// Pure helpers for the liquid-glass components (docs/PHONE-GLASS.md §3.2). No React Native import, so
// node --test can load it.
import { glass, motion } from './theme.js';

/**
 * Which glass effects the Android version can draw.
 * - blur: `filter: [{ blur }]` on Views needs RenderEffect (Android 12, API 31).
 * - insetShadow / blend: inset box-shadow and mix-blend-mode render from Android 10 (API 29).
 * - outerShadow: coloured outer box-shadow from Android 9 (API 28).
 * Anything else (iOS strings, undefined) gets the plain fallback.
 */
export function glassCaps(version) {
  const v = typeof version === 'number' && Number.isFinite(version) ? version : NaN;
  const ok = (min) => !Number.isNaN(v) && v >= min;
  return Object.freeze({ blur: ok(31), insetShadow: ok(29), outerShadow: ok(28), blend: ok(29) });
}

/** Scale a pressed glass element springs to. */
export const PRESS_SCALE = 0.96;

/** Animated.spring configs for press-in and release. */
export const pressSpring = Object.freeze({
  in: Object.freeze({ toValue: PRESS_SCALE, ...motion.press }),
  out: Object.freeze({ toValue: 1, ...motion.press }),
});

/** Fill colour for a GlassSurface variant; unknown variants fall back to 'regular'. */
export function glassFill(variant) {
  if (variant === 'thick') return glass.fillHi;
  if (variant === 'clear') return glass.fillClear;
  return glass.fill;
}

/** Outer drop shadow of a glass panel, or undefined when the platform cannot draw it. */
export function outerShadow(caps) {
  if (!caps || !caps.outerShadow) return undefined;
  return [{ offsetX: 0, offsetY: 18, blurRadius: 40, spreadDistance: -12, color: glass.shadow }];
}

/** Inner rim light + purple underglow, or undefined below API 29. */
export function insetShadow(caps) {
  if (!caps || !caps.insetShadow) return undefined;
  return [
    { offsetX: 0, offsetY: 1, blurRadius: 0, spreadDistance: 0, color: 'rgba(255,255,255,0.25)', inset: true },
    { offsetX: 0, offsetY: -10, blurRadius: 24, spreadDistance: -8, color: glass.innerGlow, inset: true },
  ];
}

/** '#RRGGBB' + alpha 0..1 -> 'rgba(r,g,b,a)'. Bad input gives transparent black. */
export function hexToRgba(hex, alpha = 1) {
  const m = typeof hex === 'string' ? /^#?([0-9a-f]{6})$/i.exec(hex.trim()) : null;
  if (!m) return 'rgba(0,0,0,0)';
  const n = parseInt(m[1], 16);
  const a = Math.min(1, Math.max(0, Number.isFinite(alpha) ? alpha : 1));
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

// ---- Second-pass material helpers (iOS 26 Liquid Glass look on Android, no blur library) ----------------------

/** Body gradient of a glass variant ('clear' | 'regular' | 'thick'); `solid` swaps in the opaque surface. */
export function glassBody(variant, solid = false) {
  if (solid) return glass.bodySolid;
  if (variant === 'thick') return glass.bodyThick;
  if (variant === 'clear') return glass.bodyClear;
  return glass.bodyRegular;
}

/**
 * Concentric corner radius: a shape inset by `pad` inside a rounded parent uses the parent radius minus the pad,
 * never below `min`.
 */
export function concentric(outer, pad, min = 4) {
  const o = Number.isFinite(outer) ? outer : 0;
  const p = Number.isFinite(pad) ? pad : 0;
  return Math.max(min, o - p);
}

/** Floating outer shadow + purple halo, for controls that sit above the content (tab bar, play button, toast). */
export function floatShadow(caps, halo = true) {
  if (!caps || !caps.outerShadow) return undefined;
  const out = [{ offsetX: 0, offsetY: 10, blurRadius: 30, spreadDistance: -8, color: glass.shadow }];
  if (halo) out.push({ offsetX: 0, offsetY: 0, blurRadius: 28, spreadDistance: -6, color: glass.halo });
  return out;
}

/**
 * Shrink-on-scroll for the floating tab bar. Given the last offset the bar reacted to, the new scroll offset and
 * whether the bar is compact now, returns { compact, anchor }. Scrolling down by more than `threshold` compacts the
 * bar, scrolling up by more than `threshold` (or reaching the top) restores it. Small jitters change nothing.
 */
export function scrollCompact(anchor, y, compact, threshold = 8) {
  const a = Number.isFinite(anchor) ? anchor : 0;
  const v = Number.isFinite(y) ? y : 0;
  if (v <= threshold) return { compact: false, anchor: v };
  const d = v - a;
  if (d > threshold) return { compact: true, anchor: v };
  if (d < -threshold) return { compact: false, anchor: v };
  // Keep the anchor at the turning point, so a slow scroll in one direction still adds up.
  if ((compact && v > a) || (!compact && v < a)) return { compact, anchor: v };
  return { compact, anchor: a };
}

/** Value -> 0..1 position on a slider from min to max (clamped; a zero-width range gives 0). */
export function toFraction(value, min = 0, max = 1) {
  const lo = Number.isFinite(min) ? min : 0;
  const hi = Number.isFinite(max) ? max : 1;
  if (!(hi > lo)) return 0;
  const v = Number.isFinite(value) ? value : lo;
  return Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
}

/** 0..1 slider position -> value in min..max, snapped to `step` when step > 0. */
export function fromFraction(fraction, min = 0, max = 1, step = 0) {
  const lo = Number.isFinite(min) ? min : 0;
  const hi = Number.isFinite(max) ? max : 1;
  const f = Math.min(1, Math.max(0, Number.isFinite(fraction) ? fraction : 0));
  let v = lo + f * (hi - lo);
  if (step > 0) {
    v = lo + Math.round((v - lo) / step) * step;
    // Clean up float noise (0.1 + 0.2) and stay inside the range.
    const decimals = Math.min(6, (String(step).split('.')[1] || '').length);
    v = Number(v.toFixed(decimals));
  }
  return Math.min(hi, Math.max(lo, v));
}

/** One accessibility increment/decrement on a slider: `step` when set, else 5 % of the range. */
export function sliderNudge(value, min, max, step, direction) {
  const lo = Number.isFinite(min) ? min : 0;
  const hi = Number.isFinite(max) ? max : 1;
  const by = step > 0 ? step : (hi - lo) / 20;
  const v = Number.isFinite(value) ? value : lo;
  const next = v + (direction < 0 ? -by : by);
  return fromFraction(toFraction(next, lo, hi), lo, hi, step);
}
