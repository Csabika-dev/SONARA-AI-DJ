// Track structure for DJ mixing: intro end, outro start, breakdowns, drops, phrase length and coarse sections.
//
// Energy is measured per bar on the beat grid (or per 2 s block without a reliable beat), in dB, both for the
// full band and for the low band (< 150 Hz: kick + bass). The "main body" level is the 75th percentile of bar
// energy. The intro ends where energy first reaches the body level (within 6 dB) and stays there; the outro
// starts where it leaves it for the last time. Breakdowns are sustained runs inside the body where the bass
// disappears (or overall energy drops); a drop is the bar where full energy and bass come back, snapped to the
// phrase grid when it is within a bar of a phrase boundary.

import { computeFeatures } from './features.js';
import { detectTempo } from './tempo.js';
import { percentile, powerDb, clamp, round } from './dsp.js';

const BODY_RANGE_DB = 6;       // within this of the body level counts as "main body"
const BREAK_LOW_DB = 10;       // bass this far below the body's bass = breakdown
const BREAK_FULL_DB = 8;       // or full-band energy this far below the body
const MIN_BREAK_S = 6;         // shorter dips are fills, not breakdowns
const FALLBACK_BLOCK_S = 2;

function median(arr) {
  if (!arr.length) return -Infinity;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/**
 * Per-bar energy on the beat grid (or per 2 s block without a reliable beat): the data detectStructure and
 * labelSections (sections.js) both build on.
 * → { gridded, barLen, origin, beatsPerBar, nBars, E: Float64Array dB, L: Float64Array low-band dB, duration }
 */
export function computeBarEnergy(features, tempo, duration) {
  const f = features;
  const gridded = tempo.confidence >= 0.2 && tempo.beatInterval > 0;
  // 3/4 only when the meter detector reported it (tempo.meter); everything else keeps the 4-beat bar.
  const beatsPerBar = tempo.meter === 3 ? 3 : 4;
  const barLen = gridded ? beatsPerBar * tempo.beatInterval : FALLBACK_BLOCK_S;
  const origin = gridded ? tempo.beatOffset - Math.ceil(tempo.beatOffset / barLen) * barLen : 0;
  const nBars = Math.max(0, Math.ceil((duration - origin) / barLen));
  const E = new Float64Array(nBars), L = new Float64Array(nBars);
  const pSum = new Float64Array(nBars), lSum = new Float64Array(nBars), cnt = new Uint32Array(nBars);
  for (let t = 0; t < f.frames; t++) {
    const b = Math.floor((f.frameTime(t) - origin) / barLen);
    if (b < 0 || b >= nBars) continue;
    pSum[b] += f.power[t]; lSum[b] += f.lowPower[t]; cnt[b]++;
  }
  for (let b = 0; b < nBars; b++) {
    E[b] = cnt[b] ? powerDb(pSum[b] / cnt[b]) : NaN;
    L[b] = cnt[b] ? powerDb(lSum[b] / cnt[b]) : NaN;
  }
  for (let b = 0; b < nBars; b++) {      // bars without frames (edges): borrow a neighbour
    if (Number.isNaN(E[b])) { const nb = b > 0 && !Number.isNaN(E[b - 1]) ? b - 1 : Math.min(nBars - 1, b + 1); E[b] = E[nb]; L[b] = L[nb]; }
    if (Number.isNaN(E[b])) { E[b] = -100; L[b] = -100; }
  }
  return { gridded, barLen, origin, beatsPerBar, nBars, E, L, duration };
}

/**
 * @param {Float32Array} samples
 * @param {number} sampleRate
 * @param {{features?, tempo?, bars?}} opts  precomputed features (computeFeatures), tempo (detectTempo) and bar
 *   energy (computeBarEnergy)
 * @returns {{introEnd, outroStart, drops, breakdowns, phraseBeats, sections}}
 */
export function detectStructure(samples, sampleRate, opts = {}) {
  const f = opts.features || computeFeatures(samples, sampleRate);
  const tempo = opts.tempo || detectTempo(samples, sampleRate, { features: f });
  const duration = samples.length / sampleRate;
  const steady = tempo.confidence >= 0.5;
  const triple = tempo.meter === 3;
  // Phrases are 8 bars (32 beats in 4/4, 24 in 3/4); 4 bars when the tempo is uncertain.
  const phraseBeats = (steady ? 8 : 4) * (triple ? 3 : 4);
  const { gridded, barLen, origin, nBars, E, L } = opts.bars || computeBarEnergy(f, tempo, duration);

  const empty = {
    introEnd: 0, outroStart: round(duration, 3), drops: [], breakdowns: [], phraseBeats,
    sections: duration >= 0.5 ? [{ start: 0, end: round(duration, 3), energy: 0 }] : [],
  };

  if (nBars < 4) return empty;
  const barStart = (b) => clamp(origin + b * barLen, 0, duration);
  const barEnd = (b) => clamp(origin + (b + 1) * barLen, 0, duration);

  const body = percentile(E, 0.75);
  if (body <= -99) return empty; // silence
  const thr = body - BODY_RANGE_DB;
  const win = (i, j) => Array.from(E.subarray(Math.max(0, i), Math.min(nBars, j)));

  // Intro end: first bar at body level whose next 4 bars are (mostly) at body level too.
  let first = 0;
  while (first < nBars && !(E[first] >= thr && median(win(first, first + 4)) >= thr)) first++;
  // Outro start: after the last bar at body level whose previous 4 bars are at body level.
  let last = nBars - 1;
  while (last >= 0 && !(E[last] >= thr && median(win(last - 3, last + 1)) >= thr)) last--;
  if (first >= nBars || last < first) return empty;
  const introEnd = first === 0 ? 0 : barStart(first);
  const outroStart = last === nBars - 1 ? duration : barEnd(last);

  // Breakdowns: runs of "low" bars inside the body (1-bar gaps tolerated).
  const bodyLow = percentile(Array.from(L.subarray(first, last + 1)), 0.75);
  const isLow = (b) => L[b] < bodyLow - BREAK_LOW_DB || E[b] < body - BREAK_FULL_DB;
  const minBars = Math.max(2, Math.ceil(MIN_BREAK_S / barLen));
  const breakdowns = [], drops = [];
  const phraseLen = phraseBeats * tempo.beatInterval;
  for (let b = first + 1; b < last; b++) {
    if (!isLow(b)) continue;
    let e = b;
    while (e + 1 < last && (isLow(e + 1) || (e + 2 < last && isLow(e + 2)))) e++;
    if (e - b + 1 >= minBars) {
      let start = barStart(b), end = barEnd(e);
      // Drop: energy and bass come back right after the breakdown.
      // A breakdown that ends mid-bar leaves one mixed bar (part breakdown, part body) that is neither clearly
      // low nor clearly back; then the drop is the next bar. (Neither e+1 nor e+2 is low, or the run would
      // have been extended.)
      const isBack = (a) => a <= last && median(win(a, a + 2)) >= body - BODY_RANGE_DB / 1.5 && L[a] >= bodyLow - BREAK_LOW_DB / 2;
      const after = isBack(e + 1) ? e + 1 : isBack(e + 2) ? e + 2 : -1;
      if (after >= 0) {
        let drop = barStart(after);
        if (gridded) {
          const k = Math.round((drop - tempo.beatOffset) / phraseLen);
          const snapped = tempo.beatOffset + k * phraseLen;
          if (Math.abs(snapped - drop) <= barLen * 1.01 && snapped > start && snapped < duration) drop = snapped;
        }
        end = drop;
        drops.push(round(drop, 3));
      }
      breakdowns.push({ start: round(start, 3), end: round(end, 3) });
    }
    b = e;
  }

  // Sections: split at the structural boundaries, energy = mean bar level mapped to 0..1.
  const lo = percentile(E, 0.05), hi = Math.max(...E);
  const level = (db) => (hi - lo > 1e-6 ? clamp((db - lo) / (hi - lo)) : 0);
  const cuts = [0, introEnd, outroStart, duration];
  for (const bd of breakdowns) cuts.push(bd.start, bd.end);
  const bounds = [...new Set(cuts.map((c) => round(clamp(c, 0, duration), 3)))].sort((a, b) => a - b);
  const sections = [];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const s = bounds[i], e = bounds[i + 1];
    if (e - s < 0.5) continue;
    let sum = 0, n = 0;
    for (let b = 0; b < nBars; b++) {
      const mid = origin + (b + 0.5) * barLen;
      if (mid >= s && mid < e) { sum += level(E[b]); n++; }
    }
    sections.push({ start: s, end: e, energy: round(n ? sum / n : 0, 3) });
  }

  return {
    introEnd: round(introEnd, 3), outroStart: round(outroStart, 3), drops, breakdowns, phraseBeats, sections,
  };
}
