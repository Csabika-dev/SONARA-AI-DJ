// Cross-track mashup (Remix Studio phase 4, docs/REMIX-STUDIO-PLAN.md): the vocal of one track over the
// instrumental of another.
//
//  - scorePair(vocalTrack, instTrack)  compatibility 0..1 with the stretch rate and pitch shift for the vocal, plain
//    reasons, or a refusal. Hard limits: stretch beyond ±12 %, pitch shift beyond ±2 semitones, different meters,
//    uncertain meter, drifting (live / unquantised) tracks, too few vocals, nowhere to put them.
//  - alignVocals(vocalTrack, instTrack, {rate, semitones, length})  cuts the vocal into whole phrases at downbeats
//    (never inside a vocal region) and places each one on an instrumental phrase slot, plus the arrangement skeleton
//    (instrumental intro, vocal entry on a phrase boundary, builds left instrumental, choruses on drops, outro).
//  - rankMashups(pool, opts)  the best pairs of a pool, never below MASHUP_MIN_SCORE.
//
// The vocal is not warped continuously: it is played at one constant `rate` (pitch-preserving stretch, the vocal's
// time t maps to t / rate) and shifted by `semitones`. That is why drifting tracks are refused.
// Known limitation: drift is read from track.drift (true or {detected}) or track.analysis.drift. mergeAnalysis
// (src/providers/common.js) does not copy analyzeTrack's drift onto the Track yet, so library Tracks need either
// that field wired up or opts.drift (a predicate) passed to scorePair / rankMashups; otherwise they count as steady.
// The instrumental is the bed and keeps its own tempo: targetBpm is the instrumental's BPM.
// Pure and deterministic, no I/O.

import { foldBpm } from './tempo.js';
import { harmonicScore, transposeCamelot, parseCamelot } from './camelot.js';
import { phraseGrid, snap } from './transitions.js';
import { vocalCoverage, instrumentalWindows } from '../analysis/vocals.js';
import { genreMatch } from './selector.js';

/** Largest tempo change applied to the vocal (fraction). Beyond it, stretch artefacts become audible. */
export const MAX_MASHUP_STRETCH = 0.12;
/** Largest pitch shift applied to the vocal (semitones). */
export const MAX_MASHUP_SEMITONES = 2;
/** Pairs scoring below this are never offered. */
export const MASHUP_MIN_SCORE = 0.6;
/** Meter detections less confident than this do not count as "same meter". */
export const MIN_METER_CONFIDENCE = 0.15;
/** Harmonic score (after the best transpose) a pair needs: relative key (0.85) or closer. */
export const MIN_HARMONIC = 0.85;
/** Share of the vocal track that must be sung, and the least sung time in seconds. */
export const MIN_VOCAL_COVERAGE = 0.15;
export const MIN_VOCAL_SECONDS = 16;
/** Score lost per semitone of pitch shift. */
export const SEMITONE_PENALTY = 0.08;

export const WEIGHTS = Object.freeze({ tempo: 0.25, harmonic: 0.3, vocals: 0.1, instrumental: 0.1, energy: 0.15, genre: 0.1 });

