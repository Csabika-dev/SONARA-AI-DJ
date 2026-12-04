// Tempo helpers: BPM folding (half/double time), compatibility scores and tempo-match playback rates.
// Pure functions, no dependencies.

/** Largest playback-rate change SONARA applies (pitch-preserving stretch stays clean up to about ±8 %). */
export const MAX_STRETCH = 0.08;

const isTempo = (bpm) => Number.isFinite(bpm) && bpm > 0;

/**
 * Double or halve `bpm` until it is as close as possible to `reference`.
 * A 70 BPM hip-hop beat and a 140 BPM track share the same pulse, so DJs treat them as compatible.
 */
export function foldBpm(bpm, reference) {
  if (!isTempo(bpm) || !isTempo(reference)) return bpm;
  let folded = bpm;
  // Folding boundaries sit at reference / sqrt(2) and reference * sqrt(2): the geometric midpoints
  // between reference and its half / double, so the result is always the nearest octave.
  while (folded < reference / Math.SQRT2) folded *= 2;
  while (folded > reference * Math.SQRT2) folded /= 2;
  return folded;
}

/** Fractional tempo distance after folding (0.03 = 3 %), or `null` when either tempo is unknown. */
export function bpmDiff(a, b) {
  if (!isTempo(a) || !isTempo(b)) return null;
  return Math.abs(foldBpm(b, a) - a) / a;
}

/** Tempo compatibility: 1 within 2 %, falling linearly to 0 at 10 %; unknown tempo → 0.5. */
export function tempoScore(a, b) {
  const d = bpmDiff(a, b);
  if (d === null) return 0.5;
  if (d <= 0.02) return 1;
  if (d >= 0.1) return 0;
  return (0.1 - d) / 0.08;
}

/** Playback rate for the incoming track so its (folded) tempo matches the current one, clamped to ±8 %. */
export function matchRate(currentBpm, incomingBpm) {
  if (!isTempo(currentBpm) || !isTempo(incomingBpm)) return 1;
  const rate = currentBpm / foldBpm(incomingBpm, currentBpm);
  return Math.min(1 + MAX_STRETCH, Math.max(1 - MAX_STRETCH, rate));
}

/** Pitch shift (semitones) a rate change would cause without key-lock. */
export function semitonesForRate(rate) {
  return 12 * Math.log2(rate);
}
