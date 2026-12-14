// Plans a transition as a performance: a sequence of small decisions on the beat grid instead of one fixed recipe.
//
//   1. listen   – assessPair(): what both tracks do around the mix (repetition, melody/vocals, bass rhythm, where the
//                 next track's energy arrives, where the current one runs out)
//   2. decide   – one move per slot, weighted by what was heard, the energy wanted and what was done lately:
//                   entry     how the next track comes in        (blend, percussion, filter, chops, drop)
//                   setup     what happens to the current one    (ride, outro loop, beat juggle, thinning out)
//                   tension   the last beats before the handover (none, loop roll, riser, bass gap)
//                   handover  who owns the bass                  (hard swap, rolling swap, bass trade)
//                   exit      how the current track leaves       (fade, echo, reverb, sweep, cut, chops, stutter)
//   3. write    – every move writes automation in beats onto shared lanes (Score), which refuses conflicting moves
//
// The result is an ordinary TransitionPlan (transitions.js) with extra fields the performers use: `beat`, `echoTime`,
// `moves`, `hold` (the current track is being looped: it may end underneath) and `bailout` (see bailoutFor).
// Returns null when the material does not allow it; planTransition then uses its standard recipes.

import { bpmDiff, matchRate } from './tempo.js';
import { harmonicScore } from './camelot.js';
import { hasLowClash } from './fxAutomation.js';

const KILL = -40;
const STRETCH_OK = 0.06;
const MAX_LOOP_S = 11.5; // the looper holds 12 s (src/audio/looper.js)
const EDIT = 0.02;       // beats a "hard" change takes (~10 ms): no clicks
const NEUTRAL = { gain: 1, eqLow: 0, eqMid: 0, eqHigh: 0, hpf: 20, lpf: 20000, echo: 0, reverb: 0, loop: 0, bassPunch: 0 };

const clamp = (x, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x));
const round3 = (x) => Math.round(x * 1000) / 1000;
const round6 = (x) => Math.round(x * 1e6) / 1e6;
const mean = (list) => (list.length ? list.reduce((s, v) => s + v, 0) / list.length : null);

// ---------------------------------------------------------------------------------------------------------
// Listening

const gridOf = (track) => ({
  beat: track.structure.beatInterval > 0 ? track.structure.beatInterval : 60 / track.bpm,
  offset: Math.max(0, track.structure.beatOffset ?? 0),
});

/** Mean of a per-bar profile field (analysis/mixProfile.js) over [from, to) seconds, or null when not measured. */
export function profileMean(track, field, from, to) {
  const m = track?.mix;
  if (!m || !Array.isArray(m[field]) || !(m.barLen > 0) || !(to > from)) return null;
  const a = Math.max(0, Math.round((from - m.origin) / m.barLen));
  const b = Math.min(m[field].length, Math.max(a + 1, Math.round((to - m.origin) / m.barLen)));
  return mean(m[field].slice(a, b));
}

/** 0..1: how much is sung or played as a melody there. Measured vocals win; unknown = 0.5. */
function melodyOf(track, from, to) {
  if (Array.isArray(track.vocalRegions) && to > from) {
    const sung = track.vocalRegions.reduce((s, r) => s + Math.max(0, Math.min(to, r.end) - Math.max(from, r.start)), 0);
    return clamp(sung / (to - from));
  }
  return profileMean(track, 'tone', from, to) ?? 0.5;
}

/** 0..1: do the kick and bass rhythms lock together (1) or stumble over each other (0)? Unknown = 0.6. */
function grooveFit(a, b) {
  const x = a.mix?.grooveOut, y = b.mix?.grooveIn;
  if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length || !x.length) return 0.6;
  const mx = mean(x), my = mean(y);
  let xy = 0, xx = 0, yy = 0;
  for (let i = 0; i < x.length; i++) {
    const p = x[i] - mx, q = y[i] - my;
    xy += p * q; xx += p * p; yy += q * q;
  }
  return xx > 0 && yy > 0 ? clamp((1 + xy / Math.sqrt(xx * yy)) / 2) : 0.6;
}

/** Where the next track's energy arrives: its first early drop or the end of its intro, in whole bars from its start. */
function arrivalOf(b, preferDrop) {
  const { beat, offset } = gridOf(b);
  const latest = b.duration * 0.35;
  const bars = (t) => (t > offset && t <= latest ? Math.round((t - offset) / beat / 4) * 4 : 0);
  const dropBeats = bars(Math.min(...(b.structure.drops || []).filter((d) => d > offset), Infinity));
  const introBeats = bars(b.structure.introEnd);
  // A drop further in than 64 beats would cost the listener a whole verse: the intro decides then.
  const isDrop = dropBeats >= 8 && dropBeats <= 64 && (preferDrop || introBeats < 8);
  return { beats: isDrop ? dropBeats : introBeats, isDrop };
}

