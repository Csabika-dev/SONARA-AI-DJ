// Tempo, beat phase and downbeat detection.
//
// 1. Onset envelope = spectral flux (features.js), with its local mean removed so only "events" remain.
// 2. Autocorrelation of the envelope (via FFT). A tempo candidate scores the autocorrelation at 1..4 beat lags
//    (a comb filter), scanned over 60–200 BPM.
// 3. Octave correction: prefer the fastest pulse that is about as strong as the best one, then fold into the
//    DJ range 78–175 BPM.
// 4. Refinement to 0.1 BPM and beat phase: correlate an impulse train (one impulse per beat over the whole
//    track) with the envelope for finely spaced tempi and phases. Long tracks make this very precise.
// 5. Meter (analysis v2): the per-beat accent sequence (kick + onset strength at each beat of the grid) is
//    autocorrelated at 3/6 and 4/8 beats. 3/4 is reported only when the 3-beat periodicity clearly wins; otherwise
//    the meter is 4 (the previous behaviour), with an honest confidence (near 0 for "four on the floor", where every
//    beat is equally strong and the meter cannot be heard from the accents).
// 6. Downbeat: of the `meter` possible bar phases, the one with the strongest low-frequency (kick) onsets.
// 7. Drift (analysis v2): the grid stays constant; each beat's onset peak is measured against it, and when the
//    median offset of the track's segments spreads by more than DRIFT_MS the grid is flagged as drifting.

import { getFFT, nextPow2, interp, movingAverage, clamp, mean, round } from './dsp.js';
import { computeFeatures } from './features.js';

export const MIN_BPM = 60, MAX_BPM = 200;
export const DJ_MIN_BPM = 78, DJ_MAX_BPM = 175;
const DEFAULT_BPM = 120;
/** Spread (ms) of the per-segment grid offsets above which the constant grid is flagged as drifting. */
export const DRIFT_MS = 60;
const DRIFT_SEGMENTS = 8;
// 3/4 wins only when its accent periodicity beats 4/4's by this margin and is itself clearly positive.
const METER_MARGIN = 0.15, METER_MIN = 0.2;
const MAX_DOWNBEATS = 4000;

/** Normalised (unbiased) autocorrelation of a zero-mean signal, lags 0..maxLag. */
function autocorrelation(x, maxLag) {
  const n = x.length, size = nextPow2(2 * n);
  const re = new Float64Array(size), im = new Float64Array(size);
  re.set(x);
  const fft = getFFT(size);
  fft.forward(re, im);
  // |X|^2 then inverse FFT (forward of the conjugate; result is real and symmetric).
  for (let i = 0; i < size; i++) { re[i] = re[i] * re[i] + im[i] * im[i]; im[i] = 0; }
  fft.forward(re, im);
  const ac = new Float32Array(maxLag + 1);
  const r0 = re[0] / n;
  if (!(r0 > 0)) return ac;
  for (let l = 0; l <= maxLag; l++) ac[l] = re[l] / (n - l) / r0;
  return ac;
}

/** Comb-filter tempo score: mean autocorrelation at 1..8 beat periods (only lags that fit). */
function combScore(ac, fps, bpm) {
  const lag = (60 * fps) / bpm;
  let s = 0, k = 1;
  for (; k <= HARMONICS && k * lag < ac.length - 1; k++) s += interp(ac, k * lag);
  return k > 1 ? s / (k - 1) : 0;
}
const HARMONICS = 8;

/** Best score near `bpm` (±3 %), returns { bpm, score }. */
function localPeak(scores, bpm) {
  let best = { bpm, score: -Infinity };
  for (const s of scores) {
    if (Math.abs(s.bpm - bpm) <= bpm * 0.03 && s.score > best.score) best = s;
  }
  return best;
}

/** Mean of the envelope sampled by an impulse train with period `period` frames starting at `phase`. */
function trainScore(env, phase, period) {
  let s = 0, c = 0;
  for (let p = phase; p < env.length - 1; p += period) { s += interp(env, p); c++; }
  return c ? s / c : 0;
}

