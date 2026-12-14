// Transition decisions: which mixing technique to use between two tracks, and the exact, phrase-aligned
// automation plan (gains, EQ, filters, echo) the performer executes. See ARCHITECTURE §5.
//
// Timing conventions:
//   - Track A (outgoing) plays at its own tempo, so real seconds during the overlap follow A's beat grid.
//   - A phrase is 32 beats (structure.phraseBeats when given), counted from structure.beatOffset (first downbeat).
//   - Event ramps follow Web Audio semantics: 'linear'/'exp' arrive at `value` at time t, starting from the previous
//     event of the same deck+param, so every ramp below is preceded by an explicit anchor ('set').

import { bpmDiff, matchRate } from './tempo.js';
import { harmonicScore, harmonicLabel } from './camelot.js';
import { genreMatch } from './selector.js';
import { hasLowClash } from './fxAutomation.js';
import { planPerformance } from './performance.js';

export const STYLES = ['blend', 'bassSwap', 'filter', 'echoOut', 'cut', 'crossfade'];

const LABELS = {
  blend: 'Smooth blend', bassSwap: 'Bass swap', filter: 'Filter sweep', echoOut: 'Echo out', cut: 'Cut on the drop', crossfade: 'Crossfade',
};

const KILL = -40;         // dB: an EQ band at −40 dB is effectively off
const STRETCH_OK = 0.06;  // tempo gap we beatmatch over (ARCHITECTURE §5)
const TEMPO_JUMP = 0.12;  // beyond this, don't even try to overlap beats
const END_MARGIN_BEATS = 1;
const UNSTRUCTURED_TAIL = 8; // seconds left after the transition when we don't know the outro (CONTRACTS §1)

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const round3 = (x) => Math.round(x * 1000) / 1000;
const known = (x) => Number.isFinite(x);

// ---------------------------------------------------------------------------------------------------------
// Beat / phrase grid

/** True when a track has measured (not estimated) tempo and structure. */
export function isAnalysed(track) {
  return Boolean(track && track.structure && track.bpm > 0 && !track.estimated);
}

/** Seconds per beat at the track's own tempo (0.5 s, i.e. 120 BPM, when unknown). */
export function beatLength(track) {
  const bi = track?.structure?.beatInterval;
  if (bi > 0) return bi;
  return track?.bpm > 0 ? 60 / track.bpm : 0.5;
}

/** { beat, offset, phrase } in seconds; phrase = 32 beats unless the analysis found otherwise. */
export function phraseGrid(track) {
  const beat = beatLength(track);
  const offset = Math.max(0, track?.structure?.beatOffset ?? 0);
  const pb = track?.structure?.phraseBeats;
  const phraseBeats = pb >= 4 && pb <= 128 ? pb : 32;
  return { beat, offset, phrase: phraseBeats * beat, phraseBeats };
}

/** Grid point at or before (`floor`) / at or after (`ceil`) time t, for a grid `offset + k * step`. */
export function snap(t, offset, step, mode = 'floor') {
  const k = (t - offset) / step;
  const n = mode === 'ceil' ? Math.ceil(k - 1e-9) : mode === 'round' ? Math.round(k) : Math.floor(k + 1e-9);
  return offset + n * step;
}

function trackDuration(track) {
  return track?.duration > 0 ? track.duration : 240;
}

function firstDrop(track) {
  const drops = track?.structure?.drops;
  return Array.isArray(drops) ? drops.filter(known).sort((a, b) => a - b)[0] : undefined;
}

/** Does B have a drop early enough that cutting straight into it still feels like the start of a track? */
function dropNearStart(track) {
  const d = firstDrop(track);
  if (d === undefined) return false;
  const { beat, offset } = phraseGrid(track);
  return d <= offset + 128 * beat && d <= trackDuration(track) * 0.35;
}

// ---------------------------------------------------------------------------------------------------------
// Style choice

