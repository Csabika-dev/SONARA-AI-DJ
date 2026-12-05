// Section labels (intro / verse / chorus / build / breakdown / drop / outro) on top of detectStructure.
//
// Heuristic by design, with an honest confidence per label:
//  - intro / outro / breakdown / drop come straight from detectStructure's boundaries (energy and bass);
//  - with the per-bar energy (computeBarEnergy) the main body is cut into phrases, neighbouring phrases that sound
//    alike are merged, and the bars of rising energy that end a breakdown become a "build";
//  - body parts are "chorus" when they are clearly louder than the rest of the body (or carry vocals while the
//    quieter parts do not), else "verse"; a loud part right after a breakdown is a "drop".
// Without vocal regions verse/chorus is a guess from energy alone, and the confidence says so (<= 0.4).
// Repetition (the same chorus coming back) is not detected: that would need per-section chroma, not stored today.

import { percentile, clamp, round } from './dsp.js';
import { vocalCoverage } from './vocals.js';

export const SECTION_LABELS = Object.freeze(['intro', 'verse', 'chorus', 'build', 'breakdown', 'drop', 'outro']);
const SIMILAR = 0.12;          // energy difference (0..1) below which neighbouring phrases are merged
const CHORUS_LIFT = 0.08;      // a body part this much louder than the body median is a chorus
const BUILD_RISE_DB = 3;       // a build rises at least this much
const MAX_LABELS = 512;
const EPS = 1e-3;

/**
 * @param {{introEnd?, outroStart?, drops?, breakdowns?, phraseBeats?, sections?}} structure  detectStructure output
 * @param {{ duration?: number, vocalRegions?: {start,end}[] | null,
 *           bars?: { E: ArrayLike<number>, origin: number, barLen: number, nBars: number, beatsPerBar?: number } }} opts
 * @returns {{start:number, end:number, label:string, confidence:number}[]}
 */
