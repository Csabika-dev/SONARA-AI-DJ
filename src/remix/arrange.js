// Remix Studio, phase 3: the arrangement of a single-track vocal remix (docs/REMIX.md §6). Pure and deterministic.
//
// The source is cut into phrases on its own grid (the analysis's first downbeat, bar length and phraseBeats, the
// phrase phase fitted to where its sections and vocals start). The remix is laid out on a NEW grid that starts with a
// downbeat at 0 s and keeps every boundary on a whole phrase:
//
//   intro (beat only, 16–32 bars; its last phrase is a build when the vocals open with the hook)
//   body  (the source's vocal phrases, one to one: the first phrase that holds any vocal up to the last one; a build
//          before the first hook, the hooks as drops, one breakdown where the vocals carry, the next phrase a drop)
//   extra (extended length only: two more instrumental drop phrases)
//   outro (beat only, 16–32 bars, the last half kick and hats: easy to mix out of)
//
// Vocals are never cut inside a vocal region: the body starts and ends on phrase boundaries outside every region, and
// a shorter version is only trimmed at a boundary no region crosses. The original drums are kept, blended, enhanced
// (only percussion added on top) or replaced, depending on the remix intensity and on whether the source already has
// a strong electronic beat.

import { beatSeconds } from './recipes.js';
import { STYLES, fitStyleTempo } from './beats.js';

export const ARRANGE_VERSION = 1;
export const LENGTHS = Object.freeze({
  short: Object.freeze({ introBars: 16, outroBars: 16, maxBodyBars: 64, extraPhrases: 0 }),
  standard: Object.freeze({ introBars: 32, outroBars: 32, maxBodyBars: 192, extraPhrases: 0 }),
  extended: Object.freeze({ introBars: 32, outroBars: 32, maxBodyBars: Infinity, extraPhrases: 2 }),
});
export const LENGTH_IDS = Object.freeze(Object.keys(LENGTHS));
export const DRUM_MODES = Object.freeze(['auto', 'keep', 'blend', 'enhance', 'replace']);
export const ROLES = Object.freeze(['intro', 'build', 'main', 'drop', 'breakdown', 'outro']);
const PERCUSSION = Object.freeze(['hat', 'openHat', 'perc', 'ride']);
const ALL_LANES = Object.freeze(['kick', 'clap', 'hat', 'openHat', 'perc', 'ride', 'tom']);
const ROLE_INTENSITY = Object.freeze({ intro: 0.75, build: 0.85, main: 0.8, drop: 1, breakdown: 0.5, outro: 0.75 });
const LEAD = 0.05; // s of room kept around the vocal regions at the clip edges
const LABEL_ENERGY = Object.freeze({ intro: 0.35, verse: 0.5, chorus: 0.8, build: 0.55, breakdown: 0.3, drop: 0.85, outro: 0.35 });

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, v));
const r6 = (v) => Math.round(v * 1e6) / 1e6;
const r3 = (v) => Math.round(v * 1000) / 1000;

function planError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * The source's bar / phrase grid. → { beat, meter, bar, downbeat0, nBars, phraseBars, phraseBeats, phase }
 * (seconds and bar indices on the SOURCE timeline; bar k starts at downbeat0 + k × bar).
 */
