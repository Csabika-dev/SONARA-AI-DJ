// Remix Studio, phase 3: the single-track vocal remix (docs/REMIX.md §6). Pure: the request check, the recipe key,
// and the RenderPlan of kind 'vocal-remix' that combines the arrangement (arrange.js), the drum patterns (beats.js),
// the synthesised kit (kit.js) and the mix chain (mix.js). The sidecar (server/remix/worker.py) executes the plan.
//
// RenderPlan (kind 'vocal-remix') = {
//   version, kind, style, seed, stretch /* source → remix tempo factor (Rubber Band, pitch kept) *\/,
//   bpm, beat, beatsPerBar, phraseBeats, bars, duration, beatOffset: 0,
//   stems: [stem…],
//   clips: [{ stem, from, to /* source seconds *\/, at /* remix seconds *\/, gainDb, fadeIn, fadeOut }],
//   kit: { voice: recipe },                          // only the voices the hits use
//   hits: [{ t, voice, velocity, pitch?, length? }], // remix seconds; `length` for sustained voices (risers)
//   automation: [{ target: stem|'beat', param: 'gain', points: [[t, linear]] },
//                { target: bus, param: 'hpf', points: [[t, Hz]] }],   // linear interpolation between points
//   mix: mixChain(...), master: { targetLufs, ceilingDbTP },
//   arrangement: [{ section, startBar, bars, layers }], drums: 'keep'|'blend'|'enhance'|'replace', fit: {…}
// }

import { ANALYSIS_VERSION } from '../analysis/version.js';
import { arrange, DRUM_MODES, LENGTH_IDS, ARRANGE_VERSION } from './arrange.js';
import { BEATS_VERSION, STYLES, STYLE_IDS, beatSupport, fitStyleTempo, generatePattern, hitTime } from './beats.js';
import { KIT_VERSION, kitFor } from './kit.js';
import { DEFAULT_LUFS, LUFS_RANGE, MIX_BLOCKS, MIX_VERSION, mixChain, mixFlags, mixSettings } from './mix.js';
import { MODELS, QUALITIES, beatSeconds } from './recipes.js';

export const VOCAL_REMIX_VERSION = 2; // 2: grid-locked time-stretch, loudness matched in analysis (mono) units
export const VOCAL_LEVEL_DB = Object.freeze([-12, 6]);
/** No plan is longer than this (the sidecar refuses one too, before it allocates anything). */
export const MAX_PLAN_SECONDS = 45 * 60;
export const VOCAL_REMIX_DEFAULTS = Object.freeze({
  style: 'house', quality: 'fast', intensity: 0.6, vocalLevel: 0, beatIntensity: 0.7, effects: 0.5, energy: 0.6,
  length: 'standard', drums: 'auto', seed: 1,
});
export { STYLE_IDS, LENGTH_IDS, DRUM_MODES, MIX_BLOCKS };

/** Plain-language messages for the refusals (English; the page translates them). */
export const VOCAL_REMIX_ERRORS = Object.freeze({
  'needs-analysis': 'A vocal remix needs the track’s beat grid: let SONARA analyse the track first',
  drift: 'This track’s tempo drifts (a live or unquantised recording): a remix beat would not stay in time',
  'meter-uncertain': 'SONARA is not sure about this track’s time signature, so a new beat would not stay in time',
  // also code 'meter-uncertain': the user asked for the drums to be replaced on a track whose meter is not sure enough
  'meter-replace': 'SONARA is not sure about this track’s time signature, so it can’t replace its drums',
  'style-tempo': 'This style does not fit the track’s tempo: pick another style',
  'no-vocals': 'No vocals were found in this track: a vocal remix needs a track with vocals',
});

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const r6 = (v) => Math.round(v * 1e6) / 1e6;
const r3 = (v) => Math.round(v * 1000) / 1000;
const step = (v, s) => Math.round(Math.round(v / s) * s * 1e6) / 1e6 + 0; // + 0: no -0
const planError = (code, message) => Object.assign(new Error(message), { code });

const UNIT_FIELDS = Object.freeze(['intensity', 'beatIntensity', 'effects', 'energy']);

/**
 * Checks and canonicalises a vocal-remix request (the body of POST /api/remix with kind 'vocal-remix', without
 * trackId). → { ok: true, value } | { ok: false, error }
 */
