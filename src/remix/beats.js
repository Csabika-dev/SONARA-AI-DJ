// Remix Studio, phase 3: the drum pattern sequencer (docs/REMIX.md §6, plan D4). Pure and deterministic: the same
// style, tempo, meter, section, intensity and seed always give the same hits. No neural generation, no samples: the
// hits are played by synthesised one-shots (src/remix/kit.js) that the sidecar renders.
//
// A pattern is a list of hits on a step grid: 16 steps per bar in 4/4, 12 in 3/4 (four steps per beat). Every lane
// has a bar template; a template character is one step:
//   'X' accent (velocity 1)   'x' normal (0.8)   'o' soft (0.6)   'g' ghost note (0.3, only at higher intensity)
//   '?' maybe (played with probability 0.5, velocity 0.6)          '.' rest
// On top of the template: lanes switch on with intensity, swing delays the off-beat 16ths, hats and percussion get a
// little velocity and timing variation, ghost notes come and go per bar, a short fill ends every 8th bar and a longer
// one every 16th, and every section (intro, build, breakdown, drop, outro) has its own shape, so nothing loops
// mechanically. The kick is never moved off the grid.

export const BEATS_VERSION = 1;
/** Lanes, in render order: kick, clap or snare, closed hat, open hat, shaker / percussion, ride, toms (fills). */
export const LANES = Object.freeze(['kick', 'clap', 'hat', 'openHat', 'perc', 'ride', 'tom']);
export const SECTIONS = Object.freeze(['intro', 'build', 'main', 'breakdown', 'drop', 'outro']);
export const STEPS_PER_BEAT = 4;
/** Largest tempo change (fraction) a style may ask of the source to reach its range: beyond it the style does not fit. */
export const MAX_STRETCH = 0.08;
/** A 3/4 track needs at least this meter confidence before a beat is generated for it. */
export const MIN_METER3_CONFIDENCE = 0.5;

const T = (s) => s; // template marker (readability)

/**
 * The nine styles. `bpm`: the native range; `native`: the typical tempo; `swing`: delay of the off-beat 16ths
 * (fraction of a step); `electronic`: a four-on-the-floor style (used to decide whether a source "already has an
 * electronic beat"). `lanes`: 16-step templates.
 */
export const STYLES = Object.freeze({
  house: style('House', [118, 130], 124, 0.08, true, {
    kick: T('X...X...X...X...'), clap: T('....X.......X...'), hat: T('g.x.g.x.g.x.g.x?'), openHat: T('..o...o...o...o.'),
    perc: T('xgogxgogxgogxgog'), ride: T('..x...x...x...x.'),
  }),
  'deep-house': style('Deep house', [114, 126], 122, 0.12, true, {
    kick: T('x...x...x...x...'), clap: T('....o.......o...'), hat: T('..o...o...o...o.'), openHat: T('......o.......o.'),
    perc: T('g.g?g.g?g.g?g.g?'), ride: T('..o...o...o...o.'),
  }),
  'tech-house': style('Tech house', [122, 130], 126, 0.06, true, {
    kick: T('X...X...X...X...'), clap: T('....X.......X...'), hat: T('xgxgxgxgxgxgxgxg'), openHat: T('..o...o...o...o.'),
    perc: T('...x..x....x.?..'), ride: T('..x...x...x...x.'),
  }),
  techno: style('Techno', [125, 145], 132, 0, true, {
    kick: T('X...X...X...X...'), clap: T('....x.......x..?'), hat: T('..x...x...x...x.'), openHat: T('..o...o...o...o.'),
    perc: T('x.?x..x.x.?x..x.'), ride: T('x.x.x.x.x.x.x.x.'),
  }),
  'melodic-techno': style('Melodic techno', [118, 128], 124, 0.02, true, {
    kick: T('X...X...X...X...'), clap: T('....o.......o...'), hat: T('g.x.g.x.g.x.g.x.'), openHat: T('..o.......o.....'),
    perc: T('...g..g....g..g.'), ride: T('..o...o...o...o.'),
  }),
  'progressive-house': style('Progressive house', [120, 130], 126, 0.04, true, {
    kick: T('X...X...X...X...'), clap: T('....X.......X...'), hat: T('..x...x...x...x.'), openHat: T('..o...o...o...o.'),
    perc: T('g.g.g.g.g.g.g.g.'), ride: T('x.x.x.x.x.x.x.x.'),
  }),
  'drum-and-bass': style('Drum and bass', [160, 180], 174, 0.02, false, {
    kick: T('X.........X.....'), clap: T('....X..g.g..X...'), hat: T('x.x.x.x.x.x.x.x.'), openHat: T('......o.......o.'),
    perc: T('g..g..g.g..g..g.'), ride: T('x.x.x.x.x.x.x.x.'),
  }),
  'hip-hop': style('Hip-hop', [70, 105], 90, 0.18, false, {
    kick: T('X......x..X.....'), clap: T('....X.......X...'), hat: T('x.x.x.x.x.x.x.x.'), openHat: T('..............o.'),
    perc: T('.......g.......g'), ride: T('................'),
  }),
  rnb: style('R&B', [60, 105], 80, 0.14, false, {
    kick: T('X.....x...X..?..'), clap: T('....X.......X...'), hat: T('x.xgx.x.x.xgx.x.'), openHat: T('......o.........'),
    perc: T('g.g.g.g.g.g.g.g.'), ride: T('................'),
  }),
});
export const STYLE_IDS = Object.freeze(Object.keys(STYLES));

