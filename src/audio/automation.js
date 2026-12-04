// Schedules transition/FX automation events onto AudioParams (pure, Node-testable).
import { EXP_MIN } from './dsp-curves.js';

const ACTIONS = new Set(['play', 'stop']);

/**
 * Schedule `events` ({ t, deck, param, value, ramp }) at `startTime + t`.
 * `resolveParam(deck, param)` returns an AudioParam-like object or null (unsupported →
 * skipped). `play`/`stop` are not scheduled; they come back as `[{ at, deck, action }]`
 * (absolute context time, sorted) for the caller to execute.
 *
 * Ramps in Web Audio run from the previous automation event, so the first time a param
 * is touched its old automation is cancelled and its current value is anchored at
 * `startTime`; otherwise a ramp would start from whenever the param last changed.
 */
export function scheduleEvents(events, resolveParam, startTime) {
  const actions = [];
  const tracks = new Map(); // AudioParam → { value, time } of the last scheduled point
  const sorted = [...(events ?? [])]
    .filter((e) => e && Number.isFinite(e.t))
    .sort((a, b) => a.t - b.t);

  for (const event of sorted) {
    const at = startTime + Math.max(0, event.t);
    if (ACTIONS.has(event.param)) {
      actions.push({ at, deck: event.deck, action: event.param });
      continue;
    }
    if (!Number.isFinite(event.value)) continue;
    const param = resolveParam(event.deck, event.param);
    if (!param) continue;
    const track = anchor(param, tracks, startTime);
    scheduleOne(param, track, event.ramp, event.value, at);
  }
  return actions.sort((a, b) => a.at - b.at);
}

function anchor(param, tracks, startTime) {
  let track = tracks.get(param);
  if (!track) {
    const value = Number.isFinite(param.value) ? param.value : 0;
    param.cancelScheduledValues(startTime);
    param.setValueAtTime(value, startTime);
    track = { value, time: startTime };
    tracks.set(param, track);
  }
  return track;
}

function scheduleOne(param, track, ramp, value, at) {
  if (ramp === 'linear') {
    param.linearRampToValueAtTime(value, at);
  } else if (ramp === 'exp') {
    value = scheduleExp(param, track, value, at);
  } else {
    param.setValueAtTime(value, at);
  }
  track.value = value;
  track.time = at;
}

/**
 * Exponential ramps are only defined between two positive values. Targets ≤ 0 are
 * clamped to EXP_MIN (a fade to silence), and a start at 0 is lifted to EXP_MIN.
 * Signed-domain params (dB values below 0) can't ramp exponentially without flipping
 * meaning, so they fall back to a linear ramp.
 */
function scheduleExp(param, track, value, at) {
  if (value < 0 || track.value < 0) {
    param.linearRampToValueAtTime(value, at);
    return value;
  }
  const target = Math.max(EXP_MIN, value);
  if (track.value < EXP_MIN) param.setValueAtTime(EXP_MIN, track.time);
  param.exponentialRampToValueAtTime(target, at);
  return target;
}

/**
 * Equal-power crossfade curves (cos/sin quarter wave): out² + in² = 1 at every step, so
 * perceived loudness stays constant through the fade. Usable with setValueCurveAtTime.
 */
export function equalPowerCurve(steps = 64) {
  const n = Math.max(2, Math.floor(steps));
  const fadeOut = new Float32Array(n);
  const fadeIn = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const { out, in: inGain } = equalPowerGains(i / (n - 1));
    fadeOut[i] = out;
    fadeIn[i] = inGain;
  }
  return { out: fadeOut, in: fadeIn };
}

/** Equal-power gains at crossfade position x (0 = all out, 1 = all in). */
export function equalPowerGains(x) {
  const p = Math.min(1, Math.max(0, x)) * (Math.PI / 2);
  return { out: Math.cos(p), in: Math.sin(p) };
}
