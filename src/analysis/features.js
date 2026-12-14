// Frame-level spectral features computed in one STFT pass and shared by tempo, structure and energy analysis.

import { stft } from './dsp.js';

const LOW_BAND_HZ = 150;   // kick drum + bass fundamental
const FLUX_GAIN = 1000;
const VOCAL_LO_HZ = 150, VOCAL_HI_HZ = 5000; // voice fundamentals and the formants that carry it    // log compression: log(1 + G*|X|) makes the flux respond to relative changes

/**
 * One STFT pass (~46 ms Hann frames, 50 % overlap) producing per-frame:
 *  - flux:      spectral flux (sum of positive log-magnitude increases) = onset strength
 *  - lowFlux:   positive linear-magnitude increase below 150 Hz (kick onsets: beat phase and downbeats)
 *  - power:     mean spectral power (loudness proxy)
 *  - lowPower:  power below 150 Hz (bass presence, used for breakdowns)
 *  - centroid:  spectral centroid in Hz (brightness)
 * With `{ vocal: true }` (vocals.js) also, for the voice band 150 Hz–5 kHz:
 *  - vocalPower: power in the band (same scale as `power`)
 *  - flatness:   spectral flatness in the band (geometric / arithmetic mean power: ~1 noise, ~0 harmonic tones)
 * With `{ bands: n }` (mixProfile.js) also bandPower: power in n bands spaced evenly in octaves from 40 Hz, n per frame
 */
export function computeFeatures(x, sampleRate, opts = {}) {
  const n = 2 ** Math.max(8, Math.round(Math.log2(sampleRate * 0.046)));
  const hop = n / 2;
  const bins = n / 2 + 1;
  const binHz = sampleRate / n;
  const lowBins = Math.max(2, Math.min(bins, Math.round(LOW_BAND_HZ / binHz) + 1));
  const frames = Math.max(1, Math.floor((x.length - n) / hop) + 1);

  const flux = new Float32Array(frames), lowFlux = new Float32Array(frames);
  const power = new Float32Array(frames), lowPower = new Float32Array(frames);
  const centroid = new Float32Array(frames);
  let prev = new Float32Array(bins), cur = new Float32Array(bins);
  const prevMag = new Float32Array(lowBins);
  const vocal = opts.vocal === true;
  const vLo = Math.max(1, Math.round(VOCAL_LO_HZ / binHz)), vHi = Math.min(bins - 1, Math.round(VOCAL_HI_HZ / binHz));
  const vocalPower = vocal ? new Float32Array(frames) : null, flatness = vocal ? new Float32Array(frames) : null;

  const bandsN = opts.bands > 0 ? opts.bands : 0;
  const bandPower = bandsN ? new Float32Array(frames * bandsN) : null;
  const bandOf = bandsN ? Int16Array.from({ length: bins }, (_, k) => {
    const x = Math.log2(Math.max(1, k * binHz) / 40) / Math.log2(sampleRate / 2 / 40);
    return x < 0 ? 0 : Math.min(bandsN - 1, Math.floor(x * bandsN));
  }) : null;

  stft(x, n, hop, (t, mag) => {
    let f = 0, lf = 0, p = 0, lp = 0, num = 0, den = 0;
    // Two loops (low band, then the rest) instead of a per-bin band test; same sums in the same order.
    for (let k = 1; k < lowBins; k++) {
      const m = mag[k];
      const l = Math.log1p(FLUX_GAIN * m);
      cur[k] = l;
      const d = l - prev[k];
      const m2 = m * m;
      if (d > 0) f += d;
      // Low band uses linear magnitude: a loud kick must outweigh a quieter off-beat bass note,
      // which log compression would make look equally "new".
      const dl = m - prevMag[k]; if (dl > 0) lf += dl; prevMag[k] = m;
      p += m2;
      lp += m2;
      num += k * binHz * m; den += m;
    }
    for (let k = lowBins; k < bins; k++) {
      const m = mag[k];
      const l = Math.log1p(FLUX_GAIN * m);
      cur[k] = l;
      const d = l - prev[k];
      if (d > 0) f += d;
      p += m * m;
      num += k * binHz * m; den += m;
    }
    if (t > 0) { flux[t] = f / bins; lowFlux[t] = lf / lowBins; }
    power[t] = p / 2;          // a sine of amplitude A gives ~A^2/2 (its mean square)
    lowPower[t] = lp / 2;
    centroid[t] = den > 1e-9 ? num / den : 0;
    if (vocal) {
      let vp = 0, lg = 0;
      for (let k = vLo; k <= vHi; k++) { const m2 = mag[k] * mag[k]; vp += m2; lg += Math.log(m2 + 1e-12); }
      const cnt = vHi - vLo + 1, am = vp / cnt;
      vocalPower[t] = vp / 2;   // same scale as `power`
      flatness[t] = am > 1e-10 ? Math.min(1, Math.exp(lg / cnt) / am) : 1;
    }
    if (bandsN) for (let k = 1, at = t * bandsN; k < bins; k++) bandPower[at + bandOf[k]] += mag[k] * mag[k];
    const tmp = prev; prev = cur; cur = tmp;
  });

  return {
    sampleRate, frameSize: n, hop, frames,
    fps: sampleRate / hop,
    /** Time (s) of the centre of frame t (fractional t allowed). */
    frameTime: (t) => (t * hop + n / 2) / sampleRate,
    flux, lowFlux, power, lowPower, centroid,
    ...(vocal ? { vocalPower, flatness } : {}),
    ...(bandsN ? { bandPower } : {}),
  };
}
