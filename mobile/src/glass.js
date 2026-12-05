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