/** Best phase (frames, in [0, period)) of a beat grid, coarse then fine search. */
function bestPhase(env, period) {
  let best = 0, bestS = -Infinity;
  for (let ph = 0; ph < period; ph += 0.5) {
    const s = trainScore(env, ph, period);
    if (s > bestS) { bestS = s; best = ph; }
  }
  for (let ph = best - 0.5; ph <= best + 0.5; ph += 0.1) {
    const p = (ph + period) % period;
    const s = trainScore(env, p, period);
    if (s > bestS) { bestS = s; best = p; }
  }
  return { phase: best, score: bestS };
}

const LOW_WEIGHT = 1.5;

/**
 * Half-wave rectified deviation from the local mean, normalised to mean 1. All zeros when the average is
 * below `floor` (steady tones / silence: only numerical noise would be left to amplify).
 */
function onsetCurve(raw, fps, floor) {
  const local = movingAverage(raw, Math.round(fps * 0.5));
  const out = new Float32Array(raw.length);
  let s = 0;
  for (let t = 0; t < raw.length; t++) { const v = raw[t] - local[t]; out[t] = v > 0 ? v : 0; s += out[t]; }
  const m = s / raw.length;
  if (m > floor) for (let t = 0; t < raw.length; t++) out[t] /= m;
  else out.fill(0);
  return out;
}

function fallback(features, reason) {
  const beatInterval = 60 / DEFAULT_BPM;
  return {
    bpm: DEFAULT_BPM, confidence: 0, beatInterval, beatOffset: 0,
    periodicity: 0, pulseClarity: 0, reason,
    meter: 4, meterConfidence: 0, downbeats: [], drift: false, driftMs: 0,
    fps: features ? features.fps : 0,
  };
}

/** Largest value of `env` within ±1 frame of the fractional position p (beat-to-beat jitter of a frame). */
function peakNear(env, p) {
  const i = Math.round(p);
  let v = -Infinity;
  for (let k = i - 1; k <= i + 1; k++) if (k >= 0 && k < env.length && env[k] > v) v = env[k];
  return v === -Infinity ? 0 : v;
}

/** Normalised autocorrelation of a zero-mean sequence at `lag` (0 when too short or flat). */
function seqCorr(a, lag) {
  let num = 0, den = 0;
  for (let i = 0; i < a.length; i++) den += a[i] * a[i];
  if (!(den > 1e-12) || a.length <= lag + 4) return 0;
  for (let i = 0; i + lag < a.length; i++) num += a[i] * a[i + lag];
  return (num / (a.length - lag)) / (den / a.length);
}

/**
 * Meter from the accents of the beats: → { meter: 3|4, confidence 0..1, s3, s4 }.
 * `accent` is one value per beat of the constant grid.
 */
export function meterFromAccents(accent) {
  const n = accent.length;
  if (n < 24) return { meter: 4, confidence: 0, s3: 0, s4: 0 };
  const m = mean(accent);
  const a = Float64Array.from(accent, (v) => v - m);
  const s3 = (seqCorr(a, 3) + seqCorr(a, 6)) / 2;
  const s4 = (seqCorr(a, 4) + seqCorr(a, 8)) / 2;
  if (s3 > METER_MIN && s3 > s4 + METER_MARGIN) {
    return { meter: 3, confidence: round(clamp((s3 - Math.max(0, s4)) / 0.6), 3), s3, s4 };
  }
  return { meter: 4, confidence: round(clamp((s4 - Math.max(0, s3)) / 0.6), 3), s3, s4 };
}