function style(name, bpm, native, swing, electronic, lanes) {
  return Object.freeze({ name, bpm: Object.freeze(bpm), native, swing, electronic, lanes: Object.freeze({ tom: '................', ...lanes }) });
}

// How each section shapes the groove: lanes it may use, the intensity factor, and the lanes' entry thresholds.
const LANE_THRESHOLD = Object.freeze({ kick: 0, clap: 0.2, hat: 0.1, openHat: 0.55, perc: 0.45, ride: 0.7, tom: 2 });
const GHOST_THRESHOLD = 0.5;
const SECTION_SHAPE = Object.freeze({
  intro: { lanes: ['kick', 'clap', 'hat', 'perc', 'openHat'], factor: 0.8 },
  build: { lanes: ['kick', 'clap', 'hat', 'perc'], factor: 0.9 },
  main: { lanes: ['kick', 'clap', 'hat', 'openHat', 'perc'], factor: 0.85 },
  breakdown: { lanes: ['hat', 'perc'], factor: 0.4 },
  drop: { lanes: [...LANES], factor: 1 },
  outro: { lanes: ['kick', 'clap', 'hat', 'perc', 'openHat'], factor: 0.8 },
});

const VELOCITY = Object.freeze({ X: 1, x: 0.8, o: 0.6, g: 0.3, '?': 0.6 });
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const r4 = (v) => Math.round(v * 1e4) / 1e4;

