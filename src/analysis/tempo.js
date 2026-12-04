// Tempo, beat phase and downbeat detection.
//
// 1. Onset envelope = spectral flux (features.js), with its local mean removed so only "events" remain.
// 2. Autocorrelation of the envelope (via FFT). A tempo candidate scores the autocorrelation at 1..4 beat lags
//    (a comb filter), scanned over 60–200 BPM.
// 3. Octave correction: prefer the fastest pulse that is about as strong as the best one, then fold into the
//    DJ range 78–175 BPM.
// 4. Refinement to 0.1 BPM and beat phase: correlate an impulse train (one impulse per beat over the whole
//    track) with the envelope for finely spaced tempi and phases. Long tracks make this very precise.
// 5. Downbeat: of the 4 possible bar phases, the one with the strongest low-frequency (kick) onsets.

import { getFFT, nextPow2, interp, movingAverage, clamp, mean, round } from './dsp.js';
import { computeFeatures } from './features.js';

export const MIN_BPM = 60, MAX_BPM = 200;
export const DJ_MIN_BPM = 78, DJ_MAX_BPM = 175;
const DEFAULT_BPM = 120;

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
    fps: features ? features.fps : 0,
  };
}

/**
 * Detect tempo and beat grid.
 * @param {Float32Array} samples mono audio
 * @param {number} sampleRate
 * @param {{features?: object}} opts  pass precomputed features (from computeFeatures) to avoid recomputation
 * @returns {{bpm, confidence, beatInterval, beatOffset, periodicity, pulseClarity}}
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

  // Downbeat: which of the 4 beats in a bar carries the strongest kick (low-band) onsets.
  const lowS = movingAverage(low, 3);
  let barPhase = 0, barBest = -Infinity;
  for (let k = 0; k < 4; k++) {
    const s = trainScore(lowS, phase + k * period, 4 * period) + 0.25 * trainScore(smooth, phase + k * period, 4 * period);
    if (s > barBest + 1e-12) { barBest = s; barPhase = k; }
  }
  const beatInterval = 60 / bpm;
  // flux[t] is the change from frame t-1 to frame t, so an onset's flux peak is reported at frame t's centre,
  // about half a hop after the transient (~17 ms late on synthetic kicks at 22.05 kHz without correction).
  // Using the midpoint of the two compared frames (t - 0.5) removes that systematic lag.
  let beatOffset = f.frameTime(phase + barPhase * period - 0.5);
  while (beatOffset < 0) beatOffset += beatInterval * 4;
  while (beatOffset >= beatInterval * 4) beatOffset -= beatInterval * 4;

  const confidence = clamp(0.6 * clamp(periodicity / 0.35) + 0.4 * pulseClarity);
  return {
    bpm, confidence: round(confidence, 3), beatInterval, beatOffset: round(beatOffset, 4),
    periodicity: round(periodicity, 3), pulseClarity: round(pulseClarity, 3), fps,
  };
}