/** Plain-language text of every reason / refusal code (English; the page has msg.mashup.<code> for each, same text). */
export const MASHUP_TEXT = Object.freeze({
  'same-track': 'Vocal and instrumental are the same track',
  'not-analysed': 'Both tracks need a full analysis (tempo and beat grid)',
  'tempo-unknown': 'Tempo unknown',
  'tempo-too-far': 'Tempos too far apart (more than 12 % stretch)',
  'tempo-folded': 'Half / double time match',
  'tempo-close': 'Tempos match closely',
  'tempo-stretch': 'Needs a noticeable tempo stretch',
  'key-unknown': 'Key unknown',
  'key-clash': 'Keys clash even after a pitch shift of up to 2 semitones',
  'key-match': 'Keys match',
  'key-shift': 'Keys match after a pitch shift',
  'meter-mismatch': 'Different meters (3/4 vs 4/4)',
  'meter-uncertain': 'Meter not detected reliably',
  'drift': 'Tempo drifts (live or unquantised recording)',
  'vocals-unknown': 'No vocal analysis for the vocal track',
  'too-few-vocals': 'Too little singing in the vocal track',
  'vocals-ok': 'Plenty of vocals',
  'inst-vocals-unknown': 'No vocal analysis for the instrumental track and no instrumental stem',
  'inst-too-vocal': 'The instrumental track has too few instrumental parts',
  'inst-stem': 'Instrumental stem available',
  'inst-ok': 'Long instrumental parts',
  'energy-close': 'Similar energy',
  'energy-far': 'Energy levels differ a lot',
  'genre-match': 'Genres fit together',
  'genre-far': 'Genres are far apart',
  'no-slot': 'The vocals find no place in the music track',
});
const TEXT = MASHUP_TEXT;

const known = (x) => Number.isFinite(x);
const clamp01 = (x) => Math.min(1, Math.max(0, x));
const round = (x, d = 3) => Math.round(x * 10 ** d) / 10 ** d;
const reason = (code, extra = {}) => ({ code, text: TEXT[code] || code, ...extra });
const EPS = 1e-6;

/** Track duration in seconds, or 0 when unknown. */
function durationOf(t) {
  return t?.duration > 0 ? t.duration : 0;
}

function isDrifting(t, opts) {
  const o = opts?.drift;
  if (typeof o === 'function' ? o(t) : o === true) return true;
  const d = t?.drift ?? t?.analysis?.drift;
  return d === true || d?.detected === true;
}

function meterOf(t) {
  const m = t?.meter?.beats ?? t?.meter ?? t?.analysis?.meter?.beats;
  return m === 3 ? 3 : m === 4 ? 4 : null;
}

function meterConfidenceOf(t) {
  const c = t?.meterConfidence ?? t?.meter?.confidence ?? t?.analysis?.meter?.confidence;
  return known(c) ? c : null;
}

function analysed(t) {
  return Boolean(t && t.bpm > 0 && t.structure && !t.estimated && durationOf(t) > 0);
}

function hasStem(opts, track) {
  const s = opts?.instStem;
  return typeof s === 'function' ? Boolean(s(track)) : Boolean(s);
}

/**
 * Tempo plan for the vocal: the rate that brings its (half/double folded) tempo onto the instrumental's.
 * @returns {{rate:number, folded:boolean, foldedBpm:number, beatRatio:number}|null}
 */
export function mashupRate(vocalBpm, instBpm) {
  if (!(vocalBpm > 0) || !(instBpm > 0)) return null;
  const foldedBpm = foldBpm(vocalBpm, instBpm);
  const beatRatio = foldedBpm / vocalBpm; // 1, 2, 0.5, ...
  return { rate: instBpm / foldedBpm, folded: Math.abs(beatRatio - 1) > EPS, foldedBpm, beatRatio };
}

/**
 * Best pitch shift for the vocal within ±maxSemitones: harmonicScore(transposed vocal key, inst key) minus
 * SEMITONE_PENALTY per semitone. Ties go to the smaller shift (order 0, -1, +1, -2, +2).
 * @returns {{semitones:number, harmonic:number, value:number, key:string}|null}  null when a key is unknown
 */
export function bestTranspose(vocalKey, instKey, maxSemitones = MAX_MASHUP_SEMITONES) {
  if (!parseCamelot(vocalKey) || !parseCamelot(instKey)) return null;
  const lim = Math.max(0, Math.min(MAX_MASHUP_SEMITONES, Math.floor(maxSemitones)));
  let best = null;
  for (let a = 0; a <= lim; a++) {
    for (const s of a === 0 ? [0] : [-a, a]) {
      const key = transposeCamelot(vocalKey, s);
      const harmonic = harmonicScore(key, instKey);
      const value = harmonic - SEMITONE_PENALTY * Math.abs(s);
      if (!best || value > best.value + EPS) best = { semitones: s, harmonic, value, key };
    }
  }
  return best;
}