/** Pick a mixing technique from both tracks' tempo, key, energy, genre and structure (ARCHITECTURE §5). */
export function chooseStyle(a, b, { capabilities = {}, intensity = 0.5, energyDelta } = {}) {
  if (!capabilities.eq) return { style: 'crossfade', reason: 'Only volume can be controlled here, so an equal-power crossfade' };

  const diff = bpmDiff(a?.bpm, b?.bpm);
  const pct = diff === null ? '' : ` (${Math.round(diff * 100)} % apart)`;
  const dE = known(energyDelta) ? energyDelta : (b?.energy ?? 0.5) - (a?.energy ?? 0.5);
  const analysed = isAnalysed(a) && isAnalysed(b);
  const stretch = capabilities.tempo ? STRETCH_OK : 0.01; // without tempo control only near-identical tempos blend
  const genreGap = a?.genres?.length && b?.genres?.length && genreMatch(a.genres, b.genres) <= 0.1;

  if (analysed && (a.energy ?? 0) >= 0.7 && intensity >= 0.5 && dE > -0.1 && dropNearStart(b)) {
    return { style: 'cut', reason: 'High energy and the next track drops right away: cut straight into the drop' };
  }
  if (diff !== null && diff > TEMPO_JUMP) return { style: 'echoOut', reason: `Tempo jump too big to mix${pct}` };
  if (dE <= -0.2) return { style: 'echoOut', reason: 'Energy drops: let the track echo out and start fresh' };
  if (genreGap && (diff === null || diff > stretch)) return { style: 'echoOut', reason: 'Genre change: clean echo out' };

  if (analysed && diff !== null && diff <= stretch) {
    const harm = harmonicScore(a.key, b.key);
    if (harm >= 0.6) return { style: 'blend', reason: `Tempos match${pct} and keys fit (${harmonicLabel(a.key, b.key).toLowerCase()})` };
    return { style: 'bassSwap', reason: 'Tempos match but keys clash: short overlap with a hard bass swap' };
  }
  if (Math.abs(dE) <= 0.25 && (diff === null || diff <= TEMPO_JUMP)) {
    return { style: 'filter', reason: diff !== null && diff > stretch ? `Tempos too far apart to stretch${pct}: filter sweep` : 'Similar energy: filter sweep' };
  }
  return { style: 'echoOut', reason: 'Big change in feel: echo out' };
}

// ---------------------------------------------------------------------------------------------------------
// Plans

const ev = (t, deck, param, value, ramp = 'set') => ({ t: round3(t), deck, param, value, ramp });

// At equal times: start the incoming deck first, stop the outgoing deck last; otherwise keep insertion order.
const PRIORITY = { play: 0, stop: 2 };
function sortEvents(events) {
  return events
    .map((e, i) => ({ e, i }))
    .sort((x, y) => x.e.t - y.e.t || (PRIORITY[x.e.param] ?? 1) - (PRIORITY[y.e.param] ?? 1) || x.i - y.i)
    .map((x) => x.e);
}

/** Long phrase-aligned blend: B enters with its bass killed, bass lines swap at the half-phrase, A fades. */
function blendEvents(beat, beats) {
  const T = beat * beats;
  const swap = T / 2;
  return [
    ev(0, 'in', 'play', 1),
    ev(0, 'in', 'gain', 0), ev(0, 'in', 'eqLow', KILL), ev(0, 'in', 'eqMid', -6), ev(0, 'in', 'eqHigh', -12),
    ev(T / 4, 'in', 'gain', 1, 'linear'),
    ev(swap, 'in', 'eqMid', 0, 'linear'), ev(swap, 'in', 'eqHigh', 0, 'linear'),
    ev(T / 4, 'out', 'eqMid', 0), ev(swap, 'out', 'eqMid', -6, 'linear'),
    // Bass swap: A's bass leaves over the beat before the swap point, B's arrives over the beat after it.
    ev(swap - beat, 'out', 'eqLow', 0), ev(swap, 'out', 'eqLow', KILL, 'linear'),
    ev(swap, 'in', 'eqLow', KILL), ev(swap + beat, 'in', 'eqLow', 0, 'linear'),
    ev(swap, 'out', 'eqHigh', 0), ev(T - 4 * beat, 'out', 'eqHigh', -10, 'linear'),
    ev((3 * T) / 4, 'out', 'gain', 1), ev(T, 'out', 'gain', 0, 'linear'),
    ev(T, 'out', 'stop', 0),
  ];
}

