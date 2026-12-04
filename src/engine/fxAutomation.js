// In-track effect automation (drop builds) and the low-frequency clash check for transition plans.
//
// Event semantics (shared with transition plans, mirroring Web Audio AudioParam scheduling):
//   ramp 'set'    → value jumps at t
//   ramp 'linear' → value ramps linearly from the previous event of that deck+param to `value`, arriving at t
//   ramp 'exp'    → same, exponentially (used for filter frequencies)

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const round3 = (x) => Math.round(x * 1000) / 1000;

const BUILD_BARS = 4;
const MIN_LEAD_SECONDS = 6;
const MIN_INTENSITY = 0.4;

/** True when a track has measured (not estimated) tempo and structure. */
function analysed(track) {
  return Boolean(track && track.structure && track.bpm > 0 && !track.estimated);
}

function beatSeconds(track) {
  const bi = track.structure?.beatInterval;
  return bi > 0 ? bi : 60 / track.bpm;
}

/**
 * Drop build: over the 4 bars before the next drop, gently thin the lows (eqLow −6 dB, high-pass up to 120 Hz)
 * so the drop hits harder when everything comes back, plus a short master bass punch decaying over one bar.
 * Returns null when not appropriate (low intensity, unanalysed track, no drop at least 6 s ahead, or the drop is
 * inside the outro where the next transition will happen).
 */
export function planDropBuild(track, position, { intensity = 0.5 } = {}) {
  if (!(intensity >= MIN_INTENSITY) || !analysed(track)) return null;
  const drops = Array.isArray(track.structure.drops) ? track.structure.drops : [];
  const outro = track.structure.outroStart;
  const drop = drops
    .filter((d) => Number.isFinite(d) && d - position >= MIN_LEAD_SECONDS && !(outro > 0 && d >= outro))
    .sort((a, b) => a - b)[0];
  if (drop === undefined) return null;

  const beat = beatSeconds(track);
  const bar = 4 * beat;
  // Start 4 bars before the drop, or on the next bar line if the drop is closer than that.
  const ideal = drop - BUILD_BARS * bar;
  const at = ideal >= position ? ideal : drop - Math.floor((drop - position) / bar) * bar;
  const len = drop - at;
  if (len < bar) return null;

  const punch = round3(1.5 + 1.5 * clamp((intensity - MIN_INTENSITY) / (1 - MIN_INTENSITY), 0, 1));
  const lastBeat = len - beat;
  const ev = (t, deck, param, value, ramp = 'set') => ({ t: round3(t), deck, param, value, ramp });
  const events = [
    ev(0, 'current', 'eqLow', 0),
    ev(0, 'current', 'hpf', 20),
    ev(lastBeat, 'current', 'eqLow', -6, 'linear'),
    ev(lastBeat, 'current', 'hpf', 120, 'exp'),
    // Everything back on the drop.
    ev(len, 'current', 'eqLow', 0),
    ev(len, 'current', 'hpf', 20),
    ev(len, 'master', 'bassPunch', punch),
    ev(len + bar, 'master', 'bassPunch', 0, 'linear'),
  ];
  return { at: round3(at), drop: round3(drop), events };
}

// ---------------------------------------------------------------------------------------------------------
// Low-frequency clash detection

const DEFAULTS = { gain: 1, eqLow: 0 };

/** Value of one deck+param at time x, following Web Audio ramp semantics. */
function valueAt(list, x, fallback) {
  let value = fallback;
  let prev = null;
  for (const e of list) {
    if (e.t <= x) {
      value = e.value;
      prev = e;
      continue;
    }
    // x lies before e: if e ramps, we are on the way from prev to e.
    if (e.ramp === 'linear' || e.ramp === 'exp') {
      const t0 = prev ? prev.t : 0;
      const v0 = prev ? prev.value : fallback;
      const f = e.t > t0 ? (x - t0) / (e.t - t0) : 1;
      if (e.ramp === 'exp' && v0 > 0 && e.value > 0) value = v0 * (e.value / v0) ** f;
      else value = v0 + (e.value - v0) * f;
    }
    break;
  }
  return value;
}

/**
 * True if at any moment two decks both play bass: eqLow above −10 dB while gain above 0.3.
 * 'in' decks are silent until their `play` event; any deck is silent after its `stop`.
 */
export function hasLowClash(events) {
  if (!Array.isArray(events) || !events.length) return false;
  const decks = [...new Set(events.map((e) => e.deck).filter((d) => d && d !== 'master'))];
  if (decks.length < 2) return false;

  const byKey = new Map();
  const startAt = {};
  const stopAt = {};
  for (const e of events) {
    if (e.param === 'play') startAt[e.deck] = Math.min(startAt[e.deck] ?? Infinity, e.t);
    else if (e.param === 'stop') stopAt[e.deck] = Math.min(stopAt[e.deck] ?? Infinity, e.t);
    else {
      const k = `${e.deck}:${e.param}`;
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k).push(e);
    }
  }
  for (const list of byKey.values()) list.sort((a, b) => a.t - b.t);

  const audible = (deck, x) => {
    const start = deck === 'in' ? startAt[deck] ?? Infinity : startAt[deck] ?? -Infinity;
    if (x < start || x >= (stopAt[deck] ?? Infinity)) return false;
    const gain = valueAt(byKey.get(`${deck}:gain`) || [], x, DEFAULTS.gain);
    const low = valueAt(byKey.get(`${deck}:eqLow`) || [], x, DEFAULTS.eqLow);
    return gain > 0.3 && low > -10;
  };

  const end = Math.max(...events.map((e) => e.t));
  for (const x of samplePoints(events, end)) {
    if (decks.filter((d) => audible(d, x)).length >= 2) return true;
  }
  return false;
}

// Every event time plus a dense grid (ramps are monotone, so 400+ samples catch any overlap of thresholds).
function samplePoints(events, end) {
  const points = new Set(events.map((e) => e.t));
  const steps = Math.max(400, Math.ceil(end / 0.01));
  for (let i = 0; i <= steps && end > 0; i++) points.add((end * i) / steps);
  return [...points].sort((a, b) => a - b);
}