/**
 * Where A can be looped: the end of its last phrases (4 bars, one or two further back) that repeats best, as
 * { at, repeat }. A closing chord or a held last note doesn't repeat, so the loop moves back before it.
 */
function loopSpot(a, { beat, offset }, bodyEnd) {
  const phrase = 16 * beat;
  const last = offset + Math.floor((Math.min(bodyEnd, a.duration - beat) - offset) / phrase + 1e-9) * phrase;
  let best = { at: last, repeat: profileMean(a, 'repeat', last - phrase, last) ?? 0.5 };
  for (const at of [last - phrase, last - 2 * phrase]) {
    const repeat = at - phrase > offset ? profileMean(a, 'repeat', at - phrase, at) : null;
    if (repeat !== null && repeat > best.repeat + 0.15) best = { at, repeat }; // earlier only when clearly better
  }
  return best;
}

/** Everything the decisions below are based on. */
export function assessPair(a, b, { intensity = 0.5, tempo = true } = {}) {
  const ga = gridOf(a), gb = gridOf(b);
  const bodyEnd = a.structure.outroStart > 0 ? Math.min(a.structure.outroStart, a.duration) : a.duration;
  const dE = (b.energy ?? 0.5) - (a.energy ?? 0.5);
  const goal = dE > 0.08 ? 'up' : dE < -0.12 ? 'down' : 'hold';
  const diff = bpmDiff(a.bpm, b.bpm);
  const arrival = arrivalOf(b, goal === 'up' || intensity >= 0.6);
  const loop = loopSpot(a, ga, bodyEnd);
  const introEnd = gb.offset + clamp(arrival.beats, 8, 32) * gb.beat;
  return {
    ga, gb, bodyEnd, goal, intensity, arrival,
    matched: diff !== null && diff <= (tempo ? STRETCH_OK : 0.01),
    harmony: harmonicScore(a.key, b.key),
    groove: grooveFit(a, b),
    repeat: loop.repeat, loopAt: loop.at, // can the end of A be looped, and where?
    melodyOut: melodyOf(a, bodyEnd - 16 * ga.beat, Math.min(a.duration, bodyEnd + 8 * ga.beat)),
    melodyIn: melodyOf(b, gb.offset, introEnd),
    outroBeats: Math.max(0, (a.duration - bodyEnd) / ga.beat),
  };
}

// ---------------------------------------------------------------------------------------------------------
// Writing: automation lanes in beats

class Conflict extends Error {}

class Score {
  #lanes = new Map();
  events = [];

  constructor(beat) { this.beat = beat; }

  #lane(deck, param) {
    const key = `${deck}:${param}`;
    if (!this.#lanes.has(key)) this.#lanes.set(key, { t: 0, value: NEUTRAL[param] });
    return this.#lanes.get(key);
  }

