// Output level measurement and the automatic safety trim (pure, Node-testable).
import { SILENCE_DB, gainToDb } from './dsp-curves.js';

/** Sample peak of a block in dBFS (silence → −120). */
export function peakDb(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const a = Math.abs(samples[i]);
    if (a > peak) peak = a;
  }
  return gainToDb(peak);
}

/** RMS level of a block in dBFS (silence/empty → −120). */
export function rmsDb(samples) {
  if (!samples.length) return SILENCE_DB;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return gainToDb(Math.sqrt(sum / samples.length));
}

/** Fraction (0..1) of samples at or above `threshold` in magnitude. */
export function clippedRatio(samples, threshold = 0.999) {
  if (!samples.length) return 0;
  let n = 0;
  for (let i = 0; i < samples.length; i++) if (Math.abs(samples[i]) >= threshold) n++;
  return n / samples.length;
}

const TRIM_STEP_DB = 1;
const TRIM_FLOOR_DB = -12;
const RECOVER_STEP_DB = 0.5;
const RECOVER_EVERY_S = 5;
const SUSTAIN_S = 0.3;          // trouble must persist this long before each trim step
const CLIP_RATIO_LIMIT = 0.001; // > 0.1 % of samples pinned at full scale = clipping
const MIN_CREST_DB = 3;         // a sine is 3.01 dB; less means flattened (distorted) peaks
const CREST_GATE_DB = -30;      // ignore crest factor of quiet signals
const EPS = 1e-9;               // tolerance for accumulated dt rounding

/**
 * Watches the output meters and returns an extra attenuation (`trimDb`, ≤ 0).
 * Sustained clipping or a collapsed crest factor (distortion) trims 1 dB per 0.3 s of
 * trouble, down to −12 dB. After 5 s of clean signal it gives back 0.5 dB, repeating
 * until the trim is 0 again.
 */
export function createSafetyMonitor({ ceilingDb = -1, trimDb: initialTrimDb = 0 } = {}) {
  let trimDb = Number.isFinite(initialTrimDb) ? Math.min(0, Math.max(TRIM_FLOOR_DB, initialTrimDb)) : 0;
  let troubleTime = 0;
  let cleanTime = 0;

  function update({ peak = SILENCE_DB, rms = SILENCE_DB, clippedRatio: ratio = 0, dt = 0.1 } = {}) {
    const clipping = ratio > CLIP_RATIO_LIMIT || peak > ceilingDb + 0.5;
    const distortion = rms > CREST_GATE_DB && peak - rms < MIN_CREST_DB;

    if (clipping || distortion) {
      cleanTime = 0;
      troubleTime += dt;
      while (troubleTime >= SUSTAIN_S - EPS && trimDb > TRIM_FLOOR_DB) {
        troubleTime -= SUSTAIN_S;
        trimDb = Math.max(TRIM_FLOOR_DB, trimDb - TRIM_STEP_DB);
      }
      if (trimDb <= TRIM_FLOOR_DB) troubleTime = 0;
    } else {
      troubleTime = Math.max(0, troubleTime - dt);
      cleanTime += dt;
      while (cleanTime >= RECOVER_EVERY_S - EPS && trimDb < 0) {
        cleanTime -= RECOVER_EVERY_S;
        trimDb = Math.min(0, trimDb + RECOVER_STEP_DB);
      }
      if (trimDb === 0) cleanTime = 0;
    }
    return { trimDb, clipping, distortion };
  }

  function reset() {
    trimDb = 0;
    troubleTime = 0;
    cleanTime = 0;
  }

  /**
   * Change the ceiling in place. The current trim is kept (it only recovers through the slow 0.5 dB / 5 s path),
   * so switching profiles never lets a trimmed-down hot track jump back to full level.
   */
  function setCeiling(db) {
    if (Number.isFinite(db)) ceilingDb = db;
  }

  return { update, reset, setCeiling, get trimDb() { return trimDb; }, get ceilingDb() { return ceilingDb; } };
}
