// Perceptual summary descriptors: energy, danceability and the UI waveform overview.

import { clamp, movingAverage, round } from './dsp.js';

/**
 * Energy 0..1 = loudness (LUFS) + onset density (events per second) + brightness (spectral centroid).
 * Constants: -30 LUFS → 0 and -6 LUFS → 1 (modern club masters sit around -9..-6);
 * 8+ onsets/s → 1; centroid 800 Hz → 0 and 3.8 kHz → 1.
 */
export function computeEnergy(features, lufs) {
  const loud = clamp((lufs + 30) / 24);
  const { flux, power, centroid, fps, frames } = features;

  // Onset density: peaks of the flux above its local mean, counted only in non-silent frames.
  const local = movingAverage(flux, Math.round(fps * 0.5));
  let maxP = 0;
  for (let t = 0; t < frames; t++) if (power[t] > maxP) maxP = power[t];
  let onsets = 0, active = 0, cNum = 0, cDen = 0;
  for (let t = 1; t < frames - 1; t++) {
    if (power[t] < maxP * 1e-4) continue; // > 40 dB below the loudest frame = silence
    active++;
    const v = flux[t] - local[t];
    if (v > 0.05 && flux[t] >= flux[t - 1] && flux[t] > flux[t + 1]) onsets++;
    cNum += centroid[t] * power[t]; cDen += power[t];
  }
  if (!active) return 0;
  const rate = onsets / (active / fps);
  const density = clamp(rate / 8);
  const bright = clamp((cDen > 0 ? cNum / cDen - 800 : 0) / 3000);
  return round(clamp(0.55 * loud + 0.25 * density + 0.2 * bright), 3);
}

/**
 * Danceability 0..1 from beat strength and regularity: periodicity of the onset envelope (how strongly it
 * repeats at the beat period), pulse clarity (on-beat vs average onset strength) and a mild preference for
 * typical dance tempi (~100–140 BPM).
 */
export function computeDanceability(tempo) {
  if (!tempo || !(tempo.confidence > 0)) return 0;
  const periodic = clamp(tempo.periodicity / 0.35);
  const tempoFit = Math.exp(-(((tempo.bpm - 122) / 45) ** 2));
  return round(clamp(0.45 * periodic + 0.35 * tempo.pulseClarity + 0.2 * tempoFit), 3);
}

/** `points` RMS values over equal slices of the track, normalised so the loudest slice = 1. */
export function computeWaveform(samples, points = 200) {
  const out = new Array(points).fill(0);
  const n = samples.length;
  if (!n) return out;
  let max = 0;
  for (let p = 0; p < points; p++) {
    const s = Math.floor((p * n) / points), e = Math.max(s + 1, Math.floor(((p + 1) * n) / points));
    let acc = 0, c = 0;
    for (let i = s; i < e && i < n; i++) { acc += samples[i] * samples[i]; c++; }
    out[p] = c ? Math.sqrt(acc / c) : 0;
    if (out[p] > max) max = out[p];
  }
  return out.map((v) => (max > 1e-9 ? round(v / max, 3) : 0));
}
