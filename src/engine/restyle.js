// Restyle: play a normal song as techno, live (docs/ARCHITECTURE.md §5). Pure: what to play, not how it sounds.
//
// The song keeps its vocals and harmonies, is brought to techno speed (pitch kept) and loses its own low end; a drum
// machine and an off-beat bass in the song's key play on its beat grid (src/audio/drumMachine.js). Unlike Remix Studio
// this needs no separated stems and no rendering, so it works on any analysed song, YouTube Music included.
//
// "Played" time is how a sped-up track passes for the listener: everything divided by its rate. Transitions are planned
// there (both tracks look like ordinary techno tracks) and translated back with `toTrackTime`.

import { STYLES, generatePattern, hash32 } from '../remix/beats.js';
import { kitFor } from '../remix/kit.js';
import { parseCamelot } from './camelot.js';

/**
 * bpm: the range a song is brought into. Narrow enough that any two songs in it can be beat-matched (STRETCH_OK in
 * transitions.js), so every mix stays on the beat and the drums run through it. carve: the song's low cut (Hz) under the
 * drums.
 */
export const RESTYLES = Object.freeze({
  techno: Object.freeze({ bpm: Object.freeze([127, 134]), carve: 160 }),
});
export const RESTYLE_IDS = Object.freeze(Object.keys(RESTYLES));
const BEATS = 4;
const SURE_METER = 0.45; // swung 4/4 songs can look like a 3/4 with less confidence than this; waltzes have more
const LOOSE_MS = 90; // a band that wanders further than this off a constant beat: drums next to it always flam
const round = (x, d = 1e6) => Math.round(x * d) / d;

/**
 * How `track` becomes `style`: { ok: true, rate (playback), fold (drum beats per beat of the song: 1, 2 or 0.5), bpm }.
 * { ok: false, reason: 'analysis' | 'meter' | 'loose' } when there is no steady beat to play on: it then plays as it is.
 */
export function fitRestyle(track, style) {
  const s = RESTYLES[style];
  if (!s || !(track?.bpm > 0) || !track.structure || track.estimated) return { ok: false, reason: 'analysis', rate: 1 };
  if ((track.meter ?? 4) !== 4 && (track.meterConfidence ?? 1) >= SURE_METER) return { ok: false, reason: 'meter', rate: 1 };
  if (track.driftMs > LOOSE_MS) return { ok: false, reason: 'loose', rate: 1 };
  const [lo, hi] = s.bpm;
  let best = null;
  for (const fold of [1, 2, 0.5]) {
    const felt = track.bpm * fold;
    const rate = felt < lo ? lo / felt : felt > hi ? hi / felt : 1;
    // The song's own feel is worth a little extra stretch: half-time verses under fast drums sound lost.
    const cost = Math.abs(Math.log(rate)) + (fold === 1 ? 0 : 0.06);
    if (!best || cost < best.cost) best = { rate: round(rate), fold, cost };
  }
  return { ok: true, rate: best.rate, fold: best.fold, bpm: round(track.bpm * best.fold * best.rate, 1e3) };
}

/** The track with its beat grid counted in drum beats (still in track seconds): what the performer locks on to. */
export function onDrumGrid(track, fit) {
  if (!fit?.ok || fit.fold === 1) return track;
  const s = track.structure;
  return { ...track, bpm: track.bpm * fit.fold, structure: { ...s, ...(s.beatInterval > 0 ? { beatInterval: s.beatInterval / fit.fold } : {}) } };
}

/** The track as the listener hears it at the fitted rate (seconds, tempo and structure in played time). */
export function asPlayed(track, fit) {
  if (!fit?.ok) return track;
  const k = fit.rate, t = (x) => (Number.isFinite(x) ? x / k : x);
  const regions = (list) => (Array.isArray(list) ? list.map((r) => ({ ...r, start: t(r.start), end: t(r.end) })) : list);
  const s = onDrumGrid(track, fit).structure;
  return {
    ...track, bpm: fit.bpm, duration: t(track.duration),
    sectionLabels: regions(track.sectionLabels), vocalRegions: regions(track.vocalRegions),
    mix: track.mix && fit.fold === 1 ? { ...track.mix, origin: t(track.mix.origin), barLen: t(track.mix.barLen) } : null,
    structure: {
      ...s, beatOffset: t(s.beatOffset), introEnd: t(s.introEnd), outroStart: t(s.outroStart),
      ...(s.beatInterval > 0 ? { beatInterval: t(s.beatInterval) } : {}),
      drops: (s.drops ?? []).map(t), breakdowns: regions(s.breakdowns), sections: regions(s.sections),
    },
  };
}

/** A transition plan made with played tracks → the same plan in track seconds and real playback rates. */
export function toTrackTime(plan, rateA, rateB) {
  if (rateA === 1 && rateB === 1) return plan;
  return {
    ...plan, outStart: plan.outStart * rateA, inCue: plan.inCue * rateB, inRate: round((plan.inRate || 1) * rateB),
    settle: { ...(plan.settle ?? { after: 0, over: 0 }), rate: rateB },
  };
}

// ---------------------------------------------------------------------------------------------------------
// The arrangement: which bars get which drums

const BREAK_AFTER = 32;  // bars of kick after which the crowd needs a breath
const MAX_BREAK = 8;     // bars without a kick, at most