/**
 * Compatibility of a mashup: the vocal of `vocalTrack` over the instrumental of `instTrack`.
 * @param {object} vocalTrack  Track (bpm, key, duration, structure, meter, meterConfidence, drift?, vocalRegions, energy, genres)
 * @param {object} instTrack   Track (same fields; vocalRegions used to find its instrumental parts)
 * @param {{instStem?: boolean | ((track) => boolean), drift?: boolean | ((track) => boolean), maxStretch?: number,
 *          maxSemitones?: number, minMeterConfidence?: number}} opts  instStem: an instrumental stem of instTrack
 *   exists (its vocals can be removed), so it does not need long instrumental parts. drift: extra drift flag (true
 *   refuses both tracks; a predicate is asked per track), added to track.drift / track.analysis.drift. Limits can
 *   only be tightened, never loosened.
 * @returns {{ok:boolean, score:number, rate:number, semitones:number, targetBpm:number|null, pitchRatio:number,
 *   folded:boolean, beatRatio:number, parts:object, reasons:{code:string,text:string}[], refuse?:string}}
 *   rate: tempo factor for the vocal (pitch-preserving); semitones: pitch shift for the vocal;
 *   pitchRatio = 2^(semitones/12), so semitonesForRate(pitchRatio) === semitones. score is 0 when refused.
 */