/** Short overlap, mids lowered on both decks, hard bass swap on the downbeat at the half-way point. */
function bassSwapEvents(beat, beats) {
  const T = beat * beats;
  const swap = T / 2;
  return [
    ev(0, 'in', 'play', 1),
    ev(0, 'in', 'gain', 0), ev(0, 'in', 'eqLow', KILL), ev(0, 'in', 'eqMid', -10),
    ev(T / 4, 'in', 'gain', 1, 'linear'),
    ev(0, 'out', 'eqMid', 0), ev(T / 4, 'out', 'eqMid', -10, 'linear'),
    ev(swap, 'out', 'eqLow', KILL), ev(swap, 'in', 'eqLow', 0),
    ev(swap, 'in', 'eqMid', -10), ev(swap + T / 4, 'in', 'eqMid', 0, 'linear'),
    ev(swap, 'out', 'gain', 1), ev(T, 'out', 'gain', 0, 'linear'),
    ev(T, 'out', 'stop', 0),
  ];
}

/** High-pass sweep out on A while B rises out of a low-pass; lows handed over half-way. */
function filterEvents(beat, beats) {
  const T = beat * beats;
  const half = T / 2;
  return [
    ev(0, 'in', 'play', 1),
    ev(0, 'in', 'gain', 0), ev(0, 'in', 'lpf', 250), ev(0, 'in', 'eqLow', KILL),
    ev(half, 'in', 'gain', 1, 'linear'),
    ev(T, 'in', 'lpf', 20000, 'exp'),
    ev(0, 'out', 'hpf', 20), ev(T, 'out', 'hpf', 1500, 'exp'),
    ev(half, 'out', 'eqLow', KILL), ev(half, 'in', 'eqLow', 0),
    ev(half, 'out', 'gain', 1), ev(T, 'out', 'gain', 0, 'linear'),
    ev(T, 'out', 'stop', 0),
  ];
}

/** A's last beat goes into the echo, A's fader closes on the downbeat where B starts; the tail rings out. */
function echoOutEvents(beat, tailBeats) {
  const land = beat;
  const end = land + tailBeats * beat;
  return [
    ev(0, 'out', 'echo', 0.7),
    ev(0, 'out', 'gain', 1), ev(land, 'out', 'gain', 0, 'linear'),
    ev(0, 'out', 'eqLow', 0), ev(land, 'out', 'eqLow', KILL, 'linear'),
    ev(land, 'in', 'play', 1), ev(land, 'in', 'gain', 1),
    ev(land, 'out', 'echo', 0.7), ev(end, 'out', 'echo', 0, 'linear'),
    ev(end, 'out', 'stop', 0),
  ];
}

/** Hard cut on the phrase boundary into B's drop, with a one-bar master bass punch. */
function cutEvents(beat, intensity) {
  const bar = 4 * beat;
  const punch = round3(1.5 + 1.5 * clamp(intensity, 0, 1));
  return [
    ev(0, 'in', 'play', 1), ev(0, 'in', 'gain', 1),
    ev(0, 'out', 'gain', 0),
    ev(0, 'master', 'bassPunch', punch), ev(bar, 'master', 'bassPunch', 0, 'linear'),
    ev(bar, 'out', 'stop', 0),
  ];
}

