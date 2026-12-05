// Volume maths for the hero control and the Sound-tab slider (docs/PHONE-GLASS.md §3.3). Pure: no React Native.
// The computer owns the volume (state.volume, 0..1); every control sends setVolume with a clamped value.

export const VOLUME_STEP = 0.05;
export const DEFAULT_RESTORE = 0.5;
export const SEND_INTERVAL_MS = 70;

/** Clamp to 0..1. NaN and non-numbers give 0. */
export function clamp01(v) {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return n === Infinity ? 1 : 0;
  return Math.min(1, Math.max(0, n));
}

/**
 * A touch position along the track -> volume 0..1.
 * Horizontal: left = 0, right = 1. Vertical: bottom = 0, top = 1 (px is measured from the top).
 */
export function pxToValue(px, length, { vertical = false } = {}) {
  if (!(typeof length === 'number' && length > 0) || !Number.isFinite(px)) return 0;
  const ratio = px / length;
  return clamp01(vertical ? 1 - ratio : ratio);
}

/** Elastic overshoot past an end: grows with |d| but never reaches k. Odd function, 0 -> 0. */
export function rubberBand(d, k = 40) {
  if (!Number.isFinite(d) || d === 0 || !(k > 0)) return 0;
  const a = Math.abs(d);
  return Math.sign(d) * (1 - 1 / (a / k + 1)) * k;
}

const round2 = (v) => Math.round(v * 100) / 100;

/**
 * One − / + press: move by delta and land on the step grid, so 0.53 + 0.05 -> 0.55 and 0.53 − 0.05 -> 0.50.
 * Result is clamped and rounded to 2 decimals.
 */
export function stepFrom(value, delta = VOLUME_STEP) {
  const v = clamp01(value);
  const d = Number.isFinite(delta) ? delta : 0;
  if (d === 0) return round2(v);
  const step = Math.abs(d);
  const idx = v / step;
  // Tolerate float noise (0.15 / 0.05 = 2.9999999999999996).
  const near = Math.round(idx);
  const onGrid = Math.abs(idx - near) < 1e-6;
  const base = onGrid ? near : d > 0 ? Math.floor(idx) : Math.ceil(idx);
  const next = (base + Math.sign(d)) * step;
  return round2(clamp01(next));
}

/** 0..1 -> whole percent 0..100. */
export function toPercent(v) {
  return Math.round(clamp01(v) * 100);
}

/** Speaker glyph level: 'mute' | 'low' | 'mid' | 'high'. */
export function volumeIconLevel(v) {
  const n = clamp01(v);
  // Matches the readout: anything that shows as 0 % is muted.
  if (toPercent(n) === 0) return 'mute';
  if (n < 0.33) return 'low';
  if (n < 0.66) return 'mid';
  return 'high';
}

/**
 * Mute / unmute. A level that shows as 0 % counts as muted. Muting remembers the level; unmuting restores it, or
 * DEFAULT_RESTORE when nothing usable was remembered (below one VOLUME_STEP is too quiet to bring back).
 * -> { next, remembered }
 */
export function toggleMute({ value, remembered } = {}) {
  const v = clamp01(value);
  if (toPercent(v) > 0) return { next: 0, remembered: v };
  const r = clamp01(remembered);
  return { next: r >= VOLUME_STEP ? r : DEFAULT_RESTORE, remembered };
}