/** FNV-1a 32-bit hash of a string (seeds the per-bar random generator). */
export function hash32(text) {
  let h = 0x811c9dc5;
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** mulberry32: a small, fast, deterministic generator → () => [0, 1). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Steps per bar for a meter (3 → 12, else 16). */
export const stepsPerBar = (meter) => (meter === 3 ? 12 : 16);

/** A 16-step template for a meter: 3/4 keeps the first three beats. */
function templateFor(tpl, meter) {
  return meter === 3 ? tpl.slice(0, 12) : tpl;
}

/**
 * Fits a style's native tempo range to a source tempo. The remix keeps the source's tempo when it (or its double or
 * half: double-time / half-time feel) lies in the style's range; otherwise the source is stretched to the nearest edge
 * of the range, at most MAX_STRETCH. → {
 *   ok, style, sourceBpm, targetBpm (the remix's tempo = source × stretch), stretch, fold (pattern tempo / remix tempo:
 *   1, 2 = double-time, 0.5 = half-time), patternBpm, feel: 'normal'|'double'|'half'
 * } | { ok: false, style, sourceBpm, reason: 'tempo'|'bpm'|'style', nearest? }
 */
export function fitStyleTempo(styleId, bpm) {
  const s = STYLES[styleId];
  if (!s) return { ok: false, style: styleId, sourceBpm: bpm, reason: 'style' };
  if (!isNum(bpm) || bpm < 30 || bpm > 300) return { ok: false, style: styleId, sourceBpm: bpm, reason: 'bpm' };
  const [lo, hi] = s.bpm;
  let best = null;
  for (const fold of [1, 2, 0.5]) {
    const folded = bpm * fold;
    const stretch = folded < lo ? lo / folded : folded > hi ? hi / folded : 1;
    const cost = Math.abs(Math.log(stretch)) + (fold === 1 ? 0 : 1e-6); // the source's own feel wins a tie
    if (!best || cost < best.cost) best = { fold, stretch, cost };
  }
  const feel = best.fold === 2 ? 'double' : best.fold === 0.5 ? 'half' : 'normal';
  const out = {
    style: styleId, sourceBpm: bpm, stretch: best.stretch, fold: best.fold, feel,
    targetBpm: r4(bpm * best.stretch), patternBpm: r4(bpm * best.stretch * best.fold),
  };
  if (Math.abs(best.stretch - 1) > MAX_STRETCH + 1e-9) return { ok: false, reason: 'tempo', ...out, nearest: out.targetBpm };
  return { ok: true, ...out };
}

/** Every style with its fit for a source tempo (for the style picker). → [{ id, name, ...fitStyleTempo }] */
export function styleFits(bpm) {
  return STYLE_IDS.map((id) => ({ id, name: STYLES[id].name, ...fitStyleTempo(id, bpm) }));
}

/**
 * Can a beat be generated for this analysed track? → { ok: true, meter, replace } | { ok: false, code, meter }.
 * - no beat grid: 'needs-analysis';
 * - tempo drifting off the constant grid (live / unquantised recordings): 'drift' (a fixed-grid beat would wander off);
 * - 3/4 heard with low confidence: 'meter-uncertain' (it might be 4/4 or 6/8: a wrong meter clashes on every bar);
 * - 4/4 is the analysis default; its confidence is near 0 for "four on the floor" (every beat equally strong), so a
 *   low 4/4 confidence only forbids REPLACING the original drums when the beat itself is unclear (bpmConfidence < 0.5);
 *   the original drums then stay (keep / blend / enhance).
 */
export function beatSupport(analysis) {
  const a = analysis && typeof analysis === 'object' ? analysis : {};
  const beat = isNum(a.beatInterval) && a.beatInterval > 0 ? a.beatInterval : isNum(a.bpm) && a.bpm > 0 ? 60 / a.bpm : null;
  const meter = a.meter?.beats === 3 ? 3 : 4;
  if (!beat || !isNum(a.duration)) return { ok: false, code: 'needs-analysis', meter };
  if (a.drift?.detected === true) return { ok: false, code: 'drift', meter };
  const conf = isNum(a.meter?.confidence) ? a.meter.confidence : null;
  if (meter === 3 && !(conf !== null && conf >= MIN_METER3_CONFIDENCE)) return { ok: false, code: 'meter-uncertain', meter };
  const clearBeat = !isNum(a.bpmConfidence) || a.bpmConfidence >= 0.5;
  const replace = meter === 3 || clearBeat || (conf !== null && conf >= 0.3);
  return { ok: true, meter, replace };
}

/**
 * Generates `bars` bars of drums. → {
 *   style, meter, steps (per bar), stepsPerBeat, bars, bpm, swing, stepSeconds,
 *   hits: [{ bar, step, lane, velocity, offset /* steps late: swing + feel (never early); 0 for the kick *\/, ghost?, fill? }]
 * } sorted by bar, then time. `startBar`: the first bar's index in the whole arrangement (fills fall on bars 8, 16, …
 * of the arrangement, and the random variation differs per bar). `lanes`: only these lanes (e.g. without kick and
 * clap when the original drums stay). `intensity` 0..1: how many lanes and notes.
 */
export function generatePattern({ style: styleId, bpm, meter = 4, bars = 8, intensity = 0.7, seed = 1, section = 'main', startBar = 0, lanes = null } = {}) {
  const s = STYLES[styleId];
  if (!s) throw new Error(`Unknown style "${String(styleId).slice(0, 30)}"`);
  if (!isNum(bpm) || bpm <= 0) throw new Error('bpm must be a positive number');
  const m = meter === 3 ? 3 : 4;
  const steps = stepsPerBar(m);
  const nBars = Math.max(0, Math.floor(isNum(bars) ? bars : 0));
  const shape = SECTION_SHAPE[section] || SECTION_SHAPE.main;
  const level = clamp(isNum(intensity) ? intensity : 0.7) * shape.factor;
  const wanted = new Set(Array.isArray(lanes) ? lanes : LANES);
  const allowed = new Set([...wanted].filter((l) => shape.lanes.includes(l)));
  const out = {
    style: styleId, meter: m, steps, stepsPerBeat: STEPS_PER_BEAT, bars: nBars, bpm, swing: s.swing,
    stepSeconds: 60 / bpm / STEPS_PER_BEAT, hits: [],
  };
  const baseSeed = hash32(`${seed}|${styleId}|${section}|${m}`);
  for (let i = 0; i < nBars; i++) {
    const absBar = startBar + i;
    const rand = rng(baseSeed ^ Math.imul(absBar + 1, 0x9e3779b1));
    const hits = barHits({ s, m, steps, level, allowed, wanted, rand, section, i, nBars, absBar });
    for (const h of hits) out.hits.push({ bar: i, ...h });
  }
  out.hits.sort((a, b) => a.bar - b.bar || a.step + a.offset - (b.step + b.offset) || LANES.indexOf(a.lane) - LANES.indexOf(b.lane));
  return out;
}

function barHits({ s, m, steps, level, allowed, wanted, rand, section, i, nBars, absBar }) {
  const hits = [];
  const half = i >= nBars / 2;
  const last = i === nBars - 1;
  // fills: a long one (two beats) on every 16th bar, a short one (one beat) on every 8th of the arrangement
  const canFill = level >= 0.25 && (wanted.has('tom') || wanted.has('clap')) && section !== 'breakdown' && section !== 'build';
  const fillSteps = !canFill ? 0 : (absBar + 1) % 16 === 0 ? 8 : (absBar + 1) % 8 === 0 ? 4 : 0;
  const fillFrom = steps - (m === 3 ? Math.min(fillSteps, 8) : fillSteps);
  const variant = rand() < 0.5; // per-bar variation (an extra open hat, a moved percussion note)
  for (const lane of LANES) {
    if (lane === 'tom') continue;
    if (!allowed.has(lane) || level < LANE_THRESHOLD[lane]) continue;
    // section shapes: the intro and outro bring the clap and open hats in (or take them out) at the half
    if ((section === 'intro' && !half && (lane === 'clap' || lane === 'openHat'))) continue;
    if ((section === 'outro' && half && lane !== 'kick' && lane !== 'hat')) continue;
    if (section === 'build' && lane === 'kick' && last) continue; // the kick drops out for the last bar before the drop
    const tpl = templateFor(s.lanes[lane], m);
    for (let step = 0; step < steps; step++) {
      if (fillSteps && step >= fillFrom && lane !== 'kick' && lane !== 'ride') continue; // the fill takes over
      let ch = tpl[step];
      if (lane === 'openHat' && variant && ch === '.' && step === steps - 2 && level >= 0.6) ch = 'o';
      if (ch === '.' || ch === undefined) continue;
      if (ch === 'g' && level < GHOST_THRESHOLD) continue;
      if (ch === 'g' && rand() < 0.35) continue; // ghost notes come and go
      if (ch === '?' && rand() >= 0.5) continue;
      let velocity = VELOCITY[ch] * (0.75 + 0.25 * level);
      if (lane !== 'kick') velocity *= 0.94 + 0.12 * rand();
      if (section === 'breakdown') velocity *= 0.7;
      const offset = lane === 'kick' ? 0 : swingOffset(step, s.swing) + (lane === 'hat' || lane === 'perc' ? rand() * 0.03 : 0);
      hits.push({ step, lane, velocity: r4(clamp(velocity, 0.05, 1)), offset: r4(offset), ...(ch === 'g' ? { ghost: true } : {}) });
    }
  }
  // build: a snare roll that gets denser and louder through the section
  if (section === 'build' && allowed.has('clap')) {
    const progress = nBars > 1 ? i / (nBars - 1) : 1;
    const every = progress < 0.5 ? 4 : progress < 0.75 ? 2 : 1;
    for (let step = 0; step < steps; step += every) {
      if (hits.some((h) => h.lane === 'clap' && h.step === step)) continue;
      const v = 0.35 + 0.6 * ((i + step / steps) / Math.max(1, nBars));
      hits.push({ step, lane: 'clap', velocity: r4(clamp(v, 0.05, 1)), offset: 0, fill: true });
    }
  }
  // fills: toms walking down, a snare on the last step
  if (fillSteps) {
    for (let step = fillFrom; step < steps; step++) {
      const k = step - fillFrom;
      const useTom = wanted.has('tom') && (level >= 0.45 || !wanted.has('clap')) && k % 2 === 0;
      const lane = useTom ? 'tom' : wanted.has('clap') ? 'clap' : null;
      if (!lane) continue;
      if (!useTom && rand() < 0.25 && step !== steps - 1) continue;
      const v = 0.5 + 0.45 * (k / Math.max(1, steps - fillFrom - 1));
      hits.push({ step, lane, velocity: r4(clamp(v, 0.05, 1)), offset: 0, fill: true, ...(useTom ? { pitch: r4(1 - k / (2 * (steps - fillFrom))) } : {}) });
    }
  }
  return hits;
}

/** Swing: every second 16th (the "e" and "a" of a beat) is played late by `swing` of a step. */
function swingOffset(step, swing) {
  return step % 2 === 1 ? swing : 0;
}

/** Seconds from the bar start of a hit. */
export function hitTime(pattern, hit) {
  return (hit.step + (hit.offset || 0)) * pattern.stepSeconds;
}