export function scorePair(vocalTrack, instTrack, opts = {}) {
  const maxStretch = Math.min(MAX_MASHUP_STRETCH, known(opts.maxStretch) ? Math.abs(opts.maxStretch) : MAX_MASHUP_STRETCH);
  const maxSemitones = Math.min(MAX_MASHUP_SEMITONES, known(opts.maxSemitones) ? Math.abs(opts.maxSemitones) : MAX_MASHUP_SEMITONES);
  const minMeterConf = Math.max(MIN_METER_CONFIDENCE, known(opts.minMeterConfidence) ? opts.minMeterConfidence : 0);
  const reasons = [];
  const refusals = [];
  const refuse = (code, extra) => { refusals.push(code); reasons.push(reason(code, extra)); };
  const parts = {};
  const out = { rate: 1, semitones: 0, targetBpm: instTrack?.bpm > 0 ? instTrack.bpm : null, folded: false, beatRatio: 1 };

  if (!vocalTrack || !instTrack) {
    refuse('not-analysed');
    return finish();
  }
  if (vocalTrack === instTrack || (vocalTrack.id != null && vocalTrack.id === instTrack.id)) refuse('same-track');
  if (!analysed(vocalTrack) || !analysed(instTrack)) refuse('not-analysed');

  // Tempo (half / double folding, ±12 %).
  const tp = mashupRate(vocalTrack.bpm, instTrack.bpm);
  if (!tp) {
    refuse('tempo-unknown');
  } else {
    Object.assign(out, { rate: tp.rate, folded: tp.folded, beatRatio: tp.beatRatio });
    const d = Math.abs(tp.rate - 1);
    if (d > maxStretch + EPS) refuse('tempo-too-far', { stretch: round(d) });
    // 1 up to 2 % stretch, then linearly down to 0.2 at 12 %; folding costs a little (the groove feels different).
    parts.tempo = clamp01(1 - 0.8 * clamp01((d - 0.02) / 0.1)) * (tp.folded ? 0.9 : 1);
    if (tp.folded) reasons.push(reason('tempo-folded', { beatRatio: tp.beatRatio }));
    reasons.push(reason(d <= 0.03 ? 'tempo-close' : 'tempo-stretch', { stretch: round(d) }));
  }

  // Key: best transpose within ±2 semitones.
  const tr = bestTranspose(vocalTrack.key, instTrack.key, maxSemitones);
  if (!tr) {
    refuse('key-unknown');
  } else {
    out.semitones = tr.semitones;
    if (tr.harmonic < MIN_HARMONIC - EPS) refuse('key-clash', { harmonic: tr.harmonic });
    else reasons.push(reason(tr.semitones ? 'key-shift' : 'key-match', { semitones: tr.semitones, key: tr.key }));
    parts.harmonic = clamp01(tr.value);
  }

  // Meter: equal and confidently detected.
  const mv = meterOf(vocalTrack), mi = meterOf(instTrack);
  const cv = meterConfidenceOf(vocalTrack), ci = meterConfidenceOf(instTrack);
  if (cv === null || ci === null || cv < minMeterConf || ci < minMeterConf || mv === null || mi === null) refuse('meter-uncertain');
  else if (mv !== mi) refuse('meter-mismatch', { meters: [mv, mi] });

  if (isDrifting(vocalTrack, opts) || isDrifting(instTrack, opts)) refuse('drift');

  // Vocals of the vocal source.
  const vd = durationOf(vocalTrack);
  if (!Array.isArray(vocalTrack.vocalRegions)) {
    refuse('vocals-unknown');
  } else {
    const cov = vd > 0 ? vocalCoverage(vocalTrack.vocalRegions, 0, vd) : 0;
    if (cov < MIN_VOCAL_COVERAGE || cov * vd < MIN_VOCAL_SECONDS) refuse('too-few-vocals', { coverage: round(cov) });
    else reasons.push(reason('vocals-ok', { coverage: round(cov) }));
    parts.vocals = clamp01(0.5 + (cov - MIN_VOCAL_COVERAGE) / 0.5);
  }

  // Room for them in the instrumental source.
  const id = durationOf(instTrack);
  if (hasStem(opts, instTrack)) {
    parts.instrumental = 1;
    reasons.push(reason('inst-stem'));
  } else if (!Array.isArray(instTrack.vocalRegions)) {
    refuse('inst-vocals-unknown');
  } else {
    const { phrase } = phraseGrid(instTrack);
    const windows = instrumentalWindows(instTrack.vocalRegions, id, Math.max(4, phrase));
    const free = windows.reduce((s, w) => s + (w.end - w.start), 0);
    const share = id > 0 ? free / id : 0;
    if (share < 0.3 || free < 2 * phrase) refuse('inst-too-vocal', { share: round(share) });
    else reasons.push(reason('inst-ok', { share: round(share) }));
    parts.instrumental = clamp01((share - 0.3) / 0.4 + 0.4);
  }

  // Energy and genre (soft).
  if (known(vocalTrack.energy) && known(instTrack.energy)) {
    const d = Math.abs(vocalTrack.energy - instTrack.energy);
    parts.energy = clamp01(1 - d / 0.5);
    if (d <= 0.15) reasons.push(reason('energy-close'));
    else if (d >= 0.35) reasons.push(reason('energy-far'));
  } else {
    parts.energy = 0.5;
  }
  parts.genre = genreMatch(vocalTrack.genres, instTrack.genres);
  if ((vocalTrack.genres || []).length && (instTrack.genres || []).length) {
    if (parts.genre >= 0.7) reasons.push(reason('genre-match'));
    else if (parts.genre <= 0.1) reasons.push(reason('genre-far'));
  }
  return finish();

  function finish() {
    let score = 0;
    for (const [k, w] of Object.entries(WEIGHTS)) score += w * (known(parts[k]) ? parts[k] : 0.5);
    const ok = refusals.length === 0;
    const result = {
      ok,
      score: ok ? round(clamp01(score), 4) : 0,
      rate: round(out.rate, 6),
      semitones: out.semitones,
      pitchRatio: 2 ** (out.semitones / 12),
      targetBpm: out.targetBpm,
      folded: out.folded,
      beatRatio: out.beatRatio,
      parts: Object.fromEntries(Object.entries(parts).map(([k, v]) => [k, round(v, 4)])),
      reasons,
    };
    if (!ok) result.refuse = refusals[0];
    return result;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Alignment

/** Label of the section (sectionLabels) containing time t, or null. */
function labelAt(labels, t) {
  if (!Array.isArray(labels)) return null;
  for (const s of labels) if (s && t >= s.start - EPS && t < s.end - EPS) return s.label || null;
  return null;
}

/** Bar grid of a track: first downbeat (offset) and bar length in seconds. */
function barGrid(track) {
  const g = phraseGrid(track);
  const beatsPerBar = meterOf(track) || 4;
  const bar = g.beat * beatsPerBar;
  const phraseBars = Math.max(1, Math.round(g.phraseBeats / beatsPerBar));
  return { offset: g.offset, beat: g.beat, bar, phrase: phraseBars * bar, phraseBars, beatsPerBar };
}

/**
 * Vocal blocks of the source: vocal regions grouped so no clip ever cuts inside a region. Each block gets an anchor
 * downbeat and a pickup (anacrusis): a block that starts at most half a bar before a downbeat is anchored on that
 * downbeat and its clip starts at the region onset (anchor - pickup); otherwise it is anchored on the downbeat at or
 * before its onset (pickup 0). The clip ends on the first downbeat at or after the block's last region; blocks are
 * merged when less than a bar apart (one continuous sung line stays one clip) and until no clip reaches into the next
 * block's pickup.
 */
function vocalBlocks(regions, grid, duration) {
  const rs = regions.filter((r) => r && known(r.start) && r.end > r.start && r.start < duration)
    .map((r) => ({ start: Math.max(0, r.start), end: Math.min(duration, r.end) }))
    .sort((a, b) => a.start - b.start);
  const maxPickup = grid.bar / 2 + EPS;
  const make = (start, end) => {
    const ceil = snap(start, grid.offset, grid.bar, 'ceil');
    let anchor, pickup;
    if (ceil - start > 1e-3 && ceil - start <= maxPickup) { anchor = ceil; pickup = ceil - start; } else {
      anchor = snap(start, grid.offset, grid.bar, 'floor');
      pickup = 0;
      if (anchor < 0) { anchor = ceil; pickup = Math.max(0, ceil - start); } // before the first downbeat
    }
    const srcEnd = Math.max(anchor + grid.bar, snap(end, grid.offset, grid.bar, 'ceil'));
    return { start, end, anchor, pickup, srcStart: anchor - pickup, srcEnd };
  };
  const blocks = [];
  for (const r of rs) {
    const last = blocks[blocks.length - 1];
    if (last) {
      const next = make(r.start, r.end);
      if (next.srcStart < last.srcEnd - EPS || r.start - last.end < grid.bar - EPS) {
        blocks[blocks.length - 1] = make(last.start, Math.max(last.end, r.end));
        continue;
      }
    }
    blocks.push(make(r.start, r.end));
  }
  // Merging can extend a block's end into the following one: repeat until stable.
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 0; i + 1 < blocks.length; i++) {
      if (blocks[i + 1].srcStart < blocks[i].srcEnd - EPS) {
        blocks.splice(i, 2, make(blocks[i].start, Math.max(blocks[i].end, blocks[i + 1].end)));
        changed = true;
        break;
      }
    }
  }
  // Whole phrases: a block that starts in the first half of a vocal phrase (without a pickup) is cut from the phrase
  // start, and its end is rounded up to the phrase end, as long as neither reaches into a neighbouring block. Silence
  // on a vocal stem costs nothing, and the singer's position in the phrase is kept.
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const prevEnd = i ? blocks[i - 1].srcEnd : 0;
    if (b.pickup === 0) {
      const p = snap(b.anchor, grid.offset, grid.phrase, 'floor');
      if (p >= 0 && p >= prevEnd - EPS && b.anchor - p <= grid.phrase / 2 + EPS) { b.anchor = p; b.srcStart = p; }
    }
    const e = snap(b.srcEnd, grid.offset, grid.phrase, 'ceil');
    const limit = i + 1 < blocks.length ? blocks[i + 1].srcStart : Math.max(duration, b.srcEnd);
    if (e <= limit + EPS && e - b.srcEnd <= grid.phrase / 2 + EPS) b.srcEnd = e;
  }
  return blocks;
}