/** Offset (frames, parabolic sub-frame) of the envelope peak within ±radius of p, or null without a clear peak. */
function peakOffset(env, p, radius, floor) {
  const lo = Math.max(1, Math.ceil(p - radius)), hi = Math.min(env.length - 2, Math.floor(p + radius));
  let best = -1, bv = floor;
  for (let k = lo; k <= hi; k++) if (env[k] > bv) { bv = env[k]; best = k; }
  if (best < 0) return null;
  const a = env[best - 1], b = env[best], c = env[best + 1];
  const den = a - 2 * b + c;
  const frac = den < 0 ? clamp(0.5 * (a - c) / den, -0.5, 0.5) : 0;
  return best + frac - p;
}

function medianOf(arr) {
  const s = [...arr].sort((x, y) => x - y);
  return s.length ? s[Math.floor(s.length / 2)] : 0;
}

/** Spread (ms) of the median beat offsets of DRIFT_SEGMENTS segments of the track against the constant grid. */
function gridDrift(env, phase, period, fps) {
  const floor = 1.5 * mean(env);
  const beats = [];
  for (let p = phase; p < env.length - 1; p += period) {
    const off = peakOffset(env, p, 0.3 * period, floor);
    if (off !== null) beats.push({ p, off });
  }
  if (beats.length < DRIFT_SEGMENTS * 4) return 0;
  const per = Math.floor(beats.length / DRIFT_SEGMENTS);
  const medians = [];
  for (let s = 0; s < DRIFT_SEGMENTS; s++) medians.push(medianOf(beats.slice(s * per, (s + 1) * per).map((b) => b.off)));
  return ((Math.max(...medians) - Math.min(...medians)) / fps) * 1000;
}

/**
 * Detect tempo and beat grid.
 * @param {Float32Array} samples mono audio
 * @param {number} sampleRate
 * @param {{features?: object}} opts  pass precomputed features (from computeFeatures) to avoid recomputation
 * @returns {{bpm, confidence, beatInterval, beatOffset, periodicity, pulseClarity, meter, meterConfidence,
 *   downbeats, drift, driftMs}}  meter: 3 or 4 beats per bar; downbeats: bar starts (s) on the constant grid;
 *   drift: the music moves off the constant grid by more than DRIFT_MS somewhere (live / unquantised recordings)
 */