export function normalizeVocalRemix(input) {
  if (!isObj(input)) return { ok: false, error: 'A remix request must be an object' };
  const d = VOCAL_REMIX_DEFAULTS;
  const style = input.style ?? d.style;
  if (!STYLE_IDS.includes(style)) return { ok: false, error: `style must be one of ${STYLE_IDS.join(', ')}` };
  const quality = input.quality ?? d.quality;
  if (!QUALITIES.includes(quality)) return { ok: false, error: `quality must be one of ${QUALITIES.join(', ')}` };
  const value = { kind: 'vocal-remix', style, quality };
  for (const k of UNIT_FIELDS) {
    const v = input[k] ?? d[k];
    if (!isNum(v) || v < 0 || v > 1) return { ok: false, error: `${k} must be a number from 0 to 1` };
    value[k] = step(v, 0.05);
  }
  const vl = input.vocalLevel ?? d.vocalLevel;
  if (!isNum(vl) || vl < VOCAL_LEVEL_DB[0] || vl > VOCAL_LEVEL_DB[1]) return { ok: false, error: `vocalLevel must be a number from ${VOCAL_LEVEL_DB[0]} to ${VOCAL_LEVEL_DB[1]} dB` };
  value.vocalLevel = step(vl, 0.5);
  const length = input.length ?? d.length;
  if (!LENGTH_IDS.includes(length)) return { ok: false, error: `length must be one of ${LENGTH_IDS.join(', ')}` };
  value.length = length;
  const drums = input.drums ?? d.drums;
  if (!DRUM_MODES.includes(drums)) return { ok: false, error: `drums must be one of ${DRUM_MODES.join(', ')}` };
  value.drums = drums;
  const seed = input.seed ?? d.seed;
  if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) return { ok: false, error: 'seed must be a whole number from 0 to 2147483647' };
  value.seed = seed;
  const bypass = {};
  if (input.mix !== undefined) {
    if (!isObj(input.mix)) return { ok: false, error: 'mix must be an object of { on } per block' };
    for (const [block, v] of Object.entries(input.mix)) {
      if (!MIX_BLOCKS.includes(block)) return { ok: false, error: `Unknown mix block "${String(block).slice(0, 20)}"` };
      const on = isObj(v) ? v.on : v;
      if (typeof on !== 'boolean') return { ok: false, error: `mix.${block} must be { on: true|false }` };
      if (!on) bypass[block] = false;
    }
  }
  value.mix = Object.fromEntries(MIX_BLOCKS.filter((b) => b in bypass).map((b) => [b, { on: false }]));
  return { ok: true, value };
}

/** The canonical recipe an asset id is hashed from. */
export function vocalRemixKey(spec, { trackId, fingerprint }) {
  const { kind, style, quality, intensity, vocalLevel, beatIntensity, effects, energy, length, drums, seed, mix } = spec;
  return JSON.stringify({
    v: VOCAL_REMIX_VERSION, a: ARRANGE_VERSION, b: BEATS_VERSION, k: KIT_VERSION, m: MIX_VERSION, kind,
    style, intensity, vocalLevel, beatIntensity, effects, energy, length, drums, seed, mix: mix || {},
    model: MODELS[quality || 'fast'], trackId, fingerprint,
  });
}

/** "Song (House Remix)". */
export function vocalRemixTitle(sourceTitle, style) {
  const base = String(sourceTitle || 'Unknown title').slice(0, 180);
  return `${base} (${STYLES[style]?.name || 'Vocal'} Remix)`;
}

/**
 * Can this track get this vocal remix? Checks what is known before the stems exist (the vocal regions are measured
 * later). → { ok: true, support, fit } | { ok: false, code, error }
 */
export function checkVocalRemix(spec, analysis) {
  const support = beatSupport(analysis);
  if (!support.ok) return { ok: false, code: support.code, error: VOCAL_REMIX_ERRORS[support.code] };
  const fit = fitStyleTempo(spec.style, 60 / beatSeconds(analysis));
  if (!fit.ok) return { ok: false, code: 'style-tempo', error: VOCAL_REMIX_ERRORS['style-tempo'] };
  if (spec.drums === 'replace' && !support.replace) return { ok: false, code: 'meter-uncertain', error: VOCAL_REMIX_ERRORS['meter-replace'] };
  if (Array.isArray(analysis.vocalRegions) && analysis.vocalRegions.length === 0) return { ok: false, code: 'no-vocals', error: VOCAL_REMIX_ERRORS['no-vocals'] };
  return { ok: true, support, fit };
}

/** The source loudness the remix is matched to (the analysis's mono-downmix LUFS, clamped to a club range). */
export function targetLoudness(analysis) {
  const l = analysis?.loudness?.lufs;
  return isNum(l) ? r3(clamp(l, ...LUFS_RANGE)) : DEFAULT_LUFS;
}

/**
 * The RenderPlan of a vocal remix. `analysis`: the source's stored analysis WITH vocalRegions (measured on the vocal
 * stem). Throws Error with code 'needs-analysis' | 'drift' | 'meter-uncertain' | 'style-tempo' | 'no-vocals' | 'too-long'.
 */
