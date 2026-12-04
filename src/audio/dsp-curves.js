// Pure DSP helpers used by the Web Audio engine (engine.js).
// Everything here is deterministic and free of browser globals so it can be tested in Node.

export const SILENCE_DB = -120;
export const EXP_MIN = 1e-4; // smallest value an exponential ramp may start/end at

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export function dbToGain(db) {
  return Math.pow(10, db / 20);
}

export function gainToDb(gain) {
  const g = Math.abs(gain);
  if (!(g > 0)) return SILENCE_DB;
  return Math.max(SILENCE_DB, 20 * Math.log10(g));
}

// ---------------------------------------------------------------------------
// Waveshaper curves
// ---------------------------------------------------------------------------

/**
 * Final-stage soft clipper. Identity below `knee`, then a tanh knee that approaches
 * (but never reaches) full scale. The curve covers inputs in [-range, range]; the engine
 * puts a 1/range gain in front of the WaveShaper so the curve index maps back to the
 * real signal level, i.e. small signals pass at unity gain and +12 dB overs (range 4)
 * are still rounded off instead of hard-clipped.
 */
export function softClipCurve(samples = 4096, { knee = 0.9, range = 4 } = {}) {
  const curve = new Float32Array(samples);
  const span = 1 - knee;
  for (let i = 0; i < samples; i++) {
    const u = ((i / (samples - 1)) * 2 - 1) * range;
    const a = Math.abs(u);
    const y = a <= knee ? a : knee + span * Math.tanh((a - knee) / span);
    // Guard against float32 rounding up to exactly 1.0.
    curve[i] = Math.sign(u) * Math.min(y, 0.99999);
  }
  return curve;
}

/**
 * Automatic makeup gain (dB, ≥ 0) that a Web Audio DynamicsCompressorNode adds to its whole output.
 * The spec (and Chrome's DynamicsCompressorKernel) apply (1 / fullRangeGain)^0.6, where fullRangeGain is the
 * static curve's gain for a 0 dBFS input; there is no way to switch it off. For a hard knee (knee 0) the curve
 * maps 0 dBFS to T·(1 − 1/ratio) dB, so the makeup is 0.6 · |T| · (1 − 1/ratio).
 */
export function compressorMakeupDb(thresholdDb, ratio) {
  const t = Math.min(0, Number.isFinite(thresholdDb) ? thresholdDb : 0);
  const r = Math.max(1, Number.isFinite(ratio) ? ratio : 1);
  const db = -0.6 * t * (1 - 1 / r);
  return db === 0 ? 0 : db; // avoid -0
}

/**
 * Gains around the output stage so it really holds `ceilingDb`:
 * - `makeup`: fixed gain after the limiter that cancels the compressor's automatic makeup gain, so a peak at the
 *   threshold leaves the limiter at the threshold (= ceiling) instead of 0.57·|ceiling| dB above it.
 * - `clipIn` / `clipOut`: scale the soft clipper so its knee and asymptote follow the ceiling (the curve itself is
 *   built for full scale; `clipIn` maps ceiling → curve input 1/range, `clipOut` maps curve output 1 → ceiling).
 */
export function ceilingStageGains(ceilingDb, { ratio = 20, range = 4 } = {}) {
  const ceiling = dbToGain(Math.min(0, ceilingDb));
  return {
    makeup: dbToGain(-compressorMakeupDb(ceilingDb, ratio)),
    clipIn: 1 / (range * ceiling),
    clipOut: ceiling,
  };
}

/**
 * Static (steady-state) output level in dBFS of a Web Audio hard-knee compressor for a constant input level,
 * including its automatic makeup gain. Used to check the limiter stage arithmetic in tests.
 */
export function compressorStaticOutputDb(inputDb, thresholdDb, ratio) {
  const curve = inputDb <= thresholdDb ? inputDb : thresholdDb + (inputDb - thresholdDb) / ratio;
  return curve + compressorMakeupDb(thresholdDb, ratio);
}

/**
 * Bass-enhancer saturation: normalised tanh. Applied only to the low-passed band, it
 * generates odd harmonics (3rd, 5th) of the kick/bass fundamentals so the bass is
 * perceived on speakers that can't reproduce the fundamental, without adding much energy.
 */
export function saturationCurve(samples = 2048, drive = 2.5) {
  const curve = new Float32Array(samples);
  const norm = Math.tanh(drive);
  for (let i = 0; i < samples; i++) {
    const x = (i / (samples - 1)) * 2 - 1;
    curve[i] = Math.tanh(drive * x) / norm;
  }
  return curve;
}

