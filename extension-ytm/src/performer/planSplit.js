// Splits a TransitionPlan (src/engine/transitions.js) into per-deck absolute-time event lists (pure).
// Plans speak of `out`/`in`/`master`; here they become physical decks with epoch-millisecond times, so each
// deck frame can map them onto its own AudioContext clock.

import { beatLength } from '../../../src/engine/transitions.js';

const PARAMS = new Set(['gain', 'eqLow', 'eqMid', 'eqHigh', 'hpf', 'lpf', 'echo', 'bassPunch', 'trim']);
const ACTIONS = new Set(['play', 'stop']);
const ORDER = { play: 0, stop: 2 };

function physical(role, from, to) {
  return role === 'out' ? from : role === 'in' ? to : null;
}

/**
 * @returns {{ A: Event[], B: Event[], actions: Action[], settle: Settle|null, playEpochMs: number, stopEpochMs: number }}
 *   Event  = { atEpochMs, param, value, ramp }
 *   Action = { atEpochMs, deck, action: 'play'|'stop' }
 *   Settle = { deck, atEpochMs, rate, overSec }
 * `out` → from, `in` → to, `master` → both decks (bassPunch). A missing `in` play (t = 0) or `out` stop
 * (end of the plan) is added, as the performers in src/providers do.
 */
export function splitPlan(plan, { from, to, startEpochMs }) {
  if (from === to) throw new Error('splitPlan: from and to must differ');
  const start = Number.isFinite(startEpochMs) ? startEpochMs : 0;
  const at = (t) => start + Math.max(0, t) * 1000;
  const events = (plan?.events || []).filter((e) => e && Number.isFinite(e.t));
  const out = { [from]: [], [to]: [], actions: [], settle: null };

  const indexed = events.map((e, i) => ({ e, i }));
  for (const { e, i } of indexed) {
    if (ACTIONS.has(e.param)) {
      const deck = physical(e.deck, from, to);
      if (deck) out.actions.push({ atEpochMs: at(e.t), deck, action: e.param, _o: i });
      continue;
    }
    if (!PARAMS.has(e.param) || !Number.isFinite(e.value)) continue;
    const ramp = e.ramp === 'linear' || e.ramp === 'exp' ? e.ramp : 'set';
    const decks = e.deck === 'master' ? [from, to] : [physical(e.deck, from, to)].filter(Boolean);
    for (const d of decks) out[d].push({ atEpochMs: at(e.t), param: e.param, value: e.value, ramp, _o: i });
  }

  const lastT = Math.max(0, Number(plan?.duration) || 0, ...events.map((e) => e.t));
  if (!out.actions.some((a) => a.deck === to && a.action === 'play')) out.actions.push({ atEpochMs: at(0), deck: to, action: 'play', _o: -1 });
  if (!out.actions.some((a) => a.deck === from && a.action === 'stop')) out.actions.push({ atEpochMs: at(lastT), deck: from, action: 'stop', _o: Infinity });

  const byTime = (a, b) => a.atEpochMs - b.atEpochMs || (ORDER[a.action] ?? 1) - (ORDER[b.action] ?? 1) || a._o - b._o;
  for (const key of [from, to, 'actions']) {
    out[key].sort(byTime);
    for (const x of out[key]) delete x._o;
  }

  const s = plan?.settle;
  if (s && Number.isFinite(s.rate) && s.rate > 0) {
    out.settle = { deck: to, atEpochMs: at(Number(s.after) || 0), rate: s.rate, overSec: Math.max(0, Number(s.over) || 0) };
  }
  out.playEpochMs = out.actions.find((a) => a.deck === to && a.action === 'play').atEpochMs;
  out.stopEpochMs = out.actions.find((a) => a.deck === from && a.action === 'stop').atEpochMs;
  return out;
}

/**
 * Seconds (of the out track) to postpone a transition that is `lateBySec` past its planned outStart, so it
 * starts on the next bar line (bars counted from outStart, which the engine places on the grid).
 * 0 when not late, or when postponing would run the transition past the end of the out track.
 * `minLeadSec` is the time the decks need to receive the plan.
 */
export function lateStart(plan, outTrack, lateBySec, { minLeadSec = 0.12 } = {}) {
  if (!Number.isFinite(lateBySec) || lateBySec <= 0) return 0;
  const bar = 4 * beatLength(outTrack);
  if (!(bar > 0)) return 0;
  const k = Math.max(1, Math.ceil((lateBySec + minLeadSec) / bar - 1e-9));
  const postpone = k * bar - lateBySec;
  const length = planLength(plan);
  const dur = outTrack?.duration;
  if (dur > 0 && Number.isFinite(plan?.outStart) && plan.outStart + k * bar + length > dur) return 0;
  return postpone;
}

/** Seconds from transition start to its last event. */
export function planLength(plan) {
  const ts = (plan?.events || []).filter((e) => e && Number.isFinite(e.t)).map((e) => e.t);
  return Math.max(0, Number(plan?.duration) || 0, ...ts);
}

/** First time (s) at which the plan's `in` deck becomes audible (gain > threshold after its play). */
export function inAudibleAt(plan, threshold = 0.05) {
  const events = (plan?.events || []).filter((e) => e && e.deck === 'in' && Number.isFinite(e.t));
  const play = events.find((e) => e.param === 'play');
  const t0 = play ? play.t : 0;
  const lane = events.filter((e) => e.param === 'gain').map((e) => ({ atEpochMs: e.t * 1000, value: e.value, ramp: e.ramp }));
  // Search the gain lane numerically (plans are short; 10 ms resolution is plenty).
  const end = planLength(plan);
  for (let t = t0; t <= end + 1e-9; t += 0.01) {
    if (gainAt(lane, t * 1000, 0) > threshold) return t;
  }
  return end;
}

/**
 * Value of a deck's param lane at epoch `ms`, with Web Audio semantics (linear/exp ramps run from the
 * previous event; 'set' jumps). `initial` applies before the first event.
 */
export function gainAt(events, ms, initial = 1) {
  let prevT = -Infinity;
  let prevV = initial;
  for (const e of events) {
    if (!Number.isFinite(e.value)) continue;
    if (ms < e.atEpochMs) {
      if (e.ramp === 'linear' && Number.isFinite(prevT)) {
        const x = (ms - prevT) / (e.atEpochMs - prevT);
        return prevV + (e.value - prevV) * Math.max(0, Math.min(1, x));
      }
      if (e.ramp === 'exp' && Number.isFinite(prevT)) {
        const a = Math.max(1e-4, prevV);
        const b = Math.max(1e-4, e.value);
        const x = (ms - prevT) / (e.atEpochMs - prevT);
        return a * Math.pow(b / a, Math.max(0, Math.min(1, x)));
      }
      return prevV;
    }
    prevT = e.atEpochMs;
    prevV = e.value;
  }
  return prevV;
}

/** Only the `gain` events of a deck's event list. */
export function gainLane(events) {
  return (events || []).filter((e) => e.param === 'gain');
}