export function detectTempo(samples, sampleRate, opts = {}) {
  const f = opts.features || computeFeatures(samples, sampleRate);
  const { fps } = f;
  const T = f.frames;
  if (T < fps * 2) return fallback(f, 'too-short');

  // Onset envelope: full-band flux plus (weighted) low-band flux, each with its local mean (≈0.5 s) removed and
  // normalised by its average, so kicks (which define the beat in dance music) outweigh hi-hats.
  // Floors (measured): steady tones leave log-flux ripple < 4e-4 and low-band ripple < 2e-4 x RMS, while
  // a beat track even at -40 dB stays well above, so tones and silence are not mistaken for rhythm.
  const rms = Math.sqrt(mean(f.power));
  const full = onsetCurve(f.flux, fps, 1e-3), low = onsetCurve(f.lowFlux, fps, Math.max(1e-6, 2e-3 * rms));
  const env = new Float32Array(T);
  let total = 0;
  for (let t = 0; t < T; t++) { env[t] = full[t] + LOW_WEIGHT * low[t]; total += env[t]; }
  if (!(total > 1e-9)) return fallback(f, 'no-onsets');

  // Zero-mean copy for the autocorrelation.
  const m = total / T;
  const centred = new Float32Array(T);
  for (let t = 0; t < T; t++) centred[t] = env[t] - m;
  const maxLag = Math.min(Math.floor(T / 2), Math.ceil((HARMONICS * 60 * fps) / MIN_BPM) + 2);
  // Slight smoothing widens the one-frame-wide peaks so fractional lags interpolate well.
  const ac = movingAverage(autocorrelation(centred, maxLag), 3);

  // Comb-filter scan over 60–200 BPM.
  const scores = [];
  let best = { bpm: DEFAULT_BPM, score: -Infinity };
  for (let bpm = MIN_BPM; bpm <= MAX_BPM; bpm += 0.25) {
    const s = { bpm, score: combScore(ac, fps, bpm) };
    scores.push(s);
    if (s.score > best.score) best = s;
  }
  if (!(best.score > 0)) return fallback(f, 'no-periodicity');

  // Octave correction: climb to the double tempo while that pulse is almost as strong.
  let cand = best;
  for (;;) {
    const dbl = localPeak(scores, cand.bpm * 2);
    if (cand.bpm * 2 <= MAX_BPM && dbl.score >= 0.75 * best.score) cand = dbl; else break;
  }
  let bpm = cand.bpm;
  while (bpm < DJ_MIN_BPM) bpm *= 2;
  while (bpm > DJ_MAX_BPM) bpm /= 2;
  const periodicity = clamp(combScore(ac, fps, bpm));

  // Fine search: impulse train vs onset envelope over the whole track; ±3 % in 0.1 BPM steps, then 0.02.
  const smooth = movingAverage(env, 3);
  let fine = { bpm, phase: 0, score: -Infinity };
  const search = (lo, hi, step) => {
    for (let b = lo; b <= hi + 1e-9; b += step) {
      const r = bestPhase(smooth, (60 * fps) / b);
      if (r.score > fine.score) fine = { bpm: b, phase: r.phase, score: r.score };
    }
  };
  search(bpm * 0.97, bpm * 1.03, 0.1);
  const centre = fine.bpm;
  search(centre - 0.1, centre + 0.1, 0.02);
  bpm = round(fine.bpm, 1);
  const period = (60 * fps) / bpm;
  const { phase } = bestPhase(smooth, period);

  // Pulse clarity: on-beat envelope vs average envelope (1 = no beat emphasis).
  const onBeat = trainScore(smooth, phase, period);
  const avg = mean(smooth);
  const pulseClarity = avg > 0 ? clamp((onBeat / avg - 1) / 4) : 0;

  // Meter: the accent of every beat (kick + 0.25 x onset strength, as for the downbeat below).
  const lowS = movingAverage(low, 3);
  const accent = [];
  for (let p = phase; p < T - 1; p += period) accent.push(peakNear(lowS, p) + 0.25 * peakNear(smooth, p));
  const { meter, confidence: meterConfidence } = meterFromAccents(accent);

  // Downbeat: which of the `meter` beats in a bar carries the strongest kick (low-band) onsets.
  let barPhase = 0, barBest = -Infinity;
  for (let k = 0; k < meter; k++) {
    const s = trainScore(lowS, phase + k * period, meter * period) + 0.25 * trainScore(smooth, phase + k * period, meter * period);
    if (s > barBest + 1e-12) { barBest = s; barPhase = k; }
  }
  const beatInterval = 60 / bpm;
  // flux[t] is the change from frame t-1 to frame t, so an onset's flux peak is reported at frame t's centre,
  // about half a hop after the transient (~17 ms late on synthetic kicks at 22.05 kHz without correction).
  // Using the midpoint of the two compared frames (t - 0.5) removes that systematic lag.
  let beatOffset = f.frameTime(phase + barPhase * period - 0.5);
  const barLen = beatInterval * meter;
  while (beatOffset < 0) beatOffset += barLen;
  while (beatOffset >= barLen) beatOffset -= barLen;
  beatOffset = round(beatOffset, 4);

  const duration = samples ? samples.length / sampleRate : f.frameTime(T);
  const downbeats = [];
  for (let t = beatOffset; t < duration && downbeats.length < MAX_DOWNBEATS; t += barLen) downbeats.push(round(t, 3));
  const driftMs = round(gridDrift(smooth, phase, period, fps), 1);

  const confidence = clamp(0.6 * clamp(periodicity / 0.35) + 0.4 * pulseClarity);
  return {
    bpm, confidence: round(confidence, 3), beatInterval, beatOffset,
    periodicity: round(periodicity, 3), pulseClarity: round(pulseClarity, 3),
    meter, meterConfidence, downbeats, drift: driftMs > DRIFT_MS, driftMs, fps,
  };
}