/**
 * Cut the vocal into whole phrases at downbeats and place them on the instrumental's phrase slots.
 * @param {object} vocalTrack  needs bpm, structure (beatOffset = first downbeat, beatInterval, phraseBeats),
 *   vocalRegions, optional sectionLabels and meter
 * @param {object} instTrack   needs bpm, structure, duration; optional sectionLabels, vocalRegions
 * @param {{rate?: number, semitones?: number, length?: number, instStem?: boolean | ((track) => boolean), introPhrases?: number,
 *          outroPhrases?: number, restPhrases?: number}} opts  rate: vocal tempo factor (default from the BPMs);
 *   length: mashup length in seconds (default the instrumental's duration); instStem: the instrumental's own vocals
 *   are removed (otherwise vocal clips only go where the instrumental is not sung); restPhrases: instrumental
 *   phrases left free after each clip (default 1).
 * @returns {{ok:boolean, reason?:string, rate:number, semitones:number, length:number, entry:number|null,
 *   clips:{srcStart,srcEnd,dstStart,dstEnd,srcDownbeat,dstDownbeat,pickup,bars,slotBars,label,instLabel}[],
 *   arrangement:{start,end,role,section,phrases}[], unplaced:number}}
 *   Clip times are seconds; dst = mashup timeline (instrumental time). A clip plays src [srcStart, srcEnd) of the
 *   vocal at `rate` from dstStart, so srcDownbeat lands exactly on dstDownbeat (an instrumental phrase start).
 */
