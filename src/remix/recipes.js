// Remix Studio, phase 1: "stem edits" (docs/REMIX.md). Pure and Node-testable: no DOM, no fetch, no file access.
// The decisions live here; the Python sidecar (server/remix/worker.py) only executes the RenderPlan this builds.
//
// A stem edit plays the separated stems of ONE local track back with per-stem gains (instrumental, acapella,
// rebalanced) or with a drums-only intro prepended on the track's own bar grid (extended intro). Demucs output is
// sample-aligned with the source, so an edit keeps the source's beat grid (shifted by whole bars for the intro).

export const RECIPE_VERSION = 1;
/** Demucs 4-stem output names. */
export const STEMS = Object.freeze(['vocals', 'drums', 'bass', 'other']);
export const STEM_EDIT_PRESETS = Object.freeze(['instrumental', 'acapella', 'rebalance', 'extended-intro']);
/** Separation quality → Demucs model name. 'high' is the 4-model bag (about 4x slower). */
export const MODELS = Object.freeze({ fast: 'htdemucs', high: 'htdemucs_ft' });
export const QUALITIES = Object.freeze(Object.keys(MODELS));
/** Per-stem gain range in dB; GAIN_MIN_DB means "off" (the stem is left out). */
export const GAIN_MIN_DB = -60;
export const GAIN_MAX_DB = 6;
export const INTRO_BARS = Object.freeze([8, 16, 32, 64]);
export const DEFAULT_INTRO_BARS = 32;
/** The drum loop repeated in the extended intro (one 8-bar phrase, shorter when the track is short). */
export const LOOP_BARS = 8;
export const DEFAULT_REBALANCE = Object.freeze({ vocals: 3, drums: -3, bass: 0, other: 0 });
/** Output peak ceiling (dBFS) the sidecar limits to after matching the source loudness. */
export const CEILING_DB = -1;
const FADE_S = 0.005; // de-click fades at clip edges
const BEATS_PER_BAR = 4; // analysis is 4/4 only until the phase-2 meter detector (docs/REMIX-STUDIO-PLAN.md D4)

/** Title suffix per preset (stored in the asset; the UI shows translated preset names separately). */
export const PRESET_TITLES = Object.freeze({
  instrumental: 'Instrumental', acapella: 'Acapella', rebalance: 'Rebalanced', 'extended-intro': 'Extended Intro',
});

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const round = (v, step) => Math.round(v / step) * step;
const r6 = (v) => Math.round(v * 1e6) / 1e6;

/** Gains (dB per stem, GAIN_MIN_DB = off) a preset uses. */
export function presetGains(preset, gains = null) {
  switch (preset) {
    case 'instrumental': return { vocals: GAIN_MIN_DB, drums: 0, bass: 0, other: 0 };
    case 'acapella': return { vocals: 0, drums: GAIN_MIN_DB, bass: GAIN_MIN_DB, other: GAIN_MIN_DB };
    case 'rebalance': return { ...DEFAULT_REBALANCE, ...(gains || {}) };
    default: return { vocals: 0, drums: 0, bass: 0, other: 0 };
  }
}

/**
 * Checks and canonicalises a stem-edit request (the body of POST /api/remix without trackId).
 * → { ok: true, value: { preset, gains, introBars, quality } } | { ok: false, error }
 */
export function normalizeStemEdit(input) {
  if (!isObj(input)) return { ok: false, error: 'A remix request must be an object' };
  const preset = input.preset;
  if (!STEM_EDIT_PRESETS.includes(preset)) return { ok: false, error: `preset must be one of ${STEM_EDIT_PRESETS.join(', ')}` };
  const quality = input.quality === undefined ? 'fast' : input.quality;
  if (!QUALITIES.includes(quality)) return { ok: false, error: `quality must be one of ${QUALITIES.join(', ')}` };
  let gains = null;
  if (preset === 'rebalance') {
    if (input.gains !== undefined && !isObj(input.gains)) return { ok: false, error: 'gains must be an object of dB values per stem' };
    const raw = input.gains || {};
    for (const k of Object.keys(raw)) if (!STEMS.includes(k)) return { ok: false, error: `Unknown stem "${String(k).slice(0, 20)}"` };
    gains = {};
    for (const stem of STEMS) {
      const v = raw[stem] === undefined ? DEFAULT_REBALANCE[stem] : raw[stem];
      if (!isNum(v) || v < GAIN_MIN_DB || v > GAIN_MAX_DB) return { ok: false, error: `gains.${stem} must be a number from ${GAIN_MIN_DB} to ${GAIN_MAX_DB} dB` };
      gains[stem] = round(v, 0.5) + 0; // + 0 turns -0 into 0
    }
    if (STEMS.every((s) => gains[s] <= GAIN_MIN_DB)) return { ok: false, error: 'At least one stem must stay on' };
  }
  let introBars = null;
  if (preset === 'extended-intro') {
    introBars = input.introBars === undefined ? DEFAULT_INTRO_BARS : input.introBars;
    if (!INTRO_BARS.includes(introBars)) return { ok: false, error: `introBars must be one of ${INTRO_BARS.join(', ')}` };
  }
  return { ok: true, value: { preset, gains, introBars, quality } };
}

