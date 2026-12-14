// SONARA audio analysis entry point (see docs/ARCHITECTURE.md §3).
// Pure JavaScript with no DOM/Node APIs: runs in a browser Web Worker and in Node.

import { decimate, round } from './dsp.js';
import { computeFeatures } from './features.js';
import { detectTempo } from './tempo.js';
import { detectKey } from './key.js';
import { detectStructure, computeBarEnergy } from './structure.js';
import { detectVocalRegions } from './vocals.js';
import { labelSections } from './sections.js';
import { ANALYSIS_VERSION } from './version.js';
import { measureLoudness } from './loudness.js';
import { computeMixProfile, PROFILE_BANDS } from './mixProfile.js';
import { computeEnergy, computeDanceability, computeWaveform } from './energy.js';

export { FFT, getFFT, hann, stft, decimate } from './dsp.js';
export { computeFeatures } from './features.js';
export { detectTempo, meterFromAccents, DRIFT_MS } from './tempo.js';
export { detectKey, computeChroma } from './key.js';
export { detectStructure, computeBarEnergy } from './structure.js';
export { detectVocalRegions, vocalCoverage, instrumentalWindows, VOCAL_DEFAULTS } from './vocals.js';
export { labelSections, SECTION_LABELS } from './sections.js';
export { ANALYSIS_VERSION, analysisVersionOf } from './version.js';
export { measureLoudness, integratedLoudness } from './loudness.js';
export { computeEnergy, computeDanceability, computeWaveform } from './energy.js';

const ANALYSIS_RATE = 22050;
const WAVEFORM_POINTS = 200;

/** Copy to a Float32Array with non-finite samples replaced by 0 (only copies when needed). */
function sanitize(samples) {
  let x = samples instanceof Float32Array ? samples : Float32Array.from(samples || []);
  for (let i = 0; i < x.length; i++) {
    if (!Number.isFinite(x[i])) {
      if (x === samples) x = Float32Array.from(samples);
      for (let j = i; j < x.length; j++) if (!Number.isFinite(x[j])) x[j] = 0;
      break;
    }
  }
  return x;
}

/**
 * Analyse a mono track.
 * @param {Float32Array} samples  mono PCM (-1..1); stereo must be downmixed by the caller
 * @param {number} sampleRate     Hz
 * @param {{onProgress?: (fraction:number) => void, vocals?: {samples: Float32Array, sampleRate: number}}} opts
 *   `vocals`: the separated vocal stem (Remix Studio) → also `vocalRegions`, used for the section labels
 */
export function analyzeTrack(samples, sampleRate, opts = {}) {
  if (!(sampleRate > 0) || !Number.isFinite(sampleRate)) throw new TypeError(`Invalid sampleRate: ${sampleRate}`);
  const progress = (p) => { if (typeof opts.onProgress === 'function') { try { opts.onProgress(p); } catch { /* ignore UI errors */ } } };
  progress(0);

  const x = sanitize(samples);
  const duration = x.length / sampleRate;
  const loudness = measureLoudness(x, sampleRate);
  const waveform = computeWaveform(x, WAVEFORM_POINTS);
  progress(0.1);

  // Work at ~22 kHz: plenty for rhythm, key and structure, and 2x cheaper than 44.1 kHz.
  const factor = Math.max(1, Math.floor(sampleRate / ANALYSIS_RATE));
  const y = decimate(x, factor);
  const sr = sampleRate / factor;
  progress(0.25);

  const features = computeFeatures(y, sr, { vocal: true, bands: PROFILE_BANDS });
  progress(0.5);
  const tempo = detectTempo(y, sr, { features });
  progress(0.65);
  const key = detectKey(y, sr);
  progress(0.85);
  const bars = computeBarEnergy(features, tempo, y.length / sr);
  const structure = detectStructure(y, sr, { features, tempo, bars });
  const energy = computeEnergy(features, loudness.lufs);
  const danceability = computeDanceability(tempo);
  const vocalRegions = opts.vocals && opts.vocals.samples ? detectVocalRegions(opts.vocals.samples, opts.vocals.sampleRate) : null;
  const sectionLabels = labelSections(structure, { duration, bars, vocalRegions });
  const mix = computeMixProfile(features, tempo, bars);
  progress(1);

  return {
    duration: round(duration, 3),
    bpm: tempo.bpm,
    bpmConfidence: tempo.confidence,
    beatInterval: round(tempo.beatInterval, 6),
    beatOffset: tempo.beatOffset,
    key: { tonic: key.tonic, mode: key.mode, camelot: key.camelot, confidence: key.confidence },
    energy,
    danceability,
    loudness,
    structure,
    waveform,
    meter: { beats: tempo.meter, confidence: tempo.meterConfidence },
    drift: { detected: tempo.drift, ms: tempo.driftMs },
    sectionLabels,
    ...(vocalRegions ? { vocalRegions } : {}),
    ...(mix ? { mix } : {}),
    version: ANALYSIS_VERSION,
  };
}

export default analyzeTrack;
