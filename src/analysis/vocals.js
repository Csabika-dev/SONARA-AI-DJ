// Vocal activity regions on a separated vocal stem (Remix Studio, docs/REMIX.md).
//
// The vocal stem of a separation is mostly silence plus some bleed from the other instruments. A frame counts as
// "voice" when it is loud enough (gated RMS in the 150 Hz-5 kHz voice band: above an absolute floor and within
// `rangeDb` of the stem's own loud level) AND harmonic (low spectral flatness: sung or spoken vowels are harmonic,
// separation residue of hats and noise is not). The frame decisions are smoothed (~0.25 s), short gaps between
// words are bridged and very short blips are dropped. Built on computeFeatures (one STFT pass, `vocal: true`).
//
// Pure JavaScript: runs in a browser Worker and in Node (server/remix/analyse.js runs it in a worker_thread).

import { decimate, movingAverage, percentile, powerDb, clamp, round } from './dsp.js';
import { computeFeatures } from './features.js';

export const VOCAL_DEFAULTS = Object.freeze({
  floorDb: -50,       // nothing quieter than this is a voice (dB of band power, 0 dB = full-scale sine)
  rangeDb: 30,        // gate: within this of the stem's loud level (95th percentile)
  maxFlatness: 0.4,   // flatter than this is noise, not voice
  smoothS: 0.25,      // smoothing window of the frame decisions
  threshold: 0.5,     // a smoothed frame is active from this fraction of voiced frames
  minGapS: 0.6,       // shorter pauses (between words) are bridged
  minRegionS: 0.5,    // shorter regions are dropped
});
export const MAX_VOCAL_REGIONS = 2000;
const ANALYSIS_RATE = 22050;

/**
 * Vocal regions of a (separated) vocal stem.
 * @param {Float32Array} samples  mono PCM of the vocal stem (-1..1)
 * @param {number} sampleRate     Hz
 * @param {{features?: object} & Partial<typeof VOCAL_DEFAULTS>} opts  `features`: computeFeatures(y, sr, {vocal:true})
 *   of these samples at their own rate (only used when it has `vocalPower`; otherwise computed here)
 * @returns {{start:number, end:number, confidence:number}[]}  seconds, sorted, non-overlapping
 */
export function detectVocalRegions(samples, sampleRate, opts = {}) {
  if (!(sampleRate > 0) || !Number.isFinite(sampleRate)) throw new TypeError(`Invalid sampleRate: ${sampleRate}`);
  const o = { ...VOCAL_DEFAULTS, ...pick(opts) };
  const x = samples instanceof Float32Array ? samples : Float32Array.from(samples || [], (v) => (Number.isFinite(v) ? v : 0));
  const duration = x.length / sampleRate;
  if (duration < 0.5) return [];
  let f = opts.features && opts.features.vocalPower ? opts.features : null;
  let sr = sampleRate;
  if (!f) {
    const factor = Math.max(1, Math.floor(sampleRate / ANALYSIS_RATE));
    const y = decimate(x, factor);
    sr = sampleRate / factor;
    f = computeFeatures(y, sr, { vocal: true });
  }
  const T = f.frames;
  const db = new Float32Array(T);
  for (let t = 0; t < T; t++) db[t] = powerDb(f.vocalPower[t]);
  const loud = percentile(db, 0.95);
  if (loud < o.floorDb) return [];
  const gate = Math.max(o.floorDb, loud - o.rangeDb);

  const voiced = new Float32Array(T), score = new Float32Array(T);
  for (let t = 0; t < T; t++) {
    const harmonic = clamp(1 - f.flatness[t] / o.maxFlatness);
    if (db[t] > gate && f.flatness[t] < o.maxFlatness) voiced[t] = 1;
    // Confidence: how far above the gate and how harmonic (both 0..1).
    score[t] = 0.5 * clamp((db[t] - gate) / 12) + 0.5 * harmonic;
  }
  const smooth = movingAverage(voiced, Math.max(1, Math.round(o.smoothS * f.fps)));

  const half = f.hop / f.sampleRate / 2;
  const raw = [];
  for (let t = 0; t < T; t++) {
    if (smooth[t] < o.threshold) continue;
    let e = t;
    while (e + 1 < T && smooth[e + 1] >= o.threshold) e++;
    raw.push({ a: t, b: e, start: Math.max(0, f.frameTime(t) - half), end: Math.min(duration, f.frameTime(e) + half) });
    t = e;
  }
  // Bridge short pauses, then drop blips.
  const merged = [];
  for (const r of raw) {
    const last = merged[merged.length - 1];
    if (last && r.start - last.end < o.minGapS) { last.end = r.end; last.b = r.b; } else merged.push({ ...r });
  }
  const out = [];
  for (const r of merged) {
    if (r.end - r.start < o.minRegionS) continue;
    let s = 0, n = 0;
    for (let t = r.a; t <= r.b; t++) if (voiced[t]) { s += score[t]; n++; }
    const coverage = n / (r.b - r.a + 1);
    out.push({ start: round(r.start, 3), end: round(r.end, 3), confidence: round(clamp((n ? s / n : 0) * (0.5 + 0.5 * coverage)), 3) });
    if (out.length >= MAX_VOCAL_REGIONS) break;
  }
  return out;
}

function pick(opts) {
  const out = {};
  for (const k of Object.keys(VOCAL_DEFAULTS)) if (Number.isFinite(opts[k])) out[k] = opts[k];
  return out;
}

/** Fraction (0..1) of [start, end) covered by vocal regions. */
export function vocalCoverage(regions, start, end) {
  if (!Array.isArray(regions) || !(end > start)) return 0;
  let covered = 0;
  for (const r of regions) {
    const a = Math.max(start, r.start), b = Math.min(end, r.end);
    if (b > a) covered += b - a;
  }
  return clamp(covered / (end - start));
}

/** Instrumental windows: the gaps of at least `minS` seconds between vocal regions over [0, duration). */
export function instrumentalWindows(regions, duration, minS = 4) {
  const out = [];
  let at = 0;
  for (const r of [...(regions || [])].sort((a, b) => a.start - b.start)) {
    if (r.start - at >= minS) out.push({ start: round(at, 3), end: round(r.start, 3) });
    at = Math.max(at, r.end);
  }
  if (duration - at >= minS) out.push({ start: round(at, 3), end: round(duration, 3) });
  return out;
}