/** The canonical recipe an asset id is hashed from (same recipe + same source file = same asset). */
export function recipeKey(spec, { trackId, fingerprint }) {
  return JSON.stringify({
    v: RECIPE_VERSION, kind: 'stem-edit', preset: spec.preset, gains: spec.gains ?? null, introBars: spec.introBars ?? null,
    model: MODELS[spec.quality || 'fast'], trackId, fingerprint,
  });
}

/** Seconds per beat from an analysis (beatInterval, else 60 / bpm), or null. */
export function beatSeconds(analysis) {
  if (isNum(analysis?.beatInterval) && analysis.beatInterval > 0) return analysis.beatInterval;
  if (isNum(analysis?.bpm) && analysis.bpm > 0) return 60 / analysis.bpm;
  return null;
}

/** An Error with a machine-readable code (the server maps it to an HTTP answer). */
function planError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * The RenderPlan for a stem edit. `analysis` is the source track's stored analysis (needed for the extended intro,
 * which is placed on the bar grid; optional otherwise). Times are seconds on the output timeline.
 * RenderPlan = {
 *   version, kind: 'stem-edit', preset, stems: [stem names used],
 *   clips: [{ stem, gainDb, from, to /* source seconds; null = to the end *\/, at /* output seconds *\/, fadeIn, fadeOut }],
 *   master: { match: 'stems-sum', ceilingDb },   // loudness = the whole source (sum of all stems); then a limiter
 *   shift /* s the original moved later *\/, beatOffset /* first downbeat of the output, s, or null *\/
 * }
 * Throws Error with code 'needs-analysis' | 'too-short'.
 */
export function buildStemEditPlan(spec, analysis = null) {
  const gains = presetGains(spec.preset, spec.gains);
  const used = STEMS.filter((s) => gains[s] > GAIN_MIN_DB);
  const clip = (stem, from, to, at, fadeIn = FADE_S, fadeOut = FADE_S) => ({ stem, gainDb: gains[stem], from: r6(from), to: to === null ? null : r6(to), at: r6(at), fadeIn, fadeOut });
  const plan = {
    version: RECIPE_VERSION, kind: 'stem-edit', preset: spec.preset, stems: used, clips: [],
    master: { match: 'stems-sum', ceilingDb: CEILING_DB }, shift: 0, beatOffset: isNum(analysis?.beatOffset) ? analysis.beatOffset : null,
  };
  if (spec.preset !== 'extended-intro') {
    plan.clips = used.map((stem) => clip(stem, 0, null, 0, 0, 0));
    return plan;
  }
  const beat = beatSeconds(analysis);
  if (!beat || !isNum(analysis?.duration)) throw planError('needs-analysis', 'The extended intro needs the track’s beat grid: let SONARA analyse the track first');
  const bar = beat * BEATS_PER_BAR;
  const duration = analysis.duration;
  const offset = isNum(analysis.beatOffset) && analysis.beatOffset >= 0 ? analysis.beatOffset : 0;
  const downbeat0 = offset % bar; // the first downbeat inside the first bar
  // Loop the drums from the first downbeat at or after the intro (where the groove usually is), one phrase long.
  const barsInTrack = Math.floor((duration - downbeat0) / bar);
  if (barsInTrack < 2) throw planError('too-short', 'The track is too short for an extended intro');
  const loopBars = Math.min(LOOP_BARS, Math.max(1, Math.floor(barsInTrack / 2)));
  const loopLen = loopBars * bar;
  const introEnd = isNum(analysis.structure?.introEnd) ? analysis.structure.introEnd : 0;
  let loopStart = downbeat0 + Math.max(0, Math.ceil((introEnd - downbeat0) / bar - 1e-9)) * bar;
  if (loopStart + loopLen > duration) loopStart = downbeat0;
  const introLen = spec.introBars * bar;
  // The original starts so that its first downbeat lands exactly where the intro ends (a whole number of bars).
  const at = introLen - downbeat0;
  for (let t = 0; t < introLen - 1e-6; t += loopLen) {
    const len = Math.min(loopLen, introLen - t);
    plan.clips.push(clip('drums', loopStart, loopStart + len, t, t === 0 ? 0.01 : FADE_S, FADE_S));
  }
  for (const stem of STEMS) plan.clips.push(clip(stem, 0, null, at, 0, 0));
  plan.stems = [...STEMS];
  plan.shift = r6(at);
  plan.beatOffset = 0;
  plan.loop = { start: r6(loopStart), bars: loopBars };
  return plan;
}

/** Output length in seconds for a plan over a source of `sourceDuration` seconds. */
export function planDuration(plan, sourceDuration) {
  let end = 0;
  for (const c of plan.clips) {
    const to = c.to === null ? sourceDuration : Math.min(c.to, sourceDuration);
    end = Math.max(end, c.at + Math.max(0, to - c.from));
  }
  return end;
}

/**
 * The analysis of a stem edit, inherited from the source's (no new analysis: the audio is sample-aligned). For the
 * extended intro every time moves later by `plan.shift` and the new intro becomes a low-energy section (labelled
 * "intro"). Vocal regions move with the original, and are empty when the edit leaves the vocals out.
 * `duration`: the rendered file's length (s). → analysis (same shape as analyzeTrack output) or null.
 */
export function editAnalysis(source, plan, { duration } = {}) {
  if (!isObj(source) || !isNum(source.duration)) return null;
  const out = JSON.parse(JSON.stringify(source));
  const total = isNum(duration) && duration > 0 ? duration : planDuration(plan, source.duration);
  out.duration = r6(total);
  // Vocal regions (analysis v2) describe the vocal stem: an edit without vocals has none.
  if (Array.isArray(out.vocalRegions) && Array.isArray(plan?.stems) && !plan.stems.includes('vocals')) out.vocalRegions = [];
  const shift = isNum(plan?.shift) ? plan.shift : 0;
  if (shift <= 0) return out;
  delete out.mix; // per-bar profile of the unshifted original
  const clamp = (v) => Math.max(0, Math.min(total, v));
  const move = (v) => (isNum(v) ? r6(clamp(v + shift)) : v);
  const moveSpan = (x) => ({ ...x, start: move(x.start), end: move(x.end) });
  if (Array.isArray(out.vocalRegions)) out.vocalRegions = out.vocalRegions.map(moveSpan).filter((x) => x.end > x.start);
  if (Array.isArray(out.sectionLabels)) {
    out.sectionLabels = [{ start: 0, end: r6(shift), label: 'intro', confidence: 0.9 }, ...out.sectionLabels.map(moveSpan)]
      .filter((x) => x.end > x.start).slice(0, 512);
  }
  out.beatOffset = isNum(plan.beatOffset) ? plan.beatOffset : 0;
  const s = out.structure;
  if (isObj(s)) {
    s.introEnd = r6(clamp(shift + (isNum(s.introEnd) ? s.introEnd : 0)));
    if (isNum(s.outroStart)) s.outroStart = move(s.outroStart);
    if (Array.isArray(s.drops)) s.drops = s.drops.map(move);
    if (Array.isArray(s.breakdowns)) s.breakdowns = s.breakdowns.map((b) => ({ ...b, start: move(b.start), end: move(b.end) }));
    if (Array.isArray(s.sections)) {
      s.sections = [{ start: 0, end: r6(shift), energy: 0.5 }, ...s.sections.map((x) => ({ ...x, start: move(x.start), end: move(x.end) }))].slice(0, 512);
    }
  }
  if (Array.isArray(source.waveform) && source.waveform.length) {
    const n = source.waveform.length;
    const loopStart = plan.loop?.start ?? 0;
    const loopLen = Math.max(1e-3, (plan.loop?.bars ?? 1) * (beatSeconds(source) ?? 0.5) * BEATS_PER_BAR);
    const at = (t) => source.waveform[Math.max(0, Math.min(n - 1, Math.floor((t / source.duration) * n)))];
    out.waveform = Array.from({ length: n }, (_, i) => {
      const t = ((i + 0.5) / n) * total;
      const v = t < shift ? at(loopStart + ((t % loopLen))) * 0.8 : at(t - shift);
      return Math.round(Math.max(0, Math.min(1, v)) * 1000) / 1000;
    });
  }
  return out;
}

/** "Song (Instrumental)". */
export function editTitle(sourceTitle, preset) {
  const base = String(sourceTitle || 'Unknown title').slice(0, 180);
  return `${base} (${PRESET_TITLES[preset] || 'Edit'})`;
}
