// Remix Studio, phase 4: the cross-track mashup (docs/REMIX-STUDIO-PLAN.md phase 4). Pure: the request check, the
// recipe key, the Track view of a stored analysis that the scorer reads, and the RenderPlan of kind 'mashup' that the
// sidecar (server/remix/worker.py `render_graph`) executes.
//
// The vocal of track A goes over the instrumental of track B. B is never stretched: its drums, bass and other stems
// are the bed at B's own tempo and grid, so the mashup's analysis is B's. A's vocal stem is cut into whole phrases at
// downbeats (src/engine/mashup.js alignVocals) and every clip is time-stretched (key kept) and pitch-shifted on its
// own, in short grid-aligned pieces, so its downbeat lands exactly on B's phrase start and never drifts.
//
// RenderPlan (kind 'mashup') = {
//   version, kind, seed, bpm, beat, beatsPerBar, phraseBeats, duration, stretch: 1 (the bed is not stretched),
//   rate, semitones, score,
//   stems: ['vocals', 'drums', 'bass', 'other'], stemSources: { vocals: 'vocal', drums|bass|other: 'inst' },
//   clips: [{ stem, from, to /* source seconds *\/, at /* mashup seconds *\/, gainDb, fadeIn, fadeOut,
//            rate?, semitones?, grid0?, bar? /* vocal clips: per-clip stretch, source downbeat and bar *\/ }],
//   kit: {}, hits: [], automation: [],
//   mix: mixChain(...) with the buses vocals / bass / drums / other (other ducked under the vocal),
//   master: { targetLufs, ceilingDbTP }, arrangement, align: { entry, unplaced, clips }
// }

import { MASHUP_MIN_SCORE, MASHUP_TEXT, alignVocals, scorePair } from '../engine/mashup.js';
import { CEILING_DBTP, MIX_BLOCKS, MIX_VERSION, mixChain, mixFlags, mixSettings } from './mix.js';
import { MODELS, QUALITIES } from './recipes.js';
import { VOCAL_LEVEL_DB, targetLoudness } from './vocalRemix.js';

export const MASHUP_VERSION = 1;
export const MASHUP_DEFAULTS = Object.freeze({ quality: 'fast', vocalLevel: 0, effects: 0.5, seed: 1 });
/** scorePair refusal codes (the 409 codes of POST /api/remix kind 'mashup'), plus 'no-slot' from the alignment. */
export const MASHUP_REFUSALS = Object.freeze([
  'same-track', 'not-analysed', 'tempo-unknown', 'tempo-too-far', 'key-unknown', 'key-clash', 'meter-mismatch',
  'meter-uncertain', 'drift', 'vocals-unknown', 'too-few-vocals', 'inst-vocals-unknown', 'inst-too-vocal', 'no-slot',
]);
/** Plain-language messages (English): the scorer's own texts, so they match the page's msg.mashup.* keys exactly. */
export const MASHUP_ERRORS = Object.freeze(Object.fromEntries(MASHUP_REFUSALS.map((c) => [c, MASHUP_TEXT[c]])));

/** Pieces a vocal clip is stretched in: whole source bars, about this long (short pieces never drift). */
export const CLIP_PIECE_SECONDS = 2;
/** Mashup ducking of B's 'other' stem under the vocal (dB at full vocal level). */
export const OTHER_DUCK_DB = -4;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const r3 = (v) => Math.round(v * 1000) / 1000;
const r4 = (v) => Math.round(v * 1e4) / 1e4;
const r6 = (v) => Math.round(v * 1e6) / 1e6;
const step = (v, s) => Math.round(Math.round(v / s) * s * 1e6) / 1e6 + 0;
const planError = (code, message) => Object.assign(new Error(message || MASHUP_ERRORS[code] || code), { code });

/**
 * Checks and canonicalises a mashup request (the body of POST /api/remix with kind 'mashup', without the track
 * ids). → { ok: true, value } | { ok: false, error }
 */