export function alignVocals(vocalTrack, instTrack, opts = {}) {
  const tp = mashupRate(vocalTrack?.bpm, instTrack?.bpm);
  const rate = opts.rate > 0 ? opts.rate : tp ? tp.rate : 1;
  const semitones = known(opts.semitones) ? opts.semitones : 0;
  const length = opts.length > 0 ? opts.length : durationOf(instTrack);
  const empty = (why) => ({ ok: false, reason: why, rate, semitones, length: length || 0, entry: null, clips: [], arrangement: [], unplaced: 0 });
  if (!vocalTrack || !instTrack || !(vocalTrack.bpm > 0) || !(instTrack.bpm > 0) || !vocalTrack.structure || !instTrack.structure) return empty('not-analysed');
  if (!(length > 0)) return empty('no-length');
  if (!Array.isArray(vocalTrack.vocalRegions) || !vocalTrack.vocalRegions.length) return empty('no-vocals');

  const vg = barGrid(vocalTrack);
  const ig = barGrid(instTrack);
  const vDur = durationOf(vocalTrack) || Math.max(...vocalTrack.vocalRegions.map((r) => r.end || 0));
  const blocks = vocalBlocks(vocalTrack.vocalRegions, vg, vDur);
  if (!blocks.length) return empty('no-vocals');

  // Instrumental phrase slots.
  const slots = [];
  for (let k = 0, s = ig.offset; s < length - EPS; k++, s = ig.offset + k * ig.phrase) {
    const end = Math.min(length, s + ig.phrase);
    slots.push({ k, start: s, end, full: end - s >= ig.phrase - EPS, label: labelAt(instTrack.sectionLabels, (s + end) / 2) });
  }
  const st = instTrack.structure;
  const introEnd = Math.max(known(st.introEnd) ? st.introEnd : 0,
    ...(instTrack.sectionLabels || []).filter((x) => x?.label === 'intro').map((x) => x.end));
  const outroLabels = (instTrack.sectionLabels || []).filter((x) => x?.label === 'outro').map((x) => x.start);
  const outroStart = Math.min(known(st.outroStart) && st.outroStart > 0 ? st.outroStart : length, length, ...outroLabels);
  const introPhrases = Math.max(1, Math.floor(opts.introPhrases ?? 1));
  const outroPhrases = Math.max(1, Math.floor(opts.outroPhrases ?? 1));
  const restPhrases = Math.max(0, Math.floor(opts.restPhrases ?? 1));
  // Vocal entry: on a phrase boundary, after the intro and at least introPhrases instrumental phrases.
  const afterIntro = slots.findIndex((s) => s.start >= introEnd - 0.25 * ig.bar);
  const firstSlot = afterIntro < 0 ? slots.length : Math.max(introPhrases, afterIntro);
  // Last slot that may carry vocals: before the outro, leaving outroPhrases instrumental phrases.
  const fullSlots = slots.filter((s) => s.full).length;
  const outroSlot = Math.min(fullSlots - outroPhrases, ...slots.filter((s) => s.start >= outroStart - 0.25 * ig.bar).map((s) => s.k));
  const instVocals = !hasStem(opts, instTrack) && Array.isArray(instTrack.vocalRegions) ? instTrack.vocalRegions : null;
  const eligible = (s) => s.full && s.k >= firstSlot && s.k < outroSlot && s.label !== 'build' && s.label !== 'intro' && s.label !== 'outro'
    && (!instVocals || vocalCoverage(instVocals, s.start, s.end) < 0.1);

  const clips = [];
  const raw = []; // unrounded [dstDownbeat, dstEnd) per clip
  let cursor = firstSlot;
  let unplaced = 0;
  let prevEnd = 0;
  for (const b of blocks) {
    const srcBars = Math.round((b.srcEnd - b.anchor) / vg.bar);
    const dstSpan = (b.srcEnd - b.anchor) / rate;
    const slotPhrases = Math.max(1, Math.ceil(dstSpan / ig.phrase - 1e-3));
    const label = labelAt(vocalTrack.sectionLabels, (b.start + b.end) / 2) || 'vocal';
    const fits = (k) => {
      for (let j = k; j < k + slotPhrases; j++) if (!slots[j] || !eligible(slots[j])) return false;
      return slots[k].start - b.pickup / rate >= prevEnd - EPS;
    };
    let chosen = -1;
    for (let k = cursor; k < slots.length; k++) if (fits(k)) { chosen = k; break; }
    // A chorus prefers landing on a drop or chorus of the instrumental when one comes within two phrases.
    if (chosen >= 0 && label === 'chorus' && !['drop', 'chorus'].includes(slots[chosen].label)) {
      for (let k = chosen + 1; k <= chosen + 2 && k < slots.length; k++) {
        if (['drop', 'chorus'].includes(slots[k].label) && fits(k)) { chosen = k; break; }
      }
    }
    if (chosen < 0) { unplaced++; continue; }
    const dstDownbeat = slots[chosen].start;
    raw.push({ start: dstDownbeat, end: dstDownbeat + dstSpan });
    const clip = {
      srcStart: round(b.srcStart, 4), srcEnd: round(b.srcEnd, 4), srcDownbeat: round(b.anchor, 4),
      dstStart: round(dstDownbeat - b.pickup / rate, 4), dstEnd: round(dstDownbeat + dstSpan, 4), dstDownbeat: round(dstDownbeat, 4),
      pickup: round(b.pickup, 4), bars: srcBars, slotBars: slotPhrases * ig.phraseBars, label, instLabel: slots[chosen].label,
    };
    clips.push(clip);
    prevEnd = dstDownbeat + dstSpan; // unrounded: compared against unrounded slot times
    cursor = chosen + slotPhrases + restPhrases;
  }

  // Arrangement skeleton, phrase by phrase, merged.
  const arrangement = [];
  const vocalSlot = new Set();
  for (const c of raw) for (const s of slots) if (s.start < c.end - EPS && s.end > c.start + EPS) vocalSlot.add(s.k);
  if (ig.offset > EPS) arrangement.push({ start: 0, end: round(ig.offset, 4), role: 'intro', section: labelAt(instTrack.sectionLabels, 0), phrases: 0 });
  for (const s of slots) {
    const role = s.k < firstSlot && !vocalSlot.has(s.k) ? 'intro'
      : s.k >= outroSlot && !vocalSlot.has(s.k) ? 'outro'
        : vocalSlot.has(s.k) ? 'vocal' : s.label === 'build' ? 'build' : 'instrumental';
    const last = arrangement[arrangement.length - 1];
    if (last && last.role === role && last.section === s.label) { last.end = round(s.end, 4); last.phrases++; } else {
      arrangement.push({ start: round(s.start, 4), end: round(s.end, 4), role, section: s.label, phrases: 1 });
    }
  }
  const entry = clips.length ? clips[0].dstDownbeat : null;
  return { ok: clips.length > 0, ...(clips.length ? {} : { reason: 'no-slot' }), rate, semitones, length, entry, clips, arrangement, unplaced };
}