  #push(t, deck, param, value, ramp) {
    const exact = param === 'loop' ? round6(value) : round3(value); // a loop must be a whole number of beats long
    this.events.push({ t: round3(t * this.beat), deck, param, value: exact, ramp });
  }

  /** Jump to `value` at beat t. */
  set(t, deck, param, value) {
    const lane = this.#lane(deck, param);
    if (t < lane.t - 1e-6) throw new Conflict(`${deck}.${param} is busy until beat ${lane.t}`);
    this.#push(t, deck, param, value, 'set');
    Object.assign(lane, { t, value });
  }

  /** Move to `value` between beats t0 and t1. */
  ramp(t0, t1, deck, param, value, curve = 'linear') {
    const lane = this.#lane(deck, param);
    this.set(t0, deck, param, lane.value);
    this.#push(t1, deck, param, value, curve);
    Object.assign(lane, { t: t1, value });
  }

  /** A hard change that has landed exactly on beat t. */
  snap(t, deck, param, value) { this.ramp(Math.max(this.#lane(deck, param).t, t - EDIT), t, deck, param, value); }

  action(t, deck, param) { this.#push(t, deck, param, param === 'play' ? 1 : 0, 'set'); }
}

// ---------------------------------------------------------------------------------------------------------
// Moves. `s` = Score; m = { E entry beat, H handover beat, T end beat, L loop start, x assessment, entry, loop(beats) → s }.
// `weight` gets { x, pre (overlap beats), entry }. Flags:
//   flash  how much the move draws attention to itself (each transition has a budget for that)
//   loops  needs the beat looper (reverb: a reverb send)       plain  bread and butter: may come back sooner
//   ends   the current track has nothing left after it         after  works as the exit right on the handover

const ENTRY = {
  blend: {
    text: 'blends in the next track',
    weight: ({ x }) => 1 + (x.melodyIn < 0.5 ? 0.6 : 0) + (x.harmony >= 0.6 ? 0.4 : -0.5),
    write(s, { E, H }) {
      const q = (H - E) / 4;
      s.set(E, 'in', 'eqMid', -8);
      s.set(E, 'in', 'eqHigh', -12);
      s.ramp(E, E + q, 'in', 'gain', 0.9);
      s.ramp(E + q, H - q, 'in', 'eqHigh', 0);
      s.ramp(E + 2 * q, H, 'in', 'eqMid', 0);
      s.ramp(H - q, H, 'in', 'gain', 1);
    },
  },
  percussion: {
    text: 'layers the next track’s percussion on top',
    weight: ({ x }) => 1 + (x.melodyIn > 0.5 || x.harmony < 0.6 ? 0.9 : 0) + x.groove * 0.4,
    write(s, { E, H }) {
      const q = (H - E) / 4;
      s.set(E, 'in', 'hpf', 3500);
      s.set(E, 'in', 'eqMid', -14);
      s.ramp(E, E + q, 'in', 'gain', 1);
      s.ramp(H - 2 * q, H - EDIT, 'in', 'hpf', 220, 'exp');
      s.snap(H, 'in', 'hpf', 20);
      s.ramp(H - q, H, 'in', 'eqMid', 0);
    },
  },
  filter: {
    text: 'opens a filter on the next track',
    weight: ({ x }) => 0.8 + (x.goal === 'up' ? 0.5 : 0) + (x.harmony >= 0.6 ? 0.3 : -0.3),
    write(s, { E, H }) {
      const half = E + (H - E) / 2;
      s.set(E, 'in', 'lpf', 320);
      s.ramp(E, half, 'in', 'gain', 0.9);
      s.ramp(E, H, 'in', 'lpf', 20000, 'exp');
      s.ramp(half, H, 'in', 'gain', 1);
    },
  },
  chops: {
    text: 'cuts the next track in on the off-beats',
    flash: 1,
    weight: ({ x }) => (x.intensity >= 0.45 ? 0.6 + x.groove * 0.5 : 0) + (x.harmony < 0.5 ? -0.3 : 0),
    write(s, { E, H }) {
      s.set(E, 'in', 'hpf', 250);
      for (let b = H - 8; b < H - 2; b += 2) { // answers on beats 2 and 4, louder towards the handover
        s.snap(b + 1, 'in', 'gain', b < H - 4 ? 0.8 : 0.95);
        s.snap(b + 2, 'in', 'gain', 0);
      }
      s.snap(H - 1, 'in', 'gain', 1);
      s.snap(H, 'in', 'hpf', 20);
    },
  },
  drop: {
    text: 'lands straight on the next track',
    atHandover: true,
    weight: ({ x }) => (x.arrival.beats < 8 || x.arrival.isDrop ? 0.5 : 0) + (x.goal === 'up' ? 0.5 : -0.2)
      + (x.melodyIn > 0.6 && x.melodyOut > 0.6 ? 0.9 : 0) + (x.harmony < 0.5 ? 0.5 : 0),
    write(s, { H }) { s.set(H, 'in', 'gain', 1); },
  },
};

const SETUP = {
  ride: { text: '', plain: true, weight: ({ x }) => 0.8 + (x.outroBeats >= 16 ? 0.6 : 0), write() {} },
  thin: {
    text: 'thins out the current track',
    plain: true,
    weight: ({ x }) => 0.9 + (x.melodyOut > 0.5 ? 0.5 : 0),
    write(s, { E, H }) {
      s.ramp(E, H, 'out', 'eqMid', -7);
      s.ramp(E + (H - E) / 2, H, 'out', 'eqHigh', -5);
    },
  },
  // The loop closes in towards the handover: 16 → 8 → 4 beats. The track itself may run out underneath.
  outroLoop: {
    text: 'loops the last phrase, tighter and tighter',
    loops: true,
    flash: 0.5,
    weight: ({ x }) => (x.repeat < 0.45 ? 0 : 0.5 + 2.4 * clamp((x.repeat - 0.45) / 0.3) + (x.outroBeats < 12 ? 0.5 : 0)
      - (x.melodyOut > 0.75 && x.repeat < 0.6 ? 0.8 : 0)),
    write(s, { L, H, x, loop, loopBeats }) {
      const span = H - L;
      s.set(L, 'out', 'loop', loop(loopBeats));
      if (span >= 16 && loopBeats > 8) s.set(H - 8, 'out', 'loop', loop(8));
      if (span >= 16 && x.intensity >= 0.35) s.set(H - 4, 'out', 'loop', loop(4));
      s.ramp(L, H, 'out', 'eqMid', -5);
      s.ramp(L, H - 4, 'out', 'hpf', 90, 'exp');
    },
  },
  juggle: {
    text: 'juggles the beat',
    loops: true,
    flash: 1,
    weight: ({ x }) => (x.intensity >= 0.5 ? 0.9 - x.melodyOut * 0.7 : 0),
    write(s, { H, loop }) {
      for (let b = H - 8; b < H - 4; b += 2) { // 1 1 3 3: every other beat is the previous one again
        s.set(b + 1, 'out', 'loop', loop(1));
        s.set(b + 2, 'out', 'loop', 0);
      }
    },
  },
};

const TENSION = {
  none: { text: '', plain: true, weight: ({ x }) => 1.1 + (x.intensity < 0.4 ? 1 : 0), write() {} },
  roll: {
    text: 'loop roll',
    loops: true,
    flash: 1,
    ends: true,
    weight: ({ x }) => (x.intensity >= 0.4 ? 0.7 + (x.goal === 'up' ? 0.6 : 0) + x.intensity * 0.4 : 0),
    write(s, { H, loop }) {
      s.set(H - 4, 'out', 'loop', loop(1));
      s.set(H - 2, 'out', 'loop', loop(0.5));
      s.set(H - 1, 'out', 'loop', loop(0.25));
      s.ramp(H - 4, H - EDIT, 'out', 'hpf', 700, 'exp');
      s.ramp(H - 4, H - EDIT, 'out', 'eqLow', -14);
    },
  },
  riser: {
    text: 'sweeps the current track up and away',
    flash: 0.5,
    ends: true,
    weight: ({ x }) => 0.6 + (x.goal === 'up' ? 0.5 : 0),
    write(s, { H, hasReverb }) {
      s.ramp(H - 8, H - EDIT, 'out', 'hpf', 900, 'exp');
      if (hasReverb) s.ramp(H - 8, H - 1, 'out', 'reverb', 0.35);
      s.ramp(H - 8, H - EDIT, 'out', 'eqLow', -12);
    },
  },
  gap: {
    text: 'pulls the bass out just before',
    flash: 0.5,
    weight: ({ x }) => 0.5 + (x.intensity >= 0.5 ? 0.5 : 0) + (x.arrival.isDrop ? 0.5 : 0),
    // Four beats of it, or two when little else is sounding: a breath before the drop, not a hole in the music.
    write(s, { H, L, entry }) { s.snap(H - (L !== null || ['percussion', 'chops', 'drop'].includes(entry) ? 2 : 4), 'out', 'eqLow', KILL); },
  },
};

const HANDOVER = {
  swap: {
    text: 'bass swap on the one',
    plain: true,
    weight: ({ x }) => 1 + (1 - x.groove) + (x.intensity >= 0.5 ? 0.4 : 0),
    write(s, { H }) {
      s.snap(H, 'out', 'eqLow', KILL);
      s.ramp(H, H + EDIT, 'in', 'eqLow', 0);
    },
  },
  rolling: {
    text: 'rolls one bass line into the other',
    plain: true,
    weight: ({ x }) => 0.5 + x.groove * 0.8 + (x.intensity < 0.5 ? 0.5 : 0),
    write(s, { H }) {
      s.ramp(H - 2, H, 'out', 'eqLow', KILL);
      s.ramp(H, H + 2, 'in', 'eqLow', 0);
    },
  },
  // Two bars of the new bass line, back to the old one, then for good: the two tracks answer each other.
  trade: {
    text: 'trades the bass lines back and forth',
    flash: 1,
    weight: ({ x, pre, entry }) => (pre >= 32 && entry !== 'chops' && x.groove >= 0.45 ? 0.6 + x.groove * 0.5 : 0),
    write(s, { H }) {
      for (const [t, up, down] of [[H - 16, 'in', 'out'], [H - 8, 'out', 'in'], [H, 'in', 'out']]) {
        s.snap(t, down, 'eqLow', KILL);
        s.ramp(t, t + EDIT, up, 'eqLow', 0);
      }
    },
  },
};

const EXIT = {
  fade: {
    text: 'fades it out',
    plain: true,
    beats: 12,
    weight: ({ x }) => 0.9 + (x.goal === 'down' ? 0.4 : 0) + (x.harmony >= 0.6 ? 0.2 : -0.3),
    write(s, { H, T }) {
      s.ramp(H, T, 'out', 'eqHigh', -12);
      s.ramp(H + 2, T, 'out', 'gain', 0);
    },
  },
  echo: {
    text: 'throws it into the echo',
    beats: 8,
    after: true,
    weight: () => 1.1,
    write(s, { H, T, cut }) {
      const at = cut ? H : T - 4;
      s.snap(at - 1, 'out', 'echo', 0.75);
      if (!cut) s.ramp(H, at - EDIT, 'out', 'gain', 0.75);
      s.snap(at, 'out', 'gain', 0);
    },
  },
  reverb: {
    text: 'leaves it ringing in reverb',
    reverb: true,
    beats: 8,
    after: true,
    weight: ({ x }) => 0.8 + (x.goal !== 'up' ? 0.5 : 0) + (x.melodyOut > 0.5 ? 0.3 : 0),
    write(s, { H, T, cut }) {
      const at = cut ? H : T - 4;
      s.ramp(cut ? H - 1 : H, at - EDIT, 'out', 'reverb', 0.9);
      if (!cut) s.ramp(H, at - EDIT, 'out', 'gain', 0.7);
      s.snap(at, 'out', 'gain', 0);
    },
  },
  sweep: {
    text: 'filters it away',
    beats: 8,
    weight: ({ x }) => 0.9 + (x.melodyOut > 0.5 ? 0.3 : 0),
    write(s, { H, T }) {
      s.ramp(H, T, 'out', 'hpf', 3200, 'exp');
      s.ramp(H + (T - H) / 2, T, 'out', 'gain', 0);
    },
  },
  cut: {
    text: 'cuts it dead',
    beats: 2,
    after: true,
    weight: ({ x }) => (x.intensity >= 0.5 ? 0.6 : 0.1) + (x.goal === 'up' ? 0.4 : 0),
    write(s, { H }) { s.snap(H, 'out', 'gain', 0); },
  },
  chops: {
    text: 'chops it up on the way out',
    beats: 8,
    flash: 1,
    weight: ({ x }) => (x.intensity >= 0.5 ? 0.6 + x.groove * 0.3 : 0),
    write(s, { H }) { // ever shorter hits between the new track's kicks
      [[0, 1.5], [2.5, 3.5], [4.5, 5], [5.5, 6], [6.5, 7]].forEach(([on, off], i) => {
        if (on > 0) s.snap(H + on, 'out', 'gain', 0.9 - i * 0.08);
        s.snap(H + off, 'out', 'gain', 0);
      });
      s.ramp(H, H + 7, 'out', 'hpf', 900, 'exp');
    },
  },
  stutter: {
    text: 'stutters it out',
    loops: true,
    beats: 8,
    flash: 1,
    weight: ({ x }) => (x.intensity >= 0.45 ? 0.8 - x.melodyOut * 0.3 : 0),
    write(s, { H, loop }) {
      s.set(H + 2, 'out', 'loop', loop(1));
      s.set(H + 4, 'out', 'loop', loop(0.5));
      s.set(H + 6, 'out', 'loop', loop(0.25));
      s.ramp(H, H + 8, 'out', 'hpf', 1800, 'exp');
      s.ramp(H + 4, H + 8, 'out', 'gain', 0);
    },
  },
};

const SLOTS = { entry: ENTRY, setup: SETUP, tension: TENSION, handover: HANDOVER, exit: EXIT };
export const MOVES = Object.freeze(Object.fromEntries(Object.entries(SLOTS).map(([slot, moves]) => [slot, Object.keys(moves)])));

// ---------------------------------------------------------------------------------------------------------
// Deciding

/** Small deterministic generator: the same pair at the same point of a set is always planned the same way. */
function seeded(text) {
  let h = 2166136261;
  for (const c of String(text)) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TIRED_PLAIN = [0.55, 0.75, 0.9];
const TIRED = [0.08, 0.3, 0.5, 0.65, 0.8, 0.9];

/** How much a move is held back for having been used in the last transitions (newest first in `memory`). */
function freshness(slot, name, def, memory) {
  const tired = def.plain ? TIRED_PLAIN : TIRED;
  return memory.reduce((f, past, i) => (past?.[slot] === name ? f * (tired[i] ?? 1) : f), 1);
}

function choose(slot, ctx, allowed) {
  const options = Object.entries(SLOTS[slot])
    .filter(([name, def]) => (!def.loops || ctx.canLoop) && (!def.reverb || ctx.hasReverb) && (def.flash ?? 0) <= ctx.budget && allowed(def, name))
    .map(([name, def]) => ({ name, def, w: Math.max(0, def.weight(ctx)) ** 1.6 * freshness(slot, name, def, ctx.memory)
      * ctx.liking(slot, name) * (ctx.big ? 1 + 1.5 * (def.flash ?? 0) : 1) }))
    .filter((o) => o.w > 0);
  if (!options.length) throw new Conflict(`no ${slot} move fits`);
  let r = ctx.random() * options.reduce((s, o) => s + o.w, 0);
  const pick = options.find((o) => (r -= o.w) <= 0) ?? options[options.length - 1];
  ctx.budget -= pick.def.flash ?? 0;
  return pick.name;
}

const flashBudget = (intensity) => (intensity < 0.35 ? 0.5 : intensity < 0.65 ? 1.5 : 2.5);
/** How much a past transition (its `moves`) drew attention to itself. */
export const flashOf = (moves) => Object.entries(moves ?? {}).reduce((sum, [slot, name]) => sum + (SLOTS[slot]?.[name]?.flash ?? 0), 0);

/**
 * A night has a shape: smooth mixes while it warms up, nothing spent right before the peak, then the big moments, and
 * never two of those in a row. → { intensity, budget, big } for this transition.
 */
function occasion(intensity, moment, memory) {
  if (!moment) return { intensity, budget: flashBudget(intensity), big: false };
  const level = clamp(intensity + (clamp(moment.level) - 0.5) * 0.6);
  let budget = flashBudget(level);
  if (moment.phase === 'before') return { intensity: level, budget: Math.min(budget, 0.5), big: false };
  const big = level >= 0.5 && (moment.phase === 'peak' || moment.phase === 'steady') && !memory.slice(0, 3).some((past) => flashOf(past) >= BIG);
  if (big) budget = Math.max(budget, 3);
  else if (flashOf(memory[0]) >= BIG) budget = Math.min(budget, 1);
  return { intensity: level, budget, big };
}
const BIG = 2;

/** Beats between the entry and the handover. */
function overlapLength(x, random) {
  const room = x.arrival.beats;
  if (room >= 8) { // the next track has an intro: use as much of it as the moment asks for
    const bothSing = x.melodyIn > 0.6 && x.melodyOut > 0.6;
    const want = bothSing ? 8 : x.goal === 'up' && x.intensity >= 0.6 ? 16 : x.intensity < 0.4 || random() < 0.5 ? 32 : 16;
    return [32, 16, 8].find((n) => n <= want && n <= room);
  }
  // It starts at full strength: overlap only what stays hidden behind EQ and filters.
  return x.harmony >= 0.6 && x.melodyIn < 0.6 ? 16 : 8;
}

/** Matched tempos: both tracks play together, the bass changes hands on beat H. */
function compose(a, b, x, opts, random) {
  const { beat } = x.ga;
  const pre = overlapLength(x, random);
  const ctx = { ...opts, x, random, pre };
  const picked = {};

  picked.entry = choose('entry', ctx, () => true);
  ctx.entry = picked.entry;
  const late = Boolean(ENTRY[picked.entry].atHandover); // nothing overlaps: the run-up belongs to the current track
  const H = late ? Math.min(16, pre) : pre;
  const E = late ? H : 0;

  picked.setup = choose('setup', ctx, (def, name) => !(late && name === 'thin'));
  const looped = picked.setup === 'outroLoop';
  picked.tension = choose('tension', ctx, (def, name) => !(looped && (name === 'riser' || H < 16) && name !== 'none' && name !== 'gap')
    && !(picked.setup === 'juggle' && def.loops));
  const ends = Boolean(TENSION[picked.tension].ends);
  picked.handover = choose('handover', ctx, (def, name) => name === 'swap' || !(late || ends || looped || picked.tension === 'gap')
    || (name === 'rolling' && looped && !ends && !late && picked.tension !== 'gap'));
  picked.exit = choose('exit', ctx, (def) => (ends || late ? Boolean(def.after) : true));

  const cut = ends || late || picked.exit === 'cut';
  const T = H + (picked.exit === 'cut' ? 2 : cut ? 4 : EXIT[picked.exit].beats);
  const L = looped ? Math.max(0, H - 16) : null;
  const loopBeats = [16, 8, 4].find((n) => n <= Math.max(4, H / 2) && n * beat <= MAX_LOOP_S);
  const outStart = placeOut(a, x, { H, T, L, earliest: opts.earliest });
  if (outStart === null) throw new Conflict('no room for this shape');

  // The next track is cued so that its energy arrives exactly on the handover.
  const lead = H - E;
  const arrival = Math.max(lead, x.arrival.beats);
  const inCue = round3(x.gb.offset + (arrival - lead) * x.gb.beat);

  const s = new Score(beat);
  const m = { E, H, T, L, x, cut, hasReverb: opts.hasReverb, loopBeats, entry: picked.entry, loop: (beats) => beats * beat };
  s.action(E, 'in', 'play');
  s.set(E, 'in', 'gain', 0);
  s.set(E, 'in', 'eqLow', KILL);
  for (const [slot, name] of Object.entries(picked)) SLOTS[slot][name].write(s, m);
  if (x.goal === 'up' || x.arrival.isDrop) {
    s.set(H, 'master', 'bassPunch', 1 + 1.5 * clamp(x.intensity));
    s.ramp(H, H + 4, 'master', 'bassPunch', 0);
  }
  s.action(Math.max(T, H + (x.goal === 'up' || x.arrival.isDrop ? 4 : 0)), 'out', 'stop');
  if (hasLowClash(s.events)) throw new Conflict('two bass lines at once');
  return { picked, s, m, outStart, inCue };
}

/** Tempos that can't be matched: the current track performs its own ending, the next one starts on the beat it leaves. */
function composeSolo(a, b, x, opts, random) {
  const { beat } = x.ga;
  const ctx = { ...opts, x, random, pre: 8 };
  const H = 8;
  const picked = { entry: 'solo', setup: 'ride', handover: 'solo' };
  picked.tension = choose('tension', ctx, () => true);
  picked.exit = choose('exit', ctx, (def, name) => Boolean(def.after) && !(name === 'cut' && x.goal !== 'up'));
  const T = H + (x.goal === 'down' ? 8 : 6);
  const outStart = placeOut(a, x, { H, T: H, L: null, earliest: opts.earliest });
  if (outStart === null) throw new Conflict('no room for this shape');

  const s = new Score(beat);
  const m = { E: H, H, T, L: null, x, cut: true, hasReverb: opts.hasReverb, entry: 'drop', loop: (beats) => beats * beat };
  TENSION[picked.tension].write(s, m);
  EXIT[picked.exit].write(s, m);
  s.action(H, 'in', 'play');
  s.set(H, 'in', 'gain', 1);
  if (x.goal === 'down') {
    s.set(H, 'in', 'lpf', 900);
    s.ramp(H, T, 'in', 'lpf', 20000, 'exp');
  }
  s.action(T, 'out', 'stop');
  // Energy wanted: skip a long intro but keep two bars of run-up. Otherwise let the track tell its story.
  const skip = x.goal === 'up' || x.intensity >= 0.6 ? Math.max(0, x.arrival.beats - 8) : 0;
  return { picked, s, m, outStart, inCue: round3(x.gb.offset + skip * x.gb.beat) };
}

/** Seconds into A where beat 0 lies, or null. The handover belongs where A's body ends, on a phrase boundary. */
function placeOut(a, x, { H, T, L, earliest = 0 }) {
  const { beat, offset } = x.ga;
  const phraseBeats = a.structure.phraseBeats >= 8 && a.structure.phraseBeats <= 64 ? a.structure.phraseBeats : 32;
  const from = Math.max(offset, a.structure.introEnd || 0, earliest);
  const end = a.duration - beat;
  // Looping: the loop closes where the body ends, and the mix may go on for longer than the track itself.
  const looped = L !== null;
  // Nobody in a hurry and a real outro to work with: mix over the outro. Otherwise hand over where the body ends.
  const relaxed = !looped && x.goal !== 'up' && x.intensity < 0.6 && x.outroBeats >= T;
  const lead = (looped ? L : H) * beat;
  const last = looped ? end : end - (T - H) * beat;
  const shift = relaxed ? lead : 0;
  const anchor = Math.min(x.bodyEnd, last - shift);
  const grid = (beats, how) => offset + how((anchor - offset) / (beats * beat) + (how === Math.floor ? 1e-9 : 0)) * beats * beat;
  const candidates = looped ? [x.loopAt] : [grid(phraseBeats, Math.round), grid(phraseBeats, Math.floor), grid(16, Math.floor), grid(4, Math.floor)];
  const fits = (t) => t + shift - lead >= from - 1e-6 && t + shift <= last + 1e-6;
  // A phrase boundary long before the end of the body would throw music away: settle for a closer bar line then.
  const at = candidates.find((t) => fits(t) && anchor - t <= 16.5 * beat) ?? candidates.find(fits);
  return at === undefined ? null : round3(at + shift - lead);
}

/**
 * Plan B for the performers. If the beats are still not locked shortly before the handover, the long version would
 * sound like a trainwreck: they drop the rest of the plan and do this instead. The current track goes into the echo
 * and the next one takes over on the same handover beat.
 */
function bailoutFor({ s, m }) {
  if (m.H - m.E < 8) return null;
  const at = m.H - 4;
  const ev = (b, deck, param, value, ramp = 'linear') => ({ t: round3(b * s.beat), deck, param, value, ramp });
  return {
    at: round3(at * s.beat),
    maxError: 0.12, // beats
    events: [
      ev(at + 0.25, 'in', 'gain', 0), ev(m.H - EDIT, 'in', 'gain', 0), ev(m.H, 'in', 'gain', 1),
      ev(at + 0.25, 'in', 'eqLow', KILL), ev(m.H - EDIT, 'in', 'eqLow', KILL), ev(m.H, 'in', 'eqLow', 0),
      ev(m.H, 'in', 'eqMid', 0), ev(m.H, 'in', 'eqHigh', 0), ev(m.H, 'in', 'hpf', 20, 'exp'), ev(m.H, 'in', 'lpf', 20000, 'exp'),
      ev(at + 3, 'out', 'echo', 0), ev(at + 3.1, 'out', 'echo', 0.75),
      ev(m.H - 2 * EDIT, 'out', 'eqLow', KILL), ev(m.H - EDIT, 'out', 'gain', 1), ev(m.H, 'out', 'gain', 0),
      ev(m.H + 4, 'out', 'stop', 0, 'set'),
    ].sort((p, q) => p.t - q.t),
  };
}

// ---------------------------------------------------------------------------------------------------------

const ORDER = { play: 0, stop: 2 };

/** The closest classic style, for the interface, the set log and everything else that knows only those. */
function styleOf(picked, matched) {
  if (!matched) return picked.exit === 'cut' ? 'cut' : 'echoOut';
  if (picked.entry === 'drop') return picked.exit === 'cut' || picked.tension !== 'none' ? 'cut' : 'echoOut';
  if (picked.entry === 'filter' || picked.exit === 'sweep') return 'filter';
  return picked.handover === 'rolling' ? 'blend' : 'bassSwap';
}

function describe(picked) {
  const line = ['setup', 'entry', 'tension', 'handover', 'exit'].map((slot) => SLOTS[slot][picked[slot]]?.text).filter(Boolean).join(', ');
  return line.charAt(0).toUpperCase() + line.slice(1);
}

/**
 * Plan a performance from A to B, or null when there is nothing to work with (planTransition then falls back).
 * Both tracks must be analysed. Options:
 *   capabilities  { tempo, eq, fx, loops, reverb }
 *   intensity     0..1
 *   memory        the `moves` of the last transitions, newest first: what was just done is not done again
 *   moment        where in the night this is (journey.js setMoment): big moves are kept for the peak
 *   liking        (slot, move) → weight: what the listener thinks of earlier mixes (taste.js moveWeight)
 *   earliest      seconds into A before which nothing may start
 *   seed          anything that identifies this point of the set
 */
export function planPerformance(a, b, { capabilities = {}, intensity = 0.5, memory = [], moment = null, liking = () => 1, earliest, seed = '' } = {}) {
  if (!capabilities.eq || !capabilities.fx || !(a?.bpm > 0) || !(b?.bpm > 0) || !a.structure || !b.structure) return null;
  if (!(a.duration > 0) || !(b.duration > 0) || (a.meter ?? 4) !== 4 || (b.meter ?? 4) !== 4) return null;
  const { intensity: heat, budget, big } = occasion(intensity, moment, memory);
  const x = assessPair(a, b, { intensity: heat, tempo: Boolean(capabilities.tempo) });
  const random = seeded(`${a.id}|${b.id}|${seed}`);
  const opts = { memory, liking, budget, big, canLoop: Boolean(capabilities.loops), hasReverb: Boolean(capabilities.reverb), earliest };
  let c = null;
  // A big moment is worth a few more ideas until one of them really is one.
  for (let attempt = 0; attempt < 12 && !(c && (!big || flashOf(c.picked) >= BIG)); attempt++) {
    try {
      const idea = (x.matched ? compose : composeSolo)(a, b, x, opts, random);
      if (!c || flashOf(idea.picked) > flashOf(c.picked)) c = idea;
    } catch (err) {
      if (!(err instanceof Conflict)) throw err; // otherwise these moves don't go together here: decide again
    }
  }
  if (!c) return null;

  const { picked, s, m, outStart, inCue } = c;
  const events = s.events
    .map((e, i) => ({ e, i }))
    .sort((p, q) => p.e.t - q.e.t || (ORDER[p.e.param] ?? 1) - (ORDER[q.e.param] ?? 1) || p.i - q.i)
    .map((p) => p.e);
  const inRate = x.matched && capabilities.tempo ? round6(matchRate(a.bpm, b.bpm)) : 1;
  const length = events[events.length - 1].t;
  const loops = events.filter((e) => e.param === 'loop');
  return {
    style: styleOf(picked, x.matched),
    reason: describe(picked),
    outStart,
    inCue,
    duration: round3(length - m.E * s.beat),
    inRate,
    settle: { rate: 1, after: length, over: inRate === 1 ? 0 : round3(clamp(Math.abs(1 - inRate) * 250, 2, 16)) },
    events,
    moves: picked,
    handover: round3(m.H * s.beat),
    beat: s.beat,
    echoTime: round3(s.beat * (picked.tension === 'roll' ? 0.5 : 0.75)),
    hold: loops.length && loops[loops.length - 1].value > 0 ? { from: loops.filter((e) => e.value === 0).at(-1)?.t ?? loops[0].t } : null,
    bailout: x.matched ? bailoutFor(c) : null,
  };
}