/** Equal-power volume crossfade (gainIn² + gainOut² = 1 at every breakpoint). */
function crossfadeEvents(seconds, steps = 12) {
  const events = [ev(0, 'in', 'play', 1), ev(0, 'in', 'gain', 0), ev(0, 'out', 'gain', 1)];
  for (let i = 1; i <= steps; i++) {
    const x = i / steps;
    events.push(ev(seconds * x, 'in', 'gain', round3(Math.sin((x * Math.PI) / 2)), 'linear'));
    events.push(ev(seconds * x, 'out', 'gain', round3(Math.cos((x * Math.PI) / 2)), 'linear'));
  }
  events.push(ev(seconds, 'out', 'stop', 0));
  return events;
}

/** Crossfade length (8–14 s) from A's outro length (measured or estimated). */
function crossfadeSeconds(a, quick) {
  if (quick) return 4;
  const dur = trackDuration(a);
  const outro = a?.structure?.outroStart > 0 && a.structure.outroStart < dur ? dur - a.structure.outroStart : dur * 0.06;
  return clamp(outro, 8, 14);
}

/** Overlap length in beats per style (quick = skip / recovery). */
function overlapBeats(style, quick) {
  const table = { blend: [32, 16], bassSwap: [16, 8], filter: [8, 4], echoOut: [4, 2], cut: [4, 4] };
  return table[style][quick ? 1 : 0];
}

/**
 * Where in A the transition starts. With structure: the phrase boundary nearest A's outro start that leaves room
 * for the whole transition (falling back to a bar line for very short tracks). Without: duration − length − 8 s.
 * With `earliest` (skip / recovery): the first bar line at or after it.
 * `lead` = seconds between outStart and the phrase boundary the transition lands on (echoOut lands one beat in).
 */
function placeOutStart(a, length, { earliest, lead = 0 } = {}) {
  const dur = trackDuration(a);
  const { beat, offset, phrase } = phraseGrid(a);
  const bar = 4 * beat;
  if (known(earliest)) {
    const land = a?.bpm > 0 ? snap(earliest + lead, offset, bar, 'ceil') : earliest + lead;
    return Math.max(0, land - lead);
  }
  if (!isAnalysed(a)) return Math.max(0, dur - length - UNSTRUCTURED_TAIL);

  const s = a.structure;
  const latest = dur - length - END_MARGIN_BEATS * beat + lead;          // latest landing point
  const minimum = Math.max(offset, s.introEnd > 0 ? s.introEnd : 0, lead); // don't mix out during A's intro
  const desired = s.outroStart > minimum && s.outroStart < dur ? s.outroStart : dur - length - UNSTRUCTURED_TAIL + lead;

  let land = snap(desired, offset, phrase, 'round');
  while (land > latest && land - phrase >= minimum) land -= phrase;
  if (land > latest || land < minimum) {
    land = snap(Math.max(minimum, latest), offset, bar, 'floor'); // short track: settle for a bar line
  }
  return Math.max(0, land - lead);
}

/** Where B starts: its first downbeat, or (cut) its first drop snapped to the beat grid. */
function inCueFor(b, style) {
  const { beat, offset } = phraseGrid(b);
  if (style === 'cut') {
    const d = firstDrop(b);
    if (d !== undefined && b?.bpm > 0) return round3(Math.max(0, snap(d, offset, beat, 'round')));
  }
  return isAnalysed(b) ? round3(offset) : 0;
}

// Only the beatmatched styles stretch B; a filter sweep is for tempos too far apart to stretch (ARCHITECTURE §5).
function inRateFor(a, b, style, capabilities) {
  if (!capabilities.tempo || (style !== 'blend' && style !== 'bassSwap')) return 1;
  if (bpmDiff(a?.bpm, b?.bpm) === null) return 1;
  return round3(matchRate(a.bpm, b.bpm));
}

function eventsFor(style, beat, { quick, intensity, crossfadeLen }) {
  switch (style) {
    case 'blend': return blendEvents(beat, overlapBeats(style, quick));
    case 'bassSwap': return bassSwapEvents(beat, overlapBeats(style, quick));
    case 'filter': return filterEvents(beat, overlapBeats(style, quick));
    case 'echoOut': return echoOutEvents(beat, overlapBeats(style, quick));
    case 'cut': return cutEvents(beat, intensity);
    default: return crossfadeEvents(crossfadeLen);
  }
}