export function labelSections(structure, opts = {}) {
  const s = structure && typeof structure === 'object' ? structure : {};
  const secs = Array.isArray(s.sections) ? s.sections.filter((x) => Number.isFinite(x?.start) && x.end > x.start) : [];
  const duration = Number.isFinite(opts.duration) && opts.duration > 0 ? opts.duration : secs.length ? secs[secs.length - 1].end : 0;
  if (!(duration > 0)) return [];
  const vocals = Array.isArray(opts.vocalRegions) ? opts.vocalRegions : null;
  const bars = opts.bars && opts.bars.nBars > 0 && opts.bars.barLen > 0 ? opts.bars : null;
  const introEnd = num(s.introEnd, 0);
  const outroStart = num(s.outroStart, duration);
  const breakdowns = Array.isArray(s.breakdowns) ? s.breakdowns.filter((b) => b && b.end > b.start) : [];
  const drops = Array.isArray(s.drops) ? s.drops.filter(Number.isFinite) : [];

  // Energy 0..1 of a span: from the bars when available (same mapping as detectStructure), else the sections.
  let level;
  if (bars) {
    const E = Array.from(bars.E);
    const lo = percentile(E, 0.05), hi = Math.max(...E);
    level = (a, b) => {
      let sum = 0, n = 0;
      for (let i = 0; i < bars.nBars; i++) {
        const mid = bars.origin + (i + 0.5) * bars.barLen;
        if (mid >= a && mid < b) { sum += hi - lo > 1e-6 ? clamp((E[i] - lo) / (hi - lo)) : 0; n++; }
      }
      return n ? sum / n : spanEnergy(secs, a, b);
    };
  } else {
    level = (a, b) => spanEnergy(secs, a, b);
  }

  // 1. Coarse parts: the structural boundaries.
  const cuts = new Set([0, duration, introEnd, outroStart]);
  for (const b of breakdowns) { cuts.add(b.start); cuts.add(b.end); }
  for (const d of drops) cuts.add(d);
  for (const x of secs) { cuts.add(x.start); cuts.add(x.end); }
  const bounds = [...cuts].filter((c) => c >= 0 && c <= duration).sort((a, b) => a - b)
    .filter((c, i, arr) => i === 0 || c - arr[i - 1] > EPS);
  let parts = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const a = bounds[i], b = bounds[i + 1];
    if (b - a < 0.5) continue;
    parts.push({ start: a, end: b, kind: kindOf(a, b) });
  }

  function kindOf(a, b) {
    const mid = (a + b) / 2;
    if (introEnd > 0 && b <= introEnd + EPS) return 'intro';
    if (outroStart < duration && a >= outroStart - EPS) return 'outro';
    if (breakdowns.some((bd) => mid >= bd.start && mid < bd.end)) return 'breakdown';
    return 'body';
  }

  // 2. With bars: phrases inside the body, merged when alike; a build at the end of each breakdown.
  if (bars) {
    const phrase = Math.max(1, Math.round(num(s.phraseBeats, 32) / (bars.beatsPerBar || 4))) * bars.barLen;
    const split = [];
    for (const p of parts) {
      if (p.kind !== 'body' || p.end - p.start < 2 * phrase - EPS) { split.push(p); continue; }
      const grid = bars.origin + Math.ceil((p.start - bars.origin) / phrase - EPS) * phrase;
      let at = p.start;
      for (let c = grid; c < p.end - phrase / 2; c += phrase) {
        if (c - at >= phrase / 2) { split.push({ ...p, start: at, end: c }); at = c; }
      }
      split.push({ ...p, start: at, end: p.end });
    }
    parts = [];
    for (const p of split) {
      const last = parts[parts.length - 1];
      if (last && last.kind === 'body' && p.kind === 'body' && alike(last, p)) last.end = p.end;
      else parts.push({ ...p });
    }
    parts = parts.flatMap((p) => (p.kind === 'breakdown' ? withBuild(p) : [p]));
  }

  function alike(a, b) {
    if (Math.abs(level(a.start, a.end) - level(b.start, b.end)) >= SIMILAR) return false;
    if (!vocals) return true;
    const va = vocalCoverage(vocals, a.start, a.end) >= 0.5, vb = vocalCoverage(vocals, b.start, b.end) >= 0.5;
    return va === vb;
  }

  // The bars of a breakdown whose energy keeps rising up to its end (at least 3 bars and BUILD_RISE_DB).
  function withBuild(p) {
    const first = Math.ceil((p.start - bars.origin) / bars.barLen - EPS);
    const last = Math.floor((p.end - bars.origin) / bars.barLen + EPS) - 1;
    if (last - first < 3) return [p];
    let i = last;
    while (i - 1 >= first && bars.E[i - 1] < bars.E[i] - 0.25) i--;
    const rise = bars.E[last] - bars.E[i];
    // At least 3 rising bars, and rising before the last bar too: one loud last bar is the drop arriving early
    // (a bar that straddles the boundary), not a build.
    if (last - i + 1 < 3 || i === first || rise < BUILD_RISE_DB || bars.E[last - 1] - bars.E[i] < BUILD_RISE_DB / 2) return [p];
    const at = bars.origin + i * bars.barLen;
    return [{ ...p, end: at }, { start: at, end: p.end, kind: 'build', rise }];
  }

  // 3. Labels.
  const body = parts.filter((p) => p.kind === 'body');
  const bodyLevels = body.map((p) => level(p.start, p.end));
  const median = bodyLevels.length ? percentile(bodyLevels, 0.5) : 0;
  const vocalShare = (p) => (vocals ? vocalCoverage(vocals, p.start, p.end) : null);
  // Vocal data only informs the labels when some body part is actually sung: an instrumental (empty or near-empty
  // vocal regions) is labelled from energy alone, with the same capped confidence as without vocal data.
  const anyVocal = Boolean(vocals) && body.some((p) => vocalShare(p) >= 0.5);
  const anyVocalContrast = anyVocal && body.some((p) => vocalShare(p) < 0.2);
  const out = [];
  for (let i = 0; i < parts.length && out.length < MAX_LABELS; i++) {
    const p = parts[i];
    const prev = out[out.length - 1];
    let label, confidence;
    if (p.kind === 'intro' || p.kind === 'outro') {
      label = p.kind; confidence = 0.7;
    } else if (p.kind === 'breakdown') {
      label = 'breakdown'; confidence = 0.7;
    } else if (p.kind === 'build') {
      label = 'build'; confidence = round(clamp(0.4 + p.rise / 30, 0.4, 0.7), 3);
    } else {
      const e = level(p.start, p.end);
      const lift = e - median;
      const afterBreak = prev && (prev.label === 'breakdown' || prev.label === 'build');
      const atDrop = drops.some((d) => Math.abs(d - p.start) < 0.5);
      const v = vocalShare(p);
      if ((atDrop || afterBreak) && (v === null || v < 0.5) && lift > -SIMILAR) {
        label = 'drop'; confidence = atDrop ? 0.75 : 0.55;
      } else if (vocals && anyVocalContrast) {
        // Vocals vs no vocals in the body: sung loud parts are choruses, sung quieter parts verses; parts without
        // vocals between them are instrumental hooks (labelled by energy).
        label = lift >= CHORUS_LIFT || (v < 0.2 && lift > 0) ? 'chorus' : 'verse';
        confidence = round(clamp(0.45 + Math.abs(lift)), 3);
      } else if (anyVocal) {
        label = lift >= CHORUS_LIFT ? 'chorus' : 'verse';
        confidence = round(clamp(0.4 + Math.abs(lift), 0, 0.75), 3);
      } else {
        label = lift >= CHORUS_LIFT ? 'chorus' : 'verse';
        confidence = round(clamp(0.25 + Math.abs(lift), 0, 0.4), 3);
      }
    }
    if (prev && prev.label === label && Math.abs(prev.end - p.start) < EPS) {
      prev.end = round(p.end, 3);
      prev.confidence = Math.min(prev.confidence, confidence);
      continue;
    }
    out.push({ start: round(p.start, 3), end: round(p.end, 3), label, confidence });
  }
  return out;
}

function num(v, fallback) {
  return Number.isFinite(v) ? v : fallback;
}

/** Duration-weighted section energy over [a, b). */
function spanEnergy(secs, a, b) {
  let sum = 0, w = 0;
  for (const x of secs) {
    const lo = Math.max(a, x.start), hi = Math.min(b, x.end);
    if (hi > lo) { sum += (Number.isFinite(x.energy) ? x.energy : 0) * (hi - lo); w += hi - lo; }
  }
  return w ? sum / w : 0;
}
