// Beat-phase math for the phase lock between the two decks (pure, Node-testable).
// Positions are media seconds of each deck's own track, so each deck's own beat grid applies whatever its
// playbackRate is; the out deck is the reference.

import { SEEK_MAX_GAIN } from '../shared/protocol.js';

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Wrap x into [-0.5, 0.5). */
export function wrapHalf(x) {
  return x - Math.floor(x + 0.5);
}

/** Beat phase in [0, 1) at media position `pos`. */
export function beatPhase(pos, { beatInterval, beatOffset = 0 }) {
  if (!(beatInterval > 0) || !Number.isFinite(pos)) return 0;
  const beats = (pos - beatOffset) / beatInterval;
  const ph = beats - Math.floor(beats);
  return ph >= 1 ? 0 : ph;
}

/**
 * Phase error of the in deck relative to the out deck, in beats, wrapped to [-0.5, 0.5).
 * Positive = the in deck is ahead (its beats land early), so it must slow down / move back.
 */
export function phaseError(outPos, outBeat, inPos, inBeat) {
  return wrapHalf(beatPhase(inPos, inBeat) - beatPhase(outPos, outBeat));
}

/**
 * Proportional correction: the rate to apply on the in deck, at most ±maxNudge around baseRate, nothing
 * inside the dead-band (no audible rate jitter once locked).
 */
export function correction(err, baseRate, { kP = 0.04, maxNudge = 0.005, deadband = 0.01 } = {}) {
  const base = Number.isFinite(baseRate) && baseRate > 0 ? baseRate : 1;
  if (!Number.isFinite(err) || Math.abs(err) < deadband) return base;
  return base * (1 - clamp(kP * err, -maxNudge, maxNudge));
}

/** A phase error this large is fixed by a seek, allowed only while the in deck is inaudible (gain < 0.05). */
export function needsHardAlign(err, { threshold = 0.12 } = {}) {
  return Number.isFinite(err) && Math.abs(err) > threshold;
}

/** Media seconds to seek the in deck by to cancel `err` beats (negative = move back). */
export function seekForError(err, inBeat) {
  if (!Number.isFinite(err) || !(inBeat?.beatInterval > 0)) return 0;
  return -err * inBeat.beatInterval;
}

/**
 * Beat grid of a Track: { beatInterval, beatOffset } from its bpm (structure.beatInterval when present) and
 * structure.beatOffset. Null when the tempo is unknown, or (by default) only estimated.
 */
export function bpmToBeat(track, { requireMeasured = true, outro = false } = {}) {
  if (!track || !(track.bpm > 0)) return null;
  if (requireMeasured && track.estimated === true) return null;
  // A partial analysis whose tail tempo disagreed with the head keeps the tail's own grid for the outro: that is
  // the region heard while this track is the out deck.
  const og = track.structure?.outroGrid;
  if (outro && og && og.beatInterval > 0 && Number.isFinite(og.beatOffset)) return { beatInterval: og.beatInterval, beatOffset: og.beatOffset };
  const bi = track.structure?.beatInterval > 0 ? track.structure.beatInterval : track.beatInterval > 0 ? track.beatInterval : 60 / track.bpm;
  const off = Number.isFinite(track.structure?.beatOffset) ? track.structure.beatOffset : 0;
  return { beatInterval: bi, beatOffset: off };
}

/**
 * Fold the in deck's grid by powers of two so its real-time beat (beatInterval / inRate) is closest to the
 * out deck's real-time beat (beatInterval / outRate): a track analysed at half/double tempo still locks.
 */
export function foldBeat(inBeat, inRate, outBeat, outRate = 1) {
  if (!inBeat || !outBeat || !(inBeat.beatInterval > 0) || !(outBeat.beatInterval > 0)) return inBeat;
  const target = outBeat.beatInterval / (outRate > 0 ? outRate : 1);
  const r = inRate > 0 ? inRate : 1;
  let bi = inBeat.beatInterval;
  for (let i = 0; i < 4 && bi / r > target * 1.5; i++) bi /= 2;
  for (let i = 0; i < 4 && bi / r < target / 1.5; i++) bi *= 2;
  return { beatInterval: bi, beatOffset: inBeat.beatOffset };
}

