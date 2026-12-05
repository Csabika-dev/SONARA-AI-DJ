// Remix Studio, phase 3: the synthesised drum kit (docs/REMIX.md §6, plan D4). Recipes only: plain JSON that the
// sidecar (server/remix/worker.py `synth_voice`) turns into one-shots. Every sound is made from oscillators and
// filtered noise, so there are no samples and nothing to license.
//
// Recipe = {
//   duration /* s; for a `sustain` voice the hit's own length wins *\/, gainDb, drive /* 0..1 soft saturation *\/,
//   sustain? /* the length comes from the hit (risers) *\/,
//   layers: [{
//     osc: 'sine'|'triangle'|'noise'|'metal',
//     freq, freqEnd? /* Hz: a pitch envelope from freq to freqEnd *\/, sweep? /* s: exponential pitch time constant;
//       omitted = linear over the duration *\/, ratios? /* 'metal': square partials at freq × ratio *\/,
//     attack /* s *\/, decay /* s, exponential time constant; 0 = no decay *\/, rise? /* exponent: the level rises
//       over the whole duration instead (risers) *\/,
//     level /* linear *\/, filter?: { type: 'hp'|'lp'|'bp', hz, q }, bursts?: [s…] /* re-triggers (claps) *\/, seed?
//   }]
// }
// A hit's `pitch` (toms walking down in fills) multiplies every oscillator frequency of the voice (1 = as written,
// 0.5 = an octave lower); its `velocity` (0..1) is the gain. One-shots are rendered once per voice and pitch.

export const KIT_VERSION = 1;
export const VOICES = Object.freeze(['kick', 'clap', 'hat', 'openHat', 'perc', 'ride', 'tom', 'crash', 'riser']);
export const OSCILLATORS = Object.freeze(['sine', 'triangle', 'noise', 'metal']);
export const FILTERS = Object.freeze(['hp', 'lp', 'bp']);
const METAL = Object.freeze([2, 3, 4.16, 5.43, 6.79, 8.21]); // the classic 808 hat partial ratios