// ---------------------------------------------------------------------------
// Reverb impulse response
// ---------------------------------------------------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Synthetic stereo room: pre-delay, then exponentially decaying noise that gets darker
 * over time (one-pole low-pass whose cutoff falls as the tail decays, like air/wall
 * absorption of high frequencies). Left/right use different noise for a wide image.
 * `seconds` is the RT60-ish length: the envelope reaches −60 dB at the end.
 */
export function impulseResponse(sampleRate, { seconds = 2.2, preDelay = 0.015, seed = 1 } = {}) {
  const length = Math.max(1, Math.round(seconds * sampleRate));
  const start = Math.min(length - 1, Math.round(preDelay * sampleRate));
  const decayPerSample = Math.log(1000) / Math.max(1, length - start); // −60 dB over the tail
  return [seed, seed + 7919].map((channelSeed) => {
    const rand = mulberry32(channelSeed);
    const data = new Float32Array(length);
    let lp = 0;
    for (let i = start; i < length; i++) {
      const progress = (i - start) / (length - start);
      const env = Math.exp(-decayPerSample * (i - start));
      const coeff = 0.9 - 0.8 * progress; // 0.9 = bright early reflections, 0.1 = dark tail
      lp += coeff * ((rand() * 2 - 1) - lp);
      data[i] = lp * env;
    }
    return normalisePeak(data, 0.5);
  });
}

function normalisePeak(data, target) {
  let peak = 0;
  for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
  if (peak > 0) {
    const k = target / peak;
    for (let i = 0; i < data.length; i++) data[i] *= k;
  }
  return data;
}

// ---------------------------------------------------------------------------
// Stereo width (M/S)
// ---------------------------------------------------------------------------

/**
 * Gains for a 2×2 L/R matrix equivalent to M/S processing with side gain `width`
 * (0 = mono, 1 = unchanged, 2 = double side):
 *   L' = direct·L + cross·R,  R' = cross·L + direct·R
 * Widening raises uncorrelated power by (1 + w²)/2, so it is compensated to keep the
 * output from getting louder (and hotter into the limiter) than the input.
 */
export function msWidthGains(width) {
  const w = clamp(Number.isFinite(width) ? width : 1, 0, 2);
  const direct = (1 + w) / 2;
  const cross = (1 - w) / 2;
  const power = direct * direct + cross * cross;
  const k = power > 1 ? 1 / Math.sqrt(power) : 1;
  return { direct: direct * k, cross: cross * k };
}

// ---------------------------------------------------------------------------
// Loudness normaliser
// ---------------------------------------------------------------------------

/** Exponential smoothing of a dB reading with time constant `tau` seconds. */
export function smoothDb(prevDb, nextDb, dt, tau = 3) {
  if (!Number.isFinite(prevDb) || prevDb <= SILENCE_DB) return nextDb;
  const a = 1 - Math.exp(-dt / tau);
  return prevDb + a * (nextDb - prevDb);
}

/**
 * One step of the slow auto-gain. Moves `gainDb` toward (targetDb − measuredDb), where
 * the measurement is taken before the normaliser (feed-forward, no feedback loop).
 * Cuts move faster than boosts so loud passages are tamed quickly while quiet ones are
 * lifted gently (no pumping). Below `gateDb` (breakdowns, silence) the gain is held.
 */
export function loudnessGainStep(gainDb, measuredDb, {
  targetDb = -14, dt = 0.1, maxBoostDb = 6, maxCutDb = 12,
  boostRateDbPerSec = 0.5, cutRateDbPerSec = 2, gateDb = -45,
} = {}) {
  if (!Number.isFinite(measuredDb) || measuredDb < gateDb) return gainDb;
  const desired = clamp(targetDb - measuredDb, -maxCutDb, maxBoostDb);
  const diff = desired - gainDb;
  const maxStep = (diff > 0 ? boostRateDbPerSec : cutRateDbPerSec) * dt;
  return gainDb + clamp(diff, -maxStep, maxStep);
}

/** Glide a dB gain back to 0 at `rateDbPerSec` (used when the normaliser is switched off). */
export function towardZero(db, dt, rateDbPerSec = 1) {
  const step = rateDbPerSec * dt;
  return Math.abs(db) <= step ? 0 : db - Math.sign(db) * step;
}

/** Loudness `amount` 0..1 → how far (dB) the normaliser may boost/cut. */
export function loudnessRange(amount) {
  const a = clamp(amount, 0, 1);
  return { maxBoostDb: 2 + 6 * a, maxCutDb: 4 + 8 * a };
}

// ---------------------------------------------------------------------------
// FX amount mappings (amount is always 0..1)
// ---------------------------------------------------------------------------

