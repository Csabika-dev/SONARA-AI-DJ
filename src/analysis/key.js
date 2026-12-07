// Musical key detection: chromagram + Krumhansl–Schmuckler key profiles.
//
// The signal is decimated to ~5.5 kHz so a 4096-point FFT gives ~1.35 Hz resolution (enough to separate
// semitones from ~65 Hz up). Each FFT bin between 65 Hz and ~2 kHz is credited to its nearest pitch class,
// weighted by how close it is to the semitone centre. The averaged 12-bin chroma vector is correlated with
// the 24 rotated major/minor profiles; the best correlation wins, confidence comes from the margin.

import { PITCH_NAMES, toCamelot } from '../engine/camelot.js';
import { decimate, stft, clamp, round } from './dsp.js';

// Krumhansl & Kessler probe-tone profiles (index 0 = tonic).
export const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
export const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

const TARGET_RATE = 5512.5;
const FFT_SIZE = 4096;
const MIN_HZ = 80;     // ~E2: below this, kick drum fundamentals (50–70 Hz) pollute the chroma
const MAX_HZ = 2100;   // ~C7

function pearson(a, b) {
  const n = a.length;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] - ma, y = b[i] - mb;
    num += x * y; da += x * x; db += y * y;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : 0;
}

/** Average chroma vector (12 values summing to 1, index 0 = C); all zeros for silence. */
export function computeChroma(samples, sampleRate) {
  const factor = Math.max(1, Math.round(sampleRate / TARGET_RATE));
  const x = decimate(samples, factor);
  const sr = sampleRate / factor;
  const n = FFT_SIZE, binHz = sr / n;

  // Precompute bin -> (pitch class, weight). Weight = cos^2 of the distance to the semitone centre.
  const kLo = Math.ceil(MIN_HZ / binHz), kHi = Math.min(n / 2, Math.floor(MAX_HZ / binHz));
  const nMap = Math.max(0, kHi - kLo + 1);
  const mapPc = new Uint8Array(nMap), mapW = new Float64Array(nMap);
  for (let k = kLo; k <= kHi; k++) {
    const midi = 69 + 12 * Math.log2((k * binHz) / 440);
    const nearest = Math.round(midi);
    mapPc[k - kLo] = ((nearest % 12) + 12) % 12;
    mapW[k - kLo] = Math.cos(Math.PI * (midi - nearest)) ** 2;
  }

  const chroma = new Float64Array(12);
  const frame = new Float64Array(12);
  stft(x, n, n / 2, (t, mag) => {
    frame.fill(0);
    for (let i = 0; i < nMap; i++) frame[mapPc[i]] += mapW[i] * mag[kLo + i];
    for (let i = 0; i < 12; i++) chroma[i] += frame[i];
  });
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += chroma[i];
  return Array.from(chroma, (v) => (sum > 1e-12 ? v / sum : 0));
}

/**
 * Estimate the key.
 * @returns {{tonic, mode, camelot, confidence, chroma, scores}} tonic as in PITCH_NAMES ('A', 'C#'...)
 */
export function detectKey(samples, sampleRate, opts = {}) {
  const chroma = opts.chroma || computeChroma(samples, sampleRate);
  const total = chroma.reduce((a, b) => a + b, 0);
  if (!(total > 0)) {
    return { tonic: 'C', mode: 'major', camelot: toCamelot(0, 'major'), confidence: 0, chroma };
  }
  const results = [];
  for (let pc = 0; pc < 12; pc++) {
    // rotate the chroma so the candidate tonic is index 0
    const rot = chroma.map((_, i) => chroma[(i + pc) % 12]);
    results.push({ pc, mode: 'major', r: pearson(rot, MAJOR_PROFILE) });
    results.push({ pc, mode: 'minor', r: pearson(rot, MINOR_PROFILE) });
  }
  results.sort((a, b) => b.r - a.r);
  const [best, second] = results;
  // Confidence: strong correlation AND a clear margin over the runner-up (often the relative key).
  const confidence = clamp(best.r) * clamp((best.r - second.r) / 0.1) ** 0.5;
  return {
    tonic: PITCH_NAMES[best.pc],
    mode: best.mode,
    camelot: toCamelot(best.pc, best.mode),
    confidence: round(confidence, 3),
    chroma: chroma.map((v) => round(v, 4)),
  };
}