// ---------------------------------------------------------------------------------------------------------
// Ranking

const idOf = (t, i) => (t?.id != null ? String(t.id) : `#${i}`);

/**
 * Best mashup pairs of a pool.
 * @param {object[]} pool  tracks
 * @param {{vocal?: object, inst?: object, journeyTarget?: {energy?: number, genres?: string[]}, limit?: number,
 *          minScore?: number, instStem?: boolean | ((track) => boolean), drift?: boolean | ((track) => boolean),
 *          maxPairs?: number}} opts  instStem / drift: passed to scorePair
 *   vocal / inst: fix one side (both: score that single pair). journeyTarget: the set's current target (targetAt);
 *   it reorders pairs (the instrumental carries the energy) but never lets a pair under minScore through.
 *   minScore can only be raised above MASHUP_MIN_SCORE.
 * @returns {{vocal:object, inst:object, score:number, rank:number, rate:number, semitones:number, targetBpm:number,
 *   reasons:object[]}[]}  sorted by rank (then score, then ids), at most `limit` (default 10)
 */
export function rankMashups(pool, opts = {}) {
  const list = Array.isArray(pool) ? pool.filter(Boolean) : [];
  const minScore = Math.max(MASHUP_MIN_SCORE, known(opts.minScore) ? opts.minScore : 0);
  const limit = opts.limit > 0 ? Math.floor(opts.limit) : 10;
  const maxPairs = opts.maxPairs > 0 ? opts.maxPairs : 20000;
  const vocals = opts.vocal ? [opts.vocal] : list;
  const insts = opts.inst ? [opts.inst] : list;
  const target = opts.journeyTarget;
  const out = [];
  let n = 0;
  outer: for (let i = 0; i < vocals.length; i++) {
    for (let j = 0; j < insts.length; j++) {
      const v = vocals[i], x = insts[j];
      if (v === x || (v.id != null && v.id === x.id)) continue;
      if (++n > maxPairs) break outer;
      const r = scorePair(v, x, { instStem: opts.instStem, drift: opts.drift });
      if (!r.ok || r.score < minScore - EPS) continue;
      let rank = r.score;
      if (target) {
        const e = known(target.energy) && known(x.energy) ? clamp01(1 - Math.abs(x.energy - target.energy) / 0.35) : 0.5;
        const g = Array.isArray(target.genres) && target.genres.length
          ? (genreMatch(x.genres, target.genres) + genreMatch(v.genres, target.genres)) / 2 : 0.5;
        rank = 0.75 * r.score + 0.25 * (0.7 * e + 0.3 * g);
      }
      out.push({
        vocal: v, inst: x, score: r.score, rank: round(rank, 4), rate: r.rate, semitones: r.semitones, targetBpm: r.targetBpm,
        reasons: r.reasons, key: `${idOf(v, list.indexOf(v))}|${idOf(x, list.indexOf(x))}`,
      });
    }
  }
  out.sort((a, b) => b.rank - a.rank || b.score - a.score || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return out.slice(0, limit).map(({ key: _k, ...rest }) => rest);
}