/**
 * Compressor strength: 0 = bypass-equivalent (ratio 1), 0.5 = the profile's design,
 * 1 = 12 dB lower threshold and double ratio (capped at 20:1).
 */
export function compressorParams(base, amount) {
  const a = clamp(amount, 0, 1);
  if (a <= 0.5) {
    const t = a / 0.5;
    return { ...base, threshold: base.threshold * t, ratio: 1 + (base.ratio - 1) * t };
  }
  const t = (a - 0.5) / 0.5;
  return {
    ...base,
    threshold: Math.max(-60, base.threshold - 12 * t),
    ratio: Math.min(20, base.ratio * (1 + t)),
  };
}

const FILTER_OPEN = { lpf: 20000, hpf: 20 };

/**
 * DJ-style single-knob filter: 0.5 = open, below sweeps a low-pass down to 200 Hz,
 * above sweeps a high-pass up to 1.5 kHz. Frequencies move exponentially (musically even).
 */
export function filterFromAmount(amount, enabled = true) {
  const a = clamp(Number.isFinite(amount) ? amount : 0.5, 0, 1);
  if (!enabled || Math.abs(a - 0.5) < 0.02) return { ...FILTER_OPEN };
  if (a < 0.5) {
    const t = (0.5 - a) / 0.5;
    return { lpf: 20000 * Math.pow(200 / 20000, t), hpf: 20 };
  }
  const t = (a - 0.5) / 0.5;
  return { lpf: 20000, hpf: 20 * Math.pow(1500 / 20, t) };
}

/** Delay FX: wet level and feedback (kept < 0.7 so the loop always decays). */
export function delayParams(amount, enabled = true) {
  const a = enabled ? clamp(amount, 0, 1) : 0;
  return { wet: 0.5 * a, feedback: a > 0 ? 0.2 + 0.45 * a : 0 };
}

/** Reverb FX: wet return level. */
export function reverbWet(amount, enabled = true) {
  return enabled ? 0.6 * clamp(amount, 0, 1) : 0;
}

/** Width FX: amount 0..1 ↔ width 0..2 (0.5 = unchanged). */
export const widthFromAmount = (amount, enabled = true) => (enabled ? 2 * clamp(amount, 0, 1) : 1);

// ---------------------------------------------------------------------------
// Bass enhancer
// ---------------------------------------------------------------------------

export const BASS_HARMONICS_MAX = 0.6; // linear gain of the saturated harmonic path at amount 1
export const SUB_SHELF_MAX_DB = 6;     // 50 Hz low-shelf boost at sub 1

/** Bass boost settings → enhancer node values. */
export function bassEnhancerGains({ enabled = false, amount = 0, sub = 0 } = {}) {
  if (!enabled) return { harmonics: 0, subDb: 0 };
  return {
    harmonics: BASS_HARMONICS_MAX * clamp(amount, 0, 1),
    subDb: SUB_SHELF_MAX_DB * clamp(sub, 0, 1),
  };
}

/** Worst-case low-end gain (dB) the enhancer adds: harmonics in phase + sub shelf. */
export function bassEnhancerBoostDb(bassBoost) {
  const { harmonics, subDb } = bassEnhancerGains(bassBoost);
  return gainToDb(1 + harmonics) + subDb;
}

// ---------------------------------------------------------------------------
// Beat sync (phase-locked loop)
// ---------------------------------------------------------------------------

/** Wrap x into [-0.5, 0.5). */
export function wrapHalf(x) {
  return x - Math.floor(x + 0.5);
}

/** Beat phase 0..1 of a deck at track time `pos` for a beat grid { bpm, offset }. */
export function beatPhase(pos, { bpm, offset = 0 }) {
  const beats = ((pos - offset) * bpm) / 60;
  return beats - Math.floor(beats);
}

/**
 * Phase error of the incoming deck relative to the outgoing deck, in beats, wrapped to
 * [-0.5, 0.5). Positive = incoming is ahead (its beats land early) → slow it down.
 */
export function beatPhaseError(outPos, outBeat, inPos, inBeat) {
  return wrapHalf(beatPhase(inPos, inBeat) - beatPhase(outPos, outBeat));
}

/**
 * Proportional correction: nudge the incoming deck's rate by up to ±maxNudge (0.5 %)
 * against the phase error. A small dead-band avoids audible rate jitter when locked.
 */
export function phaseCorrectionRate(baseRate, errorBeats, { gain = 0.05, maxNudge = 0.005, deadband = 0.01 } = {}) {
  if (!Number.isFinite(errorBeats) || Math.abs(errorBeats) < deadband) return baseRate;
  return baseRate * (1 - clamp(gain * errorBeats, -maxNudge, maxNudge));
}
