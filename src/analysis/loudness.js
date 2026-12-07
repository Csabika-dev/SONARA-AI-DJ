// Loudness: RMS, sample peak and an ITU-R BS.1770-style integrated loudness (LUFS) for a mono signal.
//
// LUFS = K-weighting (high-shelf "head" filter + 38 Hz high-pass) -> mean square over 400 ms blocks with 75 %
// overlap -> absolute gate at -70 LUFS -> relative gate 10 LU below the ungated mean -> -0.691 + 10 log10(mean).
// Filter coefficients are derived for any sample rate (same design as the published 48 kHz coefficients).

import { ampDb, powerDb, round } from './dsp.js';

export const DB_FLOOR = -100;

/**
 * Biquad coefficients [b0, b1, b2, a1, a2] of the two K-weighting stages for sample rate fs (bilinear design
 * used by libebur128; reproduces the BS.1770 48 kHz table exactly).
 */
function kWeightingStages(fs) {
  // Stage 1: high shelf, +4 dB above ~1.7 kHz (acoustic effect of the head).
  let f0 = 1681.974450955533, Q = 0.7071752369554196;
  const G = 3.999843853973347;
  let K = Math.tan((Math.PI * f0) / fs);
  const Vh = 10 ** (G / 20), Vb = Vh ** 0.4996667741545416;
  let a0 = 1 + K / Q + K * K;
  const shelf = [
    (Vh + (Vb * K) / Q + K * K) / a0, (2 * (K * K - Vh)) / a0, (Vh - (Vb * K) / Q + K * K) / a0,
    (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0,
  ];
  // Stage 2: 2nd-order high-pass at ~38 Hz (RLB weighting).
  f0 = 38.13547087602444; Q = 0.5003270373238773;
  K = Math.tan((Math.PI * f0) / fs);
  a0 = 1 + K / Q + K * K;
  const hp = [1, -2, 1, (2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0];
  return [shelf, hp];
}

/** Integrated loudness (LUFS, mono) with BS.1770 gating; DB_FLOOR for silence. */
export function integratedLoudness(samples, sampleRate) {
  const [[b0, b1, b2, a1, a2], [c0, c1, c2, d1, d2]] = kWeightingStages(sampleRate);
  const len = samples.length;
  const block = Math.round(0.4 * sampleRate), step = Math.max(1, Math.round(0.1 * sampleRate));
  // Stream both biquads (direct form I) and accumulate the K-weighted energy per 100 ms step;
  // a 400 ms block is then the sum of 4 consecutive steps (75 % overlap).
  const steps = Math.floor(len / step);
  const stepMs = new Float64Array(steps);
  // The signal is walked 100 ms step by step so the inner loop needs no division to find its step (same
  // arithmetic in the same order as a per-sample `stepMs[i / step | 0] += e`, so the result is bit-identical).
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0, z1 = 0, z2 = 0, total = 0;
  for (let s = 0, i = 0; i < len; s++) {
    const end = s < steps ? i + step : len;  // the tail after the last full step only counts towards `total`
    let acc = 0;
    for (; i < end; i++) {
      const x0 = samples[i];
      const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x0;
      const z0 = c0 * y0 + c1 * y1 + c2 * y2 - d1 * z1 - d2 * z2;
      y2 = y1; y1 = y0; z2 = z1; z1 = z0;
      const e = z0 * z0;
      total += e;
      acc += e;
    }
    if (s < steps) stepMs[s] = acc;
  }
  const blocks = [];
  if (len < block) {
    // shorter than one gating block: use the whole clip
    if (len) blocks.push(total / len);
  } else {
    for (let s = 0; s + 4 <= steps; s++) blocks.push((stepMs[s] + stepMs[s + 1] + stepMs[s + 2] + stepMs[s + 3]) / (4 * step));
  }
  const lufsOf = (ms) => -0.691 + 10 * Math.log10(ms);
  const gated = (list, thr) => list.filter((ms) => ms > 0 && lufsOf(ms) > thr);
  const abs = gated(blocks, -70);
  if (!abs.length) return DB_FLOOR;
  const meanAbs = abs.reduce((a, b) => a + b, 0) / abs.length;
  const rel = gated(abs, lufsOf(meanAbs) - 10);
  const m = rel.reduce((a, b) => a + b, 0) / rel.length;
  return Math.max(DB_FLOOR, lufsOf(m));
}

/**
 * @returns {{rmsDb, peakDb, lufs}} all finite (silence -> -100)
 */
export function measureLoudness(samples, sampleRate) {
  let sum = 0, peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    sum += v * v;
    const a = Math.abs(v);
    if (a > peak) peak = a;
  }
  const ms = samples.length ? sum / samples.length : 0;
  return {
    rmsDb: round(powerDb(ms, DB_FLOOR), 2),
    peakDb: round(ampDb(peak, DB_FLOOR), 2),
    lufs: round(integratedLoudness(samples, sampleRate), 2),
  };
}