export function buildVocalRemixPlan(spec, analysis) {
  const check = checkVocalRemix(spec, analysis);
  if (!check.ok) throw planError(check.code, check.error);
  const arr = arrange({
    analysis, style: spec.style, intensity: spec.intensity, energy: spec.energy, beatIntensity: spec.beatIntensity,
    length: spec.length, drums: spec.drums, fit: check.fit, replaceAllowed: check.support.replace,
  });
  if (!(arr.duration <= MAX_PLAN_SECONDS)) throw planError('too-long', 'This remix would be too long');
  const kit = kitFor(spec.style).voices;
  const bar = arr.bar;
  const patternBar = (arr.beatsPerBar * 60) / arr.patternBpm;
  const hits = [];
  for (const s of arr.sections) {
    if (!(s.layers.beat > 0) || !s.lanes.length) continue;
    const start = s.startBar * bar;
    const pattern = generatePattern({
      style: spec.style, bpm: arr.patternBpm, meter: arr.meter, bars: Math.round(s.bars * arr.fold), intensity: s.beatIntensity,
      seed: spec.seed, section: s.section, startBar: Math.round(s.startBar * arr.fold), lanes: s.lanes,
    });
    for (const hit of pattern.hits) {
      hits.push({ t: r6(start + hit.bar * patternBar + hitTime(pattern, hit)), voice: hit.lane, velocity: hit.velocity, ...(hit.pitch ? { pitch: hit.pitch } : {}) });
    }
    if (s.section === 'drop' && s.beatIntensity >= 0.3) hits.push({ t: r6(start), voice: 'crash', velocity: 0.85 });
    if (s.section === 'build') hits.push({ t: r6(start), voice: 'riser', velocity: 0.8, length: r6(s.bars * bar) });
  }
  hits.sort((a, b) => a.t - b.t || a.voice.localeCompare(b.voice));
  const voices = [...new Set(hits.map((x) => x.voice))].sort();
  const duration = arr.duration;

  // Section layers → gain automation per stem and the beat (10 ms ramps at the boundaries; the bass fades out
  // through a build; the instrumental bus is high-passed up to 900 Hz through a build in the body).
  const RAMP = 0.01;
  const automation = [];
  // The vocals need none: their clip starts and ends in the gaps between vocal regions (a pickup may lead into the
  // intro's last bar), and they stay at full level through the body.
  for (const target of ['drums', 'bass', 'other', 'beat']) {
    const pts = [];
    for (const s of arr.sections) {
      const a = s.startBar * bar, b = (s.startBar + s.bars) * bar;
      const v = s.layers[target];
      pts.push([r6(a), v]);
      const end = target === 'bass' && s.section === 'build' && v > 0 ? r3(v * 0.4) : v;
      pts.push([r6(Math.max(a, b - RAMP)), end]);
    }
    automation.push({ target, param: 'gain', points: simplify(pts) });
  }
  const sweeps = arr.sections.filter((s) => s.section === 'build' && s.startBar >= arr.bodyFromBar);
  if (sweeps.length) {
    const pts = [[0, 20]];
    for (const s of sweeps) {
      const a = s.startBar * bar, b = (s.startBar + s.bars) * bar;
      pts.push([r6(a), 20], [r6(b - RAMP), 900], [r6(b), 20]);
    }
    automation.push({ target: 'music', param: 'hpf', points: pts });
  }

  const targetLufs = targetLoudness(analysis);
  const settings = mixSettings(spec.style, { effects: spec.effects, bypass: spec.mix, targetLufs });
  const usedStems = [...new Set(arr.clips.map((c) => c.stem))];
  return {
    version: VOCAL_REMIX_VERSION, kind: 'vocal-remix', style: spec.style, seed: spec.seed,
    stretch: arr.stretch, bpm: arr.bpm, beat: arr.beat, beatsPerBar: arr.beatsPerBar, phraseBeats: arr.phraseBeats,
    bars: arr.totalBars, duration, beatOffset: 0,
    stems: ['vocals', 'drums', 'bass', 'other'].filter((s) => usedStems.includes(s)),
    clips: arr.clips.map((c) => ({ ...c, gainDb: 0, fadeIn: 0.005, fadeOut: 0.005 })),
    kit: Object.fromEntries(voices.map((v) => [v, kit[v]])),
    hits,
    automation,
    mix: mixChain(settings, { bpm: arr.bpm, vocalGainDb: spec.vocalLevel, targetLufs }),
    master: { targetLufs, ceilingDbTP: settings.limiter.ceilingDbTP },
    arrangement: arr.sections.map((s) => ({ section: s.section, startBar: s.startBar, bars: s.bars, layers: { ...s.layers }, ...(s.instrumental ? { instrumental: true } : {}) })),
    drums: arr.drums,
    fit: { sourceBpm: r3(60 / beatSeconds(analysis)), feel: arr.feel, fold: arr.fold, patternBpm: arr.patternBpm },
    mixFlags: mixFlags(settings),
    source: arr.source,
    introBars: arr.introBars, outroBars: arr.outroBars, bodyFromBar: arr.bodyFromBar, bodyToBar: arr.bodyToBar,
  };
}