const kick = ({ start = 150, end = 48, sweep = 0.04, decay = 0.28, click = 0.25, drive = 0.2, gainDb = 0 } = {}) => ({
  duration: Math.max(0.35, decay * 2.4), gainDb, drive,
  layers: [
    { osc: 'sine', freq: start, freqEnd: end, sweep, attack: 0.001, decay, level: 1 },
    { osc: 'noise', attack: 0, decay: 0.006, level: click, filter: { type: 'hp', hz: 2500, q: 0.7 }, seed: 11 },
  ],
});
const clap = ({ hz = 1200, decay = 0.16, gainDb = -2 } = {}) => ({
  duration: 0.45, gainDb, drive: 0,
  layers: [
    { osc: 'noise', attack: 0.0005, decay: 0.008, level: 0.8, filter: { type: 'bp', hz, q: 1.1 }, bursts: [0, 0.011, 0.022], seed: 21 },
    { osc: 'noise', attack: 0.001, decay, level: 0.7, filter: { type: 'bp', hz, q: 0.9 }, bursts: [0.03], seed: 22 },
  ],
});
const snare = ({ tone = 185, decay = 0.14, hz = 3500, gainDb = -1 } = {}) => ({
  duration: 0.4, gainDb, drive: 0.15,
  layers: [
    { osc: 'triangle', freq: tone * 1.4, freqEnd: tone, sweep: 0.02, attack: 0.0005, decay: 0.07, level: 0.7 },
    { osc: 'noise', attack: 0.0005, decay, level: 0.8, filter: { type: 'hp', hz, q: 0.7 }, seed: 31 },
  ],
});
const rim = ({ gainDb = -4 } = {}) => ({
  duration: 0.12, gainDb, drive: 0,
  layers: [
    { osc: 'triangle', freq: 1700, attack: 0.0002, decay: 0.012, level: 0.8 },
    { osc: 'noise', attack: 0, decay: 0.006, level: 0.4, filter: { type: 'bp', hz: 2800, q: 2 }, seed: 32 },
  ],
});
const hat = ({ decay = 0.045, hz = 7500, gainDb = -9 } = {}) => ({
  duration: Math.max(0.12, decay * 5), gainDb, drive: 0,
  layers: [
    { osc: 'metal', freq: 40, ratios: [...METAL], attack: 0.0003, decay, level: 0.6, filter: { type: 'hp', hz, q: 0.7 } },
    { osc: 'noise', attack: 0.0003, decay: decay * 0.8, level: 0.5, filter: { type: 'hp', hz: hz + 1500, q: 0.7 }, seed: 41 },
  ],
});
const shaker = ({ hz = 6500, gainDb = -13 } = {}) => ({
  duration: 0.16, gainDb, drive: 0,
  layers: [{ osc: 'noise', attack: 0.012, decay: 0.035, level: 1, filter: { type: 'bp', hz, q: 1.4 }, seed: 51 }],
});
const conga = ({ freq = 330, gainDb = -8 } = {}) => ({
  duration: 0.3, gainDb, drive: 0,
  layers: [
    { osc: 'sine', freq: freq * 1.3, freqEnd: freq, sweep: 0.012, attack: 0.0005, decay: 0.09, level: 1 },
    { osc: 'noise', attack: 0, decay: 0.004, level: 0.2, filter: { type: 'bp', hz: 2000, q: 1 }, seed: 52 },
  ],
});
const ride = ({ gainDb = -15 } = {}) => ({
  duration: 1.4, gainDb, drive: 0,
  layers: [
    { osc: 'metal', freq: 60, ratios: [...METAL], attack: 0.0005, decay: 0.55, level: 0.5, filter: { type: 'bp', hz: 5200, q: 0.6 } },
    { osc: 'sine', freq: 2600, attack: 0.0005, decay: 0.25, level: 0.12 },
  ],
});
const tom = ({ freq = 120, gainDb = -5 } = {}) => ({
  duration: 0.5, gainDb, drive: 0.1,
  layers: [{ osc: 'sine', freq: freq * 1.6, freqEnd: freq, sweep: 0.05, attack: 0.001, decay: 0.2, level: 1 }],
});
const crash = ({ gainDb = -12 } = {}) => ({
  duration: 2.5, gainDb, drive: 0,
  layers: [
    { osc: 'noise', attack: 0.001, decay: 0.9, level: 0.7, filter: { type: 'hp', hz: 4500, q: 0.7 }, seed: 61 },
    { osc: 'metal', freq: 75, ratios: [...METAL], attack: 0.001, decay: 0.7, level: 0.4, filter: { type: 'hp', hz: 3000, q: 0.7 } },
  ],
});
const riser = ({ gainDb = -16 } = {}) => ({
  duration: 8, gainDb, drive: 0, sustain: true,
  layers: [
    { osc: 'noise', attack: 0, decay: 0, rise: 2.2, level: 0.8, filter: { type: 'hp', hz: 1800, q: 0.7 }, seed: 71 },
    { osc: 'sine', freq: 220, freqEnd: 1760, attack: 0, decay: 0, rise: 3, level: 0.15 },
  ],
});