/**
 * Full transition plan from A (outgoing) to B (incoming). Options beyond the contract:
 *   earliest – A's current position: start on the next bar line instead of the planned phrase (skip / recovery)
 *   quick    – shorter overlaps (skip / recovery)
 *   perform  – { memory, seed }: improvise the transition (performance.js) when both tracks are analysed and the
 *              player has EQ and effects. The recipes in this file stay the fallback.
 */
export function planTransition(a, b, { style, capabilities = {}, intensity = 0.5, earliest, quick = false, perform } = {}) {
  if (perform && !style && !quick && isAnalysed(a) && isAnalysed(b)) {
    const performed = planPerformance(a, b, { capabilities, intensity, earliest, ...perform });
    if (performed) return { label: LABELS[performed.style], ...performed };
  }
  const caps = { tempo: Boolean(capabilities.tempo), eq: Boolean(capabilities.eq), fx: Boolean(capabilities.fx) };
  let chosen = style && STYLES.includes(style) ? { style, reason: 'Requested' } : chooseStyle(a, b, { capabilities: caps, intensity });
  if (!caps.eq && chosen.style !== 'crossfade') chosen = { style: 'crossfade', reason: 'Only volume can be controlled here' };

  const beat = beatLength(a);
  const crossfadeLen = crossfadeSeconds(a, quick);
  let events = sortEvents(eventsFor(chosen.style, beat, { quick, intensity, crossfadeLen }));
  // Runtime guard for the bass invariant; never expected to trigger, but a clash would sound awful.
  if ((chosen.style === 'blend' || chosen.style === 'bassSwap') && hasLowClash(events)) {
    chosen = { style: 'echoOut', reason: 'Fallback: bass overlap detected' };
    events = sortEvents(eventsFor('echoOut', beat, { quick }));
  }

  const length = events[events.length - 1].t;
  const lead = chosen.style === 'echoOut' ? beat : 0;
  const inRate = inRateFor(a, b, chosen.style, caps);
  const duration = round3(length - (events.find((e) => e.deck === 'in' && e.param === 'play')?.t ?? 0));
  return {
    style: chosen.style,
    label: LABELS[chosen.style],
    reason: chosen.reason,
    outStart: round3(placeOutStart(a, length, { earliest, lead })),
    inCue: inCueFor(b, chosen.style),
    duration,
    beat,
    echoTime: round3(beat * 0.75),
    inRate,
    settle: { rate: 1, after: round3(length), over: inRate === 1 ? 0 : round3(clamp(Math.abs(1 - inRate) * 250, 2, 16)) },
    events,
  };
}

/** Immediate start of B with A already silent (A ended early or failed): no overlap. */
export function planInstantStart(b, { inCue = 0, reason = 'Previous track ended' } = {}) {
  return {
    style: 'cut', label: 'Cut', reason, outStart: 0, inCue, duration: 0, inRate: 1,
    settle: { rate: 1, after: 0, over: 0 },
    events: [ev(0, 'in', 'play', 1), ev(0, 'in', 'gain', 1), ev(0, 'out', 'stop', 0)],
  };
}

const PHRASES = {
  blend: (t) => `Smooth blend into ${t}`,
  bassSwap: (t) => `Bass swap into ${t}`,
  filter: (t) => `Filter sweep into ${t}`,
  echoOut: (t) => `Echo out, then ${t}`,
  cut: (t) => `Straight cut into ${t}`,
  crossfade: (t) => `Crossfade into ${t}`,
};

/** Plain sentence for the UI, e.g. "Smooth blend into Strobe". */
export function describeTransition(plan, b) {
  const title = b?.title || 'the next track';
  return (PHRASES[plan?.style] || ((t) => `Mixing into ${t}`))(title);
}