export function normalizeMashup(input) {
  if (!isObj(input)) return { ok: false, error: 'A remix request must be an object' };
  const d = MASHUP_DEFAULTS;
  const quality = input.quality ?? d.quality;
  if (!QUALITIES.includes(quality)) return { ok: false, error: `quality must be one of ${QUALITIES.join(', ')}` };
  const value = { kind: 'mashup', quality };
  const vl = input.vocalLevel ?? d.vocalLevel;
  if (!isNum(vl) || vl < VOCAL_LEVEL_DB[0] || vl > VOCAL_LEVEL_DB[1]) return { ok: false, error: `vocalLevel must be a number from ${VOCAL_LEVEL_DB[0]} to ${VOCAL_LEVEL_DB[1]} dB` };
  value.vocalLevel = step(vl, 0.5);
  const fx = input.effects ?? d.effects;
  if (!isNum(fx) || fx < 0 || fx > 1) return { ok: false, error: 'effects must be a number from 0 to 1' };
  value.effects = step(fx, 0.05);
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

/** The canonical recipe an asset id is hashed from (both source versions and the model). */
export function mashupKey(spec, { vocalTrackId, vocalFingerprint, instTrackId, instFingerprint }) {
  const { kind, quality, vocalLevel, effects, seed, mix } = spec;
  return JSON.stringify({
    v: MASHUP_VERSION, m: MIX_VERSION, kind, vocalLevel, effects, seed, mix: mix || {}, model: MODELS[quality || 'fast'],
    vocalTrackId, vocalFingerprint, instTrackId, instFingerprint,
  });
}

/** "Vocal Song x Instrumental Song (Mashup)". */
export function mashupTitle(vocalTitle, instTitle) {
  const a = String(vocalTitle || 'Unknown title').slice(0, 110);
  const b = String(instTitle || 'Unknown title').slice(0, 110);
  return `${a} x ${b} (Mashup)`;
}

/**
 * The Track view of a stored analysis that src/engine/mashup.js reads (as the library merges it, plus the drift
 * flag). `meta`: the library track (id, title, artist, genres). null analysis → the meta alone (not analysed).
 */
export function mashupTrack(meta, analysis) {
  const m = isObj(meta) ? meta : {};
  if (!isObj(analysis)) return { ...m, estimated: true };
  const s = isObj(analysis.structure) ? analysis.structure : null;
  return {
    ...m,
    duration: analysis.duration,
    bpm: analysis.bpm ?? null,
    key: analysis.key?.camelot ?? null,
    energy: analysis.energy ?? m.energy ?? null,
    structure: s && {
      beatOffset: analysis.beatOffset ?? 0,
      ...(analysis.beatInterval > 0 ? { beatInterval: analysis.beatInterval } : {}),
      introEnd: s.introEnd ?? null,
      outroStart: s.outroStart ?? null,
      drops: s.drops ?? [],
      breakdowns: s.breakdowns ?? [],
      phraseBeats: s.phraseBeats ?? 32,
      sections: s.sections ?? [],
    },
    meter: analysis.meter?.beats ?? null,
    meterConfidence: analysis.meter?.confidence ?? null,
    sectionLabels: Array.isArray(analysis.sectionLabels) ? analysis.sectionLabels : [],
    vocalRegions: Array.isArray(analysis.vocalRegions) ? analysis.vocalRegions : null,
    drift: analysis.drift ?? null,
    estimated: false,
  };
}

/**
 * scorePair for a mashup job: the instrumental always gets separated (instStem), so its own vocals do not count.
 * `provisional`: the vocal regions are measured after the separation, so a missing vocal analysis is not a refusal
 * yet. A pair the user picks is not held to MASHUP_MIN_SCORE (that threshold is for offering pairs: candidates and
 * the automatic mode); `offered` tells whether it would be offered. → scorePair's result + { offered }
 */
export function scoreMashup(vocalTrack, instTrack, { provisional = false } = {}) {
  let v = vocalTrack;
  if (provisional && v && !Array.isArray(v.vocalRegions) && v.duration > 0) {
    v = { ...v, vocalRegions: [{ start: 0, end: v.duration }] }; // only to score the rest; measured later
  }
  const r = scorePair(v, instTrack, { instStem: true });
  return { ...r, offered: r.ok && r.score >= MASHUP_MIN_SCORE };
}

/** Equal-power-ish fade lengths for a vocal clip (seconds): a short fade-in (the pickup) and a phrase tail. */
function clipFades(clipSeconds, bar) {
  return { fadeIn: r3(clamp(0.02, 0, clipSeconds / 4)), fadeOut: r3(clamp(bar / 4, 0.05, clipSeconds / 3)) };
}

/**
 * The RenderPlan of a mashup. `vocalTrack` / `instTrack`: mashupTrack() views (the vocal one WITH vocal regions);
 * `score`: scoreMashup's result (rate, semitones); `opts`: { spec (normalizeMashup value), instAnalysis (for the
 * loudness target), length (seconds, default the instrumental's) }. Throws Error with a MASHUP_REFUSALS code.
 */
export function buildMashupPlan(vocalTrack, instTrack, score, opts = {}) {
  if (!score || score.ok === false) throw planError(score?.refuse || 'not-analysed');
  const spec = isObj(opts.spec) ? opts.spec : normalizeMashup({}).value;
  const rate = isNum(score.rate) && score.rate > 0 ? score.rate : 1;
  const semitones = isNum(score.semitones) ? score.semitones : 0;
  const length = isNum(opts.length) && opts.length > 0 ? Math.min(opts.length, instTrack.duration || opts.length) : instTrack.duration;
  const align = alignVocals(vocalTrack, instTrack, { rate, semitones, length, instStem: true });
  if (!align.ok) throw planError(align.reason === 'not-analysed' ? 'not-analysed' : 'no-slot');

  const beat = instTrack.structure?.beatInterval > 0 ? instTrack.structure.beatInterval : 60 / instTrack.bpm;
  const beatsPerBar = instTrack.meter === 3 ? 3 : 4;
  const vBeat = vocalTrack.structure?.beatInterval > 0 ? vocalTrack.structure.beatInterval : 60 / vocalTrack.bpm;
  const vBar = vBeat * (vocalTrack.meter === 3 ? 3 : 4);
  const duration = r6(length);

  const bed = ['drums', 'bass', 'other'].map((stem) => ({ stem, from: 0, to: duration, at: 0, gainDb: 0, fadeIn: 0.005, fadeOut: 0.05 }));
  const vocals = align.clips.map((c) => {
    const srcSeconds = c.srcEnd - c.srcStart;
    return {
      stem: 'vocals', from: c.srcStart, to: c.srcEnd, at: c.dstStart, gainDb: 0,
      ...clipFades(srcSeconds / rate, vBar),
      rate: r6(rate), semitones, grid0: c.srcDownbeat, bar: r6(vBar),
      dstDownbeat: c.dstDownbeat, label: c.label, instLabel: c.instLabel,
    };
  });

  const targetLufs = targetLoudness(opts.instAnalysis);
  const settings = mixSettings('house', { effects: spec.effects, bypass: spec.mix, targetLufs });
  const chain = mixChain(settings, { bpm: instTrack.bpm, vocalGainDb: spec.vocalLevel, targetLufs });
  const sc = settings.sidechain;
  const vocalBus = chain.buses.find((b) => b.id === 'vocals');
  const music = chain.buses.find((b) => b.id === 'music');
  const width = music.chain.find((b) => b.type === 'width');
  chain.buses = [
    vocalBus,
    // no generated kick in a mashup: B's own drums carry the groove, so nothing ducks under a kick key
    { id: 'bass', sources: ['bass'], gainDb: 0, chain: [], sidechain: [], sends: [] },
    { id: 'drums', sources: ['drums'], gainDb: 0, chain: [width], sidechain: [], sends: [] },
    {
      id: 'other', sources: ['other'], gainDb: 0, chain: [width],
      // B's melodic parts make room for A's vocal: a level duck and the 1–4 kHz dip, both following the vocal
      sidechain: [{ on: Boolean(sc.on), key: 'vocals', depthDb: OTHER_DUCK_DB, attackMs: 10, releaseMs: 250 }],
      duck: music.duck, sends: [],
    },
  ];
  return {
    version: MASHUP_VERSION, kind: 'mashup', seed: spec.seed,
    bpm: r3(instTrack.bpm), beat: r6(beat), beatsPerBar, phraseBeats: instTrack.structure?.phraseBeats ?? 32,
    beatOffset: instTrack.structure?.beatOffset ?? 0, duration, stretch: 1,
    rate: r6(rate), semitones, score: isNum(score.score) ? score.score : null,
    stems: ['vocals', 'drums', 'bass', 'other'],
    stemSources: { vocals: 'vocal', drums: 'inst', bass: 'inst', other: 'inst' },
    clips: [...bed, ...vocals],
    kit: {}, hits: [], automation: [],
    mix: chain, mixFlags: mixFlags(settings),
    master: { targetLufs, ceilingDbTP: CEILING_DBTP },
    arrangement: align.arrangement,
    align: { entry: align.entry, unplaced: align.unplaced, clips: align.clips.length },
    piece: CLIP_PIECE_SECONDS,
  };
}

/**
 * The stored analysis of a mashup: the instrumental's (the bed is not moved: same grid, key, structure and section
 * labels), cut to the mashup length, with the vocal regions of A moved onto the mashup timeline and the loudness
 * measured on the render when there is one. → analysis object
 */
export function mashupAnalysis(measured, plan, instAnalysis, vocalAnalysis, { duration } = {}) {
  const base = isObj(instAnalysis) ? JSON.parse(JSON.stringify(instAnalysis)) : {};
  const total = isNum(duration) && duration > 0 ? duration : plan.duration;
  const out = { ...base, duration: r6(total) };
  delete out.mix; // per-bar profile of the instrumental alone
  if (isObj(measured?.loudness)) out.loudness = { ...measured.loudness };
  if (isObj(base.structure)) {
    const st = { ...base.structure };
    if (isNum(st.outroStart)) st.outroStart = Math.min(st.outroStart, out.duration);
    if (isNum(st.introEnd)) st.introEnd = Math.min(st.introEnd, out.duration);
    out.structure = st;
  }
  if (Array.isArray(base.sectionLabels)) out.sectionLabels = base.sectionLabels.filter((s) => s.start < total).map((s) => ({ ...s, end: Math.min(s.end, total) }));
  const regions = [];
  for (const c of plan.clips.filter((x) => x.stem === 'vocals')) {
    for (const r of Array.isArray(vocalAnalysis?.vocalRegions) ? vocalAnalysis.vocalRegions : []) {
      if (r.end <= c.from || r.start >= c.to) continue;
      const map = (t) => c.at + (t - c.from) / (c.rate || 1);
      const start = r3(Math.max(0, map(Math.max(r.start, c.from))));
      const end = r3(Math.min(total, map(Math.min(r.end, c.to))));
      if (end > start) regions.push({ start, end, ...(isNum(r.confidence) ? { confidence: r.confidence } : {}) });
    }
  }
  out.vocalRegions = regions.sort((a, b) => a.start - b.start).slice(0, 2000);
  const verify = { analysedBpm: isNum(measured?.bpm) ? measured.bpm : null, bpmError: isNum(measured?.bpm) ? r4(Math.abs(measured.bpm - plan.bpm)) : null };
  return { analysis: out, verify };
}