/**
 * True when the two decks' real-time tempos (after folding) are within `tolerance` (2 %): only then does a
 * phase lock make musical sense.
 */
export function canSync(outBeat, inBeat, { inRate = 1, outRate = 1, tolerance = 0.02 } = {}) {
  if (!outBeat || !inBeat) return false;
  const folded = foldBeat(inBeat, inRate, outBeat, outRate);
  const outReal = outBeat.beatInterval / (outRate > 0 ? outRate : 1);
  const inReal = folded.beatInterval / (inRate > 0 ? inRate : 1);
  return Math.abs(inReal / outReal - 1) <= tolerance;
}

/**
 * One step of the lock. Given the extrapolated positions of both decks at the same instant, returns
 * { err, action: 'seek', seekBy } | { err, action: 'rate', rate } | { err, action: 'none' }.
 * `inGain` is the in deck's current fader gain (from the plan); seeking needs inGain < 0.05.
 */
/**
 * How hard the lock may push, by how loud the in deck is: a quiet incoming track can be bent several percent
 * (tempo only, the pitch is preserved) without anyone noticing, which closes a large error in a few beats;
 * at full level only ±0.5 % is allowed. Live test: a blend that started 0.45 beat off took 30 s at ±0.5 %.
 */
export function nudgeGains(inGain) {
  if (inGain < 0.3) return { kP: 0.12, maxNudge: 0.04 };
  if (inGain < 0.6) return { kP: 0.08, maxNudge: 0.02 };
  return { kP: 0.04, maxNudge: 0.005 };
}

/** Seeking is allowed while the in deck is at most this loud (−18 dB under a full-level out deck). */
export { SEEK_MAX_GAIN };
const INTEGRAL_MAX = 0.1; // beat·s

export function syncStep({ outPos, inPos, outBeat, inBeat, inRate = 1, outRate = 1, inGain = 1, opts = {}, state, dt = 0.05 }) {
  const folded = foldBeat(inBeat, inRate, outBeat, outRate);
  const err = phaseError(outPos, outBeat, inPos, folded);
  if (!Number.isFinite(err)) return { err: 0, action: 'none' };
  opts = { ...nudgeGains(inGain), ...opts };
  if (inGain < (opts.seekMaxGain ?? SEEK_MAX_GAIN) && needsHardAlign(err, opts)) {
    if (state) state.integral = 0;
    return { err, action: 'seek', seekBy: seekForError(err, folded) };
  }
  // PI: the integral term removes the steady error a constant rate mismatch would leave with P alone.
  let e = err;
  if (state) {
    const ki = opts.kI ?? 0.25; // per second, relative to kP
    const kP = opts.kP ?? 0.04;
    const maxNudge = opts.maxNudge ?? 0.005;
    // A change of nudge stage (gain band) changes what the integral means: start it again.
    if (state.stage !== undefined && state.stage !== kP) state.integral = 0;
    state.stage = kP;
    const prev = state.integral || 0;
    // Anti-windup (conditional integration): don't accumulate while the output is already saturated in the
    // direction the error pushes, or the lock overshoots and holds an opposite offset while it unwinds.
    const saturated = Math.abs(kP * (err + ki * prev)) >= maxNudge && Math.sign(err) === Math.sign(err + ki * prev);
    state.integral = saturated ? prev : clamp(prev + err * Math.max(0, Math.min(1, dt)), -INTEGRAL_MAX, INTEGRAL_MAX);
    e = err + ki * state.integral;
  }
  return { err, action: 'rate', rate: correction(e, inRate, opts) };
}