/** Kit per style: which recipe each voice uses. */
const KITS = Object.freeze({
  house: { kick: kick({ start: 140, end: 50, decay: 0.26, drive: 0.15 }), clap: clap(), hat: hat(), openHat: hat({ decay: 0.22, gainDb: -12 }), perc: shaker(), ride: ride(), tom: tom() },
  'deep-house': { kick: kick({ start: 120, end: 46, decay: 0.3, click: 0.12, drive: 0.05, gainDb: -1 }), clap: rim(), hat: hat({ hz: 6500, gainDb: -12 }), openHat: hat({ decay: 0.25, hz: 6500, gainDb: -14 }), perc: shaker({ hz: 5500, gainDb: -14 }), ride: ride({ gainDb: -17 }), tom: tom({ freq: 110 }) },
  'tech-house': { kick: kick({ start: 155, end: 50, decay: 0.22, click: 0.35, drive: 0.25 }), clap: clap({ hz: 1400 }), hat: hat({ decay: 0.035 }), openHat: hat({ decay: 0.18, gainDb: -12 }), perc: conga({ freq: 360 }), ride: ride(), tom: tom({ freq: 140 }) },
  techno: { kick: kick({ start: 170, end: 45, decay: 0.34, click: 0.3, drive: 0.45, gainDb: 0.5 }), clap: clap({ hz: 1500, decay: 0.2, gainDb: -4 }), hat: hat({ decay: 0.03, hz: 8000 }), openHat: hat({ decay: 0.2, gainDb: -13 }), perc: conga({ freq: 420, gainDb: -10 }), ride: ride({ gainDb: -14 }), tom: tom({ freq: 100 }) },
  'melodic-techno': { kick: kick({ start: 150, end: 44, decay: 0.32, click: 0.2, drive: 0.3 }), clap: clap({ hz: 1100, decay: 0.22, gainDb: -5 }), hat: hat({ hz: 7000, gainDb: -11 }), openHat: hat({ decay: 0.24, gainDb: -14 }), perc: shaker({ gainDb: -15 }), ride: ride({ gainDb: -16 }), tom: tom({ freq: 105 }) },
  'progressive-house': { kick: kick({ start: 145, end: 48, decay: 0.28, drive: 0.2 }), clap: clap({ hz: 1250 }), hat: hat(), openHat: hat({ decay: 0.22, gainDb: -12 }), perc: shaker(), ride: ride({ gainDb: -14 }), tom: tom() },
  'drum-and-bass': { kick: kick({ start: 180, end: 55, sweep: 0.025, decay: 0.16, click: 0.4, drive: 0.3 }), clap: snare({ tone: 200, decay: 0.12, gainDb: 0 }), hat: hat({ decay: 0.03, hz: 8500 }), openHat: hat({ decay: 0.16, gainDb: -12 }), perc: shaker({ hz: 7000 }), ride: ride({ gainDb: -14 }), tom: tom({ freq: 150 }) },
  'hip-hop': { kick: kick({ start: 110, end: 42, sweep: 0.06, decay: 0.5, click: 0.15, drive: 0.25, gainDb: 0.5 }), clap: snare({ tone: 170, decay: 0.16 }), hat: hat({ decay: 0.04, hz: 7000, gainDb: -11 }), openHat: hat({ decay: 0.2, gainDb: -13 }), perc: rim({ gainDb: -9 }), ride: ride({ gainDb: -16 }), tom: tom({ freq: 100 }) },
  rnb: { kick: kick({ start: 100, end: 44, sweep: 0.05, decay: 0.42, click: 0.08, drive: 0.1, gainDb: -0.5 }), clap: rim({ gainDb: -3 }), hat: hat({ decay: 0.035, hz: 6800, gainDb: -12 }), openHat: hat({ decay: 0.2, gainDb: -14 }), perc: shaker({ hz: 5800, gainDb: -14 }), ride: ride({ gainDb: -17 }), tom: tom({ freq: 115 }) },
});

/** The kit for a style: { version, style, voices: { kick, clap, hat, openHat, perc, ride, tom, crash, riser } }. */
export function kitFor(styleId) {
  const k = KITS[styleId] || KITS.house;
  return { version: KIT_VERSION, style: KITS[styleId] ? styleId : 'house', voices: JSON.parse(JSON.stringify({ ...k, crash: crash(), riser: riser() })) };
}

/** Checks a recipe's shape (what the worker accepts). → { ok: true } | { ok: false, error } */
export function checkRecipe(r) {
  const num = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  if (!r || typeof r !== 'object') return { ok: false, error: 'not an object' };
  if (!num(r.duration, 0.01, 60)) return { ok: false, error: 'duration' };
  if (!num(r.gainDb, -60, 12) || !num(r.drive, 0, 1)) return { ok: false, error: 'gain/drive' };
  if (!Array.isArray(r.layers) || !r.layers.length || r.layers.length > 8) return { ok: false, error: 'layers' };
  for (const l of r.layers) {
    if (!OSCILLATORS.includes(l.osc)) return { ok: false, error: 'osc' };
    if (l.osc !== 'noise' && !num(l.freq, 10, 20000)) return { ok: false, error: 'freq' };
    if (l.freqEnd !== undefined && !num(l.freqEnd, 10, 20000)) return { ok: false, error: 'freqEnd' };
    if (!num(l.attack, 0, 10) || !num(l.decay, 0, 30) || !num(l.level, 0, 4)) return { ok: false, error: 'envelope' };
    if (l.filter && (!FILTERS.includes(l.filter.type) || !num(l.filter.hz, 10, 20000) || !num(l.filter.q, 0.1, 20))) return { ok: false, error: 'filter' };
    if (l.osc === 'metal' && (!Array.isArray(l.ratios) || !l.ratios.every((x) => num(x, 0.1, 50)))) return { ok: false, error: 'ratios' };
    if (l.bursts && (!Array.isArray(l.bursts) || !l.bursts.every((x) => num(x, 0, 1)))) return { ok: false, error: 'bursts' };
  }
  return { ok: true };
}
