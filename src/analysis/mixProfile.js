// What a DJ listens for before a mix, per bar: is there bass, is something melodic or sung going on, and does the
// music repeat (so it can be looped without anybody noticing)? Plus the kick/bass rhythm of the first and last part.
// Read by src/engine/performance.js.
//
// Everything is measured on the full mix. `tone` is harmonic content in the voice band: it covers vocals and lead
// melodies alike (separating those needs a vocal stem, see vocals.js) which is fine for mixing, since two of either
// at once clash.

import { percentile, powerDb, clamp, round } from './dsp.js';

export const PROFILE_BANDS = 12;
const SLOTS = 8;            // time slots per bar in a bar's fingerprint
const MAX_BARS = 2000;
const LOOP_BARS = 4;        // `repeat` compares a bar with the one this many bars earlier
const GROOVE_BARS = 16;     // bars at each end used for the rhythm patterns
const STEPS = 16;

/**
 * @param {object} f     computeFeatures(y, sr, { vocal: true, bands: PROFILE_BANDS })
 * @param {object} tempo detectTempo output
 * @param {object} bars  computeBarEnergy output
 * @returns {{origin, barLen, low: number[], tone: number[], repeat: number[], grooveIn: number[], grooveOut: number[]} | null}
 *   null without a usable beat grid. Arrays hold one value 0..1 per bar (grooves: one per 16th note)
 */
export function computeMixProfile(f, tempo, bars) {
  if (!bars?.gridded || bars.nBars < 8 || bars.nBars > MAX_BARS || !f.bandPower || !f.vocalPower) return null;
  const { nBars, origin, barLen } = bars;
  const bandsN = f.bandPower.length / f.frames;
  const width = SLOTS * bandsN;
  const prints = new Float32Array(nBars * width);
  const counts = new Uint16Array(nBars * SLOTS);
  const voice = new Float64Array(nBars), flat = new Float64Array(nBars), n = new Uint32Array(nBars);
  for (let t = 0; t < f.frames; t++) {
    const x = (f.frameTime(t) - origin) / barLen;
    const b = Math.floor(x);
    if (b < 0 || b >= nBars) continue;
    const slot = Math.min(SLOTS - 1, Math.floor((x - b) * SLOTS));
    counts[b * SLOTS + slot]++;
    for (let k = 0; k < bandsN; k++) prints[b * width + slot * bandsN + k] += f.bandPower[t * bandsN + k];
    voice[b] += f.vocalPower[t]; flat[b] += f.flatness[t]; n[b]++;
  }
  for (let b = 0; b < nBars; b++) {
    for (let s = 0; s < SLOTS; s++) {
      const c = counts[b * SLOTS + s] || 1;
      for (let k = 0; k < bandsN; k++) {
        const i = b * width + s * bandsN + k;
        prints[i] = Math.max(-70, powerDb(prints[i] / c));
      }
    }
  }

  const voiceDb = Array.from(voice, (v, b) => powerDb(n[b] ? v / n[b] : 0));
  const bodyVoice = percentile(voiceDb, 0.75);
  const bodyLow = percentile(Array.from(bars.L), 0.75);
  const unit = (v) => round(clamp(v), 2);
  return {
    origin: round(origin, 4),
    barLen: round(barLen, 6),
    low: Array.from(bars.L, (db) => unit(1 + (db - bodyLow) / 18)),
    tone: voiceDb.map((db, b) => unit((1 + (db - bodyVoice) / 18) * (1 - (n[b] ? flat[b] / n[b] : 1) / 0.35))),
    repeat: Array.from({ length: nBars }, (_, b) => (b < LOOP_BARS ? 0 : unit(similarity(prints, b, b - LOOP_BARS, width)))),
    grooveIn: groove(f, tempo, firstLoud(bars.L, bodyLow, 1), GROOVE_BARS, bars),
    grooveOut: groove(f, tempo, firstLoud(bars.L, bodyLow, -1), -GROOVE_BARS, bars),
  };
}

/** 1 = the two bars sound the same; 0 = unrelated (mean level difference over time slots and bands, 12 dB = 0). */
function similarity(prints, a, b, width) {
  let sum = 0;
  for (let i = 0; i < width; i++) sum += Math.min(24, Math.abs(prints[a * width + i] - prints[b * width + i]));
  return 1 - sum / width / 12;
}

function firstLoud(L, body, dir) {
  let b = dir > 0 ? 0 : L.length - 1;
  while (b >= 0 && b < L.length && L[b] < body - 8) b += dir;
  return clamp(b, 0, L.length - 1);
}

/** Kick/bass onsets folded onto one bar of 16ths, strongest = 1. */
function groove(f, tempo, from, count, { origin, barLen, nBars }) {
  const acc = new Float64Array(STEPS);
  const a = count > 0 ? from : Math.max(0, from + count + 1);
  const b = count > 0 ? Math.min(nBars, from + count) : from + 1;
  for (let t = 0; t < f.frames; t++) {
    const x = (f.frameTime(t) - origin) / barLen;
    if (x < a || x >= b) continue;
    acc[Math.round((x - Math.floor(x)) * STEPS) % STEPS] += f.lowFlux[t];
  }
  const max = Math.max(...acc);
  return Array.from(acc, (v) => round(max > 0 ? v / max : 0, 2));
}