/** Drops points that repeat the value on both sides (keeps the shape, fewer points). */
function simplify(pts) {
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const prev = out[out.length - 1];
    if (prev && prev[0] === pts[i][0]) { prev[1] = pts[i][1]; continue; }
    const next = pts[i + 1];
    if (prev && next && prev[1] === pts[i][1] && next[1] === pts[i][1]) continue;
    out.push([...pts[i]]);
  }
  return out;
}

const LABEL_OF = Object.freeze({ intro: 'intro', build: 'build', main: 'verse', drop: 'drop', breakdown: 'breakdown', outro: 'outro' });
const ENERGY_OF = Object.freeze({ intro: 0.45, build: 0.6, main: 0.65, drop: 0.85, breakdown: 0.35, outro: 0.45 });

/**
 * The stored analysis of a rendered vocal remix: the measured analysis of the file (`analysed`, from analyzeTrack in
 * the worker_thread; may be null) with the grid and the structure the plan built them on (exact by construction:
 * first downbeat at 0, the remix tempo, the arrangement's sections), the source's key (time-stretching keeps the
 * pitch) and the vocal regions moved onto the remix timeline. → { analysis, verify: { analysedBpm, bpmError, lufs } }
 */
export function vocalRemixAnalysis(analysed, plan, source, { duration } = {}) {
  const a = isObj(analysed) ? JSON.parse(JSON.stringify(analysed)) : {};
  const total = isNum(duration) && duration > 0 ? duration : isNum(a.duration) ? a.duration : plan.duration;
  const bar = plan.beat * plan.beatsPerBar;
  const verify = {
    analysedBpm: isNum(a.bpm) ? a.bpm : null,
    bpmError: isNum(a.bpm) ? r3(Math.abs(a.bpm - plan.bpm)) : null,
    lufs: isNum(a.loudness?.lufs) ? a.loudness.lufs : null,
  };
  const end = (s) => Math.min(total, (s.startBar + s.bars) * bar);
  const sections = plan.arrangement.filter((s) => s.startBar * bar < total);
  const out = {
    ...a,
    duration: r6(total),
    bpm: r3(plan.bpm),
    beatInterval: r6(plan.beat),
    beatOffset: 0,
    meter: { beats: plan.beatsPerBar === 3 ? 3 : 4, confidence: 1 },
    drift: { detected: false, ms: 0 },
    key: isObj(source?.key) ? { ...source.key } : a.key ?? null,
    structure: {
      introEnd: r6(plan.introBars * bar),
      outroStart: r6(Math.min(total, (plan.bars - plan.outroBars) * bar)),
      drops: sections.filter((s) => s.section === 'drop').map((s) => r6(s.startBar * bar)).slice(0, 128),
      breakdowns: sections.filter((s) => s.section === 'breakdown').map((s) => ({ start: r6(s.startBar * bar), end: r6(end(s)) })).slice(0, 128),
      phraseBeats: plan.phraseBeats,
      sections: sections.map((s) => ({ start: r6(s.startBar * bar), end: r6(end(s)), energy: ENERGY_OF[s.section] ?? 0.5 })).slice(0, 512),
    },
    sectionLabels: sections.map((s) => ({ start: r3(s.startBar * bar), end: r3(end(s)), label: LABEL_OF[s.section] || 'verse', confidence: 0.95 })).slice(0, 512),
    vocalRegions: remixVocalRegions(plan, source?.vocalRegions, total),
    version: isNum(a.version) ? a.version : ANALYSIS_VERSION,
  };
  if (out.key === null) delete out.key;
  return { analysis: out, verify };
}

/** Source vocal regions moved onto the remix timeline (only the ones inside a vocal clip). */
export function remixVocalRegions(plan, regions, total = plan.duration) {
  const out = [];
  for (const c of plan.clips.filter((x) => x.stem === 'vocals')) {
    for (const r of Array.isArray(regions) ? regions : []) {
      if (r.start < c.from - 1e-6 || r.end > c.to + 1e-6) continue;
      const map = (t) => c.at + (t - c.from) / plan.stretch;
      const start = r3(Math.max(0, map(r.start)));
      const end = r3(Math.min(total, map(r.end)));
      if (end > start) out.push({ start, end, ...(isNum(r.confidence) ? { confidence: r.confidence } : {}) });
    }
  }
  return out.sort((x, y) => x.start - y.start).slice(0, 2000);
}