export function sourceGrid(analysis) {
  const beat = beatSeconds(analysis);
  if (!beat || !isNum(analysis?.duration)) throw planError('needs-analysis', 'A vocal remix needs the track’s beat grid: let SONARA analyse the track first');
  const meter = analysis.meter?.beats === 3 ? 3 : 4;
  const bar = beat * meter;
  const pb = analysis.structure?.phraseBeats;
  const want = (isNum(pb) && pb >= 4 ? pb : 32) / meter;
  const phraseBars = [4, 8, 16].reduce((best, n) => (Math.abs(n - want) < Math.abs(best - want) ? n : best), 8);
  const offset = isNum(analysis.beatOffset) ? analysis.beatOffset : 0;
  const downbeat0 = ((offset % bar) + bar) % bar;
  const nBars = Math.max(0, Math.floor((analysis.duration - downbeat0) / bar + 1e-6));
  // Phrase phase: the bar offset (0 … phraseBars-1) that puts the section and vocal starts closest to phrase starts.
  const anchors = [];
  for (const s of Array.isArray(analysis.sectionLabels) ? analysis.sectionLabels : []) if (s.start > 0.5) anchors.push([(s.start - downbeat0) / bar, 1]);
  for (const r of Array.isArray(analysis.vocalRegions) ? analysis.vocalRegions : []) anchors.push([Math.round((r.start - downbeat0) / bar), 0.5]);
  let phase = 0;
  let best = Infinity;
  for (let p = 0; p < phraseBars; p++) {
    let cost = 0;
    for (const [b, w] of anchors) {
      const d = (((b - p) % phraseBars) + phraseBars) % phraseBars;
      cost += w * Math.min(d, phraseBars - d);
    }
    if (cost < best - 1e-9) { best = cost; phase = p; }
  }
  return { beat, meter, bar, downbeat0, nBars, phraseBars, phraseBeats: phraseBars * meter, phase };
}

/** Does the source already carry a strong, steady electronic beat? (heuristic from the stored analysis) */
export function hasStrongBeat(analysis) {
  const a = analysis || {};
  if (a.meter?.beats === 3) return false;
  if (!(isNum(a.danceability) && a.danceability >= 0.6)) return false;
  if (isNum(a.bpmConfidence) && a.bpmConfidence < 0.6) return false;
  const bpm = isNum(a.bpm) ? a.bpm : beatSeconds(a) ? 60 / beatSeconds(a) : null;
  return Boolean(bpm) && [bpm, bpm * 2].some((b) => b >= 110 && b <= 140);
}

/** The drum mode for 'auto' (and a check that the chosen one is possible). */
export function resolveDrums(mode, { intensity = 0.6, strongBeat = false, replaceAllowed = true } = {}) {
  let m = DRUM_MODES.includes(mode) ? mode : 'auto';
  if (m === 'auto') m = strongBeat ? (intensity < 0.75 ? 'enhance' : 'blend') : intensity < 0.35 ? 'blend' : 'replace';
  if (m === 'replace' && !replaceAllowed) m = 'blend';
  return m;
}

const DRUM_LAYERS = Object.freeze({
  replace: { drums: 0, lanes: ALL_LANES },
  blend: { drums: 0.5, lanes: ALL_LANES },
  enhance: { drums: 1, lanes: PERCUSSION },
  keep: { drums: 1, lanes: ALL_LANES },
});

/** Seconds of overlap between [a, b) and the regions. */
function overlap(regions, a, b) {
  let s = 0;
  for (const r of regions) s += Math.max(0, Math.min(b, r.end) - Math.max(a, r.start));
  return s;
}

/** Does a region cross time t (start before it, end after it)? */
const crosses = (regions, t) => regions.some((r) => r.start < t && r.end > t);

/**
 * arrange({ analysis, style, intensity, energy, length, drums, fit?, replaceAllowed? }) → {
 *   version, meter, beatsPerBar, phraseBars, phraseBeats, stretch, bpm, fold, patternBpm, beat, bar, drums,
 *   introBars, outroBars, totalBars, duration,
 *   source: { downbeat0, bar, phase, fromBar, toBar, from, to },
 *   sections: [{ section: role, startBar, bars, layers: { vocals, drums, bass, other, beat }, beatIntensity, lanes,
 *                instrumental? }],
 *   clips: [{ stem, from, to, at }]   // from/to: source seconds; at: remix seconds
 * }
 * `analysis` is the source's stored analysis with vocalRegions (and, when known, sectionLabels and sections).
 * Throws Error with code 'needs-analysis' | 'no-vocals' | 'style-tempo'.
 */