/** Runs of bars [{ from, bars, role: 'main'|'breakdown'|'build'|'drop' }] for a played track. */
export function arrangement(played) {
  const bar = (BEATS * 60) / played.bpm;
  const { beatOffset = 0, breakdowns = [] } = played.structure;
  const total = Math.max(1, Math.ceil((played.duration - beatOffset) / bar));
  const roles = new Array(total).fill('main');
  const at = (seconds) => Math.round((seconds - beatOffset) / bar);
  const pause = (from, to) => { // kick out on [from, to), tension at the end, the drop at `to`
    const build = Math.max(1, Math.min(4, (to - from) >> 1));
    for (let b = Math.max(0, from); b < Math.min(total, to); b++) roles[b] = b >= to - build ? 'build' : 'breakdown';
    for (let b = Math.max(0, to); b < Math.min(total, to + 8); b++) roles[b] = 'drop';
  };
  // The song's own quiet parts are the natural place for a break. Long ones get their kick back half-way.
  for (const r of breakdowns) {
    const to = at(r.end), from = Math.max(at(r.start), to - MAX_BREAK);
    if (to - from >= 2 && from >= 4 && to < total - 4) pause(from, to);
  }
  let kicks = 0;
  for (let b = 0; b < total - 12; b++) {
    kicks = roles[b] === 'breakdown' || roles[b] === 'build' ? 0 : kicks + 1;
    if (kicks >= BREAK_AFTER && (b + 1) % 8 === 4 && roles.slice(b + 1, b + 5).every((r) => r === 'main')) { pause(b + 1, b + 5); kicks = 0; }
  }
  const runs = [];
  for (let b = 0; b < total; b++) {
    const last = runs[runs.length - 1];
    if (last && last.role === roles[b] && last.bars < 16) last.bars++;
    else runs.push({ from: b, bars: 1, role: roles[b] });
  }
  return runs;
}

/** Hz of the key's root in the octave a club system plays best (about 41..78 Hz); null without a key. */
export function bassNote(camelot) {
  const k = parseCamelot(camelot);
  if (!k) return null;
  // Camelot 8B = C major; each step up is a fifth. The minor key of a number is three semitones lower.
  const pc = (((k.number - 8) * 7 + (k.letter === 'A' ? -3 : 0)) % 12 + 12) % 12;
  const hz = 32.703 * 2 ** (pc / 12);
  return hz < 41 ? hz * 2 : hz;
}

const BASS = [ // velocity per 16th of a beat; never on the kick
  [0, 0, 0.9, 0], [0, 0.5, 0.9, 0.6],
];

/**
 * The drum part for one song: bar(n, { steady }) → { role, hits: [{ step, offset, voice, velocity, pitch?, bars? }] }
 * with 16 steps a bar. The same song always gets the same part. `steady`: no breaks (a mix is going on).
 */
export function createGroove(played, { style = 'techno', intensity = 0.6 } = {}) {
  const seed = hash32(String(played.id ?? ''));
  const runs = arrangement(played);
  const hasBass = bassNote(played.key) !== null;
  const patterns = new Map();
  const level = { main: 0.62 + 0.25 * intensity, breakdown: 0.7, build: 0.8, drop: 0.8 + 0.2 * intensity };
  const pattern = (run, role) => {
    const key = `${run.from}|${role}`;
    if (!patterns.has(key)) {
      patterns.set(key, generatePattern({ style, bpm: played.bpm, bars: run.bars, intensity: level[role], seed, section: role, startBar: run.from }));
    }
    return patterns.get(key);
  };
  const after = { from: runs.at(-1).from + runs.at(-1).bars, bars: 16, role: 'main' };
  return {
    runs,
    bar(n, { steady = false } = {}) {
      const bar = Math.max(0, n);
      let i = runs.findIndex((r) => bar >= r.from && bar < r.from + r.bars);
      const run = i < 0 ? { ...after, from: after.from + Math.floor((bar - after.from) / 16) * 16 } : runs[i];
      if (i < 0) i = runs.length;
      const role = steady && (run.role === 'breakdown' || run.role === 'build') ? 'main' : run.role;
      const k = bar - run.from;
      const hits = pattern(run, role).hits.filter((h) => h.bar === k)
        .map((h) => ({ step: h.step, offset: h.offset, voice: h.lane, velocity: h.velocity, ...(h.pitch ? { pitch: h.pitch } : {}) }));
      const kicks = role === 'main' || role === 'drop';
      if (kicks && hasBass) {
        const line = BASS[role === 'drop' || Math.floor(bar / 8) % 2 ? 1 : 0];
        for (let step = 0; step < 16; step++) if (line[step % 4]) hits.push({ step, offset: 0, voice: 'bass', velocity: line[step % 4] });
      }
      if (role === 'drop' && k === 0 && runs[i - 1]?.role !== 'drop') hits.push({ step: 0, offset: 0, voice: 'crash', velocity: 0.8 });
      if (role === 'build' && k === 0) hits.push({ step: 0, offset: 0, voice: 'riser', velocity: 0.8, bars: run.bars });
      hits.sort((a, b) => a.step + a.offset - (b.step + b.offset));
      return { role, hits, progress: k / run.bars, bars: run.bars };
    },
  };
}

/** Sound recipes (src/remix/kit.js format) for a song's groove. */
export function grooveKit(played, style = 'techno') {
  const { voices } = kitFor(STYLES[style] ? style : 'techno');
  const hz = bassNote(played.key);
  if (hz) {
    voices.bass = {
      duration: 0.2, gainDb: -5, drive: 0.35,
      layers: [
        { osc: 'sine', freq: hz, attack: 0.004, decay: 0.09, level: 1 },
        { osc: 'triangle', freq: hz * 2, attack: 0.004, decay: 0.05, level: 0.35, filter: { type: 'lp', hz: 500, q: 0.7 } },
      ],
    };
  }
  return voices;
}