export function arrange({ analysis, style, intensity = 0.6, energy = 0.6, beatIntensity = 0.7, length = 'standard', drums = 'auto', fit = null, replaceAllowed = true } = {}) {
  if (!STYLES[style]) throw planError('bad-request', 'Unknown style');
  const g = sourceGrid(analysis);
  const f = fit || fitStyleTempo(style, 60 / g.beat);
  if (!f.ok) throw planError('style-tempo', 'This style does not fit the track’s tempo: pick another style');
  const L = LENGTHS[length] || LENGTHS.standard;
  const P = g.phraseBars;
  const duration = analysis.duration;
  const regions = (Array.isArray(analysis.vocalRegions) ? analysis.vocalRegions : [])
    .filter((r) => isNum(r?.start) && isNum(r?.end) && r.end > r.start && r.start < duration)
    .map((r) => ({ start: Math.max(0, r.start), end: Math.min(duration, r.end) }))
    .sort((a, b) => a.start - b.start);
  if (!regions.length) throw planError('no-vocals', 'No vocals were found in this track: a vocal remix needs a track with vocals');

  // 1. Source phrases: [startBar, startBar + P) for startBar = phase + k·P, covering every vocal.
  const srcTime = (bar) => g.downbeat0 + bar * g.bar;
  const kOf = (t) => Math.floor(((t - g.downbeat0) / g.bar - g.phase) / P + 1e-9);
  // A pickup (anacrusis) up to one bar before a phrase start belongs to that phrase, and so does a tail up to one
  // bar after a phrase end: the vocal clip then starts a little before (or ends a little after) its phrase.
  const k0 = kOf(regions[0].start + g.bar);
  const k1 = Math.max(k0, kOf(regions[regions.length - 1].end - g.bar - 1e-6));
  const labels = Array.isArray(analysis.sectionLabels) ? analysis.sectionLabels : [];
  const secs = Array.isArray(analysis.structure?.sections) ? analysis.structure.sections : [];
  const phrases = [];
  for (let k = k0; k <= k1; k++) {
    const startBar = g.phase + k * P;
    const a = srcTime(startBar), b = srcTime(startBar + P);
    phrases.push({ k, startBar, a, b, vocal: overlap(regions, a, b), label: labelOf(labels, a, b), energy: energyOf(secs, labels, a, b) });
  }

  // 2. Trim (shorter versions) only at a boundary no vocal region crosses.
  const maxPhrases = Math.max(1, Math.floor(L.maxBodyBars / P));
  let n = phrases.length;
  if (n > maxPhrases) {
    const clean = [];
    for (let i = 1; i < phrases.length; i++) if (!crosses(regions, phrases[i].a)) clean.push(i);
    const within = clean.filter((i) => i <= maxPhrases);
    n = within.length ? within[within.length - 1] : clean.length ? clean[0] : phrases.length;
  }
  const body = phrases.slice(0, n);
  while (body.length > 1 && body[body.length - 1].vocal <= 0) body.pop(); // a trimmed body ends with its last vocal

  // 3. Roles of the body phrases.
  const roles = body.map(() => 'main');
  const vocalE = body.filter((p) => p.vocal > 0).map((p) => p.energy).sort((x, y) => x - y);
  const median = vocalE.length ? vocalE[Math.floor(vocalE.length / 2)] : 0.5;
  const isHook = (p) => p.label === 'chorus' || p.label === 'drop' || p.energy >= median + 0.08;
  let h = body.findIndex(isHook);
  if (h < 0) {
    h = 0;
    for (let i = 1; i < body.length; i++) if (body[i].energy > body[h].energy) h = i;
  }
  const lots = energy >= 0.35; // low energy: only the first hook run drops
  for (let i = h; i < body.length; i++) {
    if (isHook(body[i]) || i === h) roles[i] = 'drop';
    else if (!lots) break;
  }
  if (h >= 1) roles[h - 1] = 'build';
  // a breakdown where the vocals carry: a sung, non-hook phrase after the first drop (prefer one labelled breakdown,
  // then the quietest, then the one nearest the middle), followed by a drop
  const cands = [];
  for (let j = Math.max(1, h + 1); j < body.length - 1; j++) if (body[j].vocal > 0 && roles[j] === 'main' && roles[j + 1] !== 'build') cands.push(j);
  if (!cands.length) for (let j = 1; j < body.length - 1; j++) if (body[j].vocal > 0 && roles[j] === 'main' && j + 1 !== h - 1) cands.push(j);
  if (cands.length) {
    const mid = (body.length - 1) / 2;
    cands.sort((x, y) => (body[y].label === 'breakdown') - (body[x].label === 'breakdown') || body[x].energy - body[y].energy || Math.abs(x - mid) - Math.abs(y - mid) || x - y);
    const j = cands[0];
    roles[j] = 'breakdown';
    roles[j + 1] = 'drop';
  }
  if (energy >= 0.75) for (let i = h; i < body.length; i++) if (roles[i] === 'main' && body[i].energy > median) roles[i] = 'drop';
  // with some energy, every later drop that follows a verse gets a build too (its last phrase)
  if (energy >= 0.5) for (let i = h + 1; i < body.length; i++) if (roles[i] === 'drop' && roles[i - 1] === 'main' && i - 1 > h) roles[i - 1] = 'build';

  // 4. Layout on the remix grid.
  const mode = resolveDrums(drums, { intensity, strongBeat: hasStrongBeat(analysis), replaceAllowed });
  const dl = DRUM_LAYERS[mode];
  const roundBars = (bars) => Math.max(P, Math.round(bars / P) * P);
  let introBars = roundBars(L.introBars);
  const introBuild = roles[0] === 'drop';
  if (introBuild && introBars < 2 * P) introBars = 2 * P;
  const outroBars = roundBars(L.outroBars);
  const beatLevel = (role) => (role === 'intro' || role === 'outro' ? 1 : mode === 'keep' ? 0 : mode === 'blend' ? r3(0.5 + 0.4 * intensity) : mode === 'enhance' ? 0.8 : 1);
  const lanesFor = (role) => (role === 'intro' || role === 'outro' ? [...ALL_LANES] : role === 'build' ? [...new Set([...dl.lanes, 'clap'])] : [...dl.lanes]);
  const bi = (role) => r3(clamp(beatIntensity * ROLE_INTENSITY[role] * (0.75 + 0.5 * clamp(energy))));
  const sections = [];
  const push = (role, startBar, bars, layers, extra = {}) => sections.push({ section: role, startBar, bars, layers, beatIntensity: bi(role), lanes: lanesFor(role), ...extra });
  const beatOnly = (role) => ({ vocals: 0, drums: 0, bass: 0, other: 0, beat: beatLevel(role) });
  if (introBuild) {
    push('intro', 0, introBars - P, beatOnly('intro'));
    push('build', introBars - P, P, beatOnly('intro'));
  } else {
    push('intro', 0, introBars, beatOnly('intro'));
  }
  let bar = introBars;
  for (let i = 0; i < body.length; i++) {
    const role = roles[i];
    const layers = { vocals: 1, drums: dl.drums, bass: 1, other: 1, beat: beatLevel(role) };
    if (role === 'breakdown') Object.assign(layers, { drums: mode === 'keep' || mode === 'enhance' ? 0.3 : 0, bass: 0.35, beat: r3(beatLevel(role) * 0.6) });
    const last = sections[sections.length - 1];
    // consecutive phrases with the same role are one section
    if (last && last.section === role && !last.instrumental && last.startBar + last.bars === bar && sameLayers(last.layers, layers)) last.bars += P;
    else push(role, bar, P, layers);
    bar += P;
  }
  const bodyEnd = bar;
  let extraAt = null;
  if (L.extraPhrases > 0) {
    extraAt = bar;
    push('drop', bar, L.extraPhrases * P, { vocals: 0, drums: dl.drums, bass: 1, other: 1, beat: beatLevel('drop') }, { instrumental: true });
    bar += L.extraPhrases * P;
  }
  push('outro', bar, outroBars, beatOnly('outro'));
  const totalBars = bar + outroBars;

  // 5. Clips (source seconds → remix seconds). The remix bar is the source bar / stretch.
  const stretch = f.stretch;
  const outBar = g.bar / stretch;
  const clips = [];
  const fromBar = body[0].startBar;
  const toBar = body[body.length - 1].startBar + P;
  const span = (stem, from, to, at) => {
    let a = from, at2 = at;
    if (a < 0) { at2 += -a / stretch; a = 0; }
    const b = Math.min(duration, to);
    if (b - a > 0.01) clips.push({ stem, from: r6(a), to: r6(b), at: r6(at2) });
  };
  const used = (stem) => sections.some((s) => s.layers[stem] > 0);
  const bodyAt = introBars * outBar;
  for (const stem of ['drums', 'bass', 'other']) if (used(stem)) span(stem, srcTime(fromBar), srcTime(toBar), bodyAt);
  // The vocal clip covers every region it holds completely: a pickup before the first phrase starts in the intro's
  // last bar, a tail after the last phrase rings into the outro. A trimmed version ends at its (clean) cut.
  const trimmed = n < phrases.length;
  const inBody = regions.filter((r) => r.end <= srcTime(toBar) + g.bar + 1e-6 && (!trimmed || r.end <= srcTime(toBar) + 1e-6));
  const vFrom = Math.min(srcTime(fromBar), inBody[0].start - LEAD);
  const vTo = trimmed ? srcTime(toBar) : Math.max(srcTime(toBar), inBody[inBody.length - 1].end + LEAD);
  span('vocals', vFrom, vTo, bodyAt - (srcTime(fromBar) - vFrom) / stretch);
  if (extraAt !== null) {
    // the instrumental under the first hook, looped phrase by phrase
    const hookBar = body[h].startBar;
    for (let i = 0; i < L.extraPhrases; i++) {
      const src = hookBar + (i % Math.max(1, Math.min(2, body.length - h))) * P;
      for (const stem of ['drums', 'bass', 'other']) if (used(stem)) span(stem, srcTime(src), srcTime(src + P), (extraAt + i * P) * outBar);
    }
  }
  // beat and bar stay unrounded: every position on the remix timeline is computed from them
  return {
    version: ARRANGE_VERSION, meter: g.meter, beatsPerBar: g.meter, phraseBars: P, phraseBeats: g.phraseBeats,
    stretch, bpm: r6(60 / (g.beat / stretch)), fold: f.fold, patternBpm: f.patternBpm, feel: f.feel,
    beat: g.beat / stretch, bar: outBar, drums: mode, introBars, outroBars, totalBars, bodyFromBar: introBars, bodyToBar: bodyEnd,
    duration: r6(totalBars * outBar),
    source: { downbeat0: r6(g.downbeat0), bar: r6(g.bar), phase: g.phase, fromBar, toBar, from: r6(Math.max(0, srcTime(fromBar))), to: r6(Math.min(duration, srcTime(toBar))) },
    sections, clips,
  };
}

function sameLayers(a, b) {
  return ['vocals', 'drums', 'bass', 'other', 'beat'].every((k) => a[k] === b[k]);
}

function labelOf(labels, a, b) {
  let best = null, most = 0;
  for (const l of labels) {
    const o = Math.max(0, Math.min(b, l.end) - Math.max(a, l.start));
    if (o > most) { most = o; best = l.label; }
  }
  return best;
}

function energyOf(secs, labels, a, b) {
  let sum = 0, w = 0;
  for (const s of secs) {
    const o = Math.max(0, Math.min(b, s.end) - Math.max(a, s.start));
    if (o > 0 && isNum(s.energy)) { sum += s.energy * o; w += o; }
  }
  if (w > 0) return sum / w;
  const label = labelOf(labels, a, b);
  return label ? LABEL_ENERGY[label] ?? 0.5 : 0.5;
}
