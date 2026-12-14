// Helpers shared by the catalogs and performers: error codes, genre/key normalisation, analysis merging.

import { parseCamelot, keyNameToCamelot } from '../engine/camelot.js';
import { ANALYSIS_VERSION, analysisVersionOf } from '../analysis/version.js';

/** Error a catalog/performer throws when a track can't be played; the session then skips the track. */
export function unplayable(message, cause, extra = {}) {
  const err = new Error(message, cause ? { cause } : undefined);
  return Object.assign(err, { code: 'UNPLAYABLE' }, extra);
}

/** Lower-case, trimmed, de-duplicated genre tags. Splits ID3-style lists ("House/Techno; Deep House"). */
export function normalizeGenres(...lists) {
  const out = [];
  for (const list of lists) {
    const items = Array.isArray(list) ? list : typeof list === 'string' ? [list] : [];
    for (const item of items) {
      for (const part of String(item).split(/[/;,|]/)) {
        const g = part.trim().toLowerCase().replace(/\s+/g, ' ');
        if (g && !out.includes(g)) out.push(g);
      }
    }
  }
  return out;
}

/** Camelot code from either a Camelot string ("8a") or a key name ("Am", "F#m", "Bb"); null when unknown. */
export function normalizeKey(key) {
  if (!key || typeof key !== 'string') return null;
  const c = parseCamelot(key);
  if (c) return `${c.number}${c.letter}`;
  try {
    return keyNameToCamelot(key.replace(/\s*(major|maj)$/i, ''));
  } catch {
    return null;
  }
}

/** True when the track's bpm/key/structure come from our own signal analysis. */
export function isAnalysed(track) {
  if (!track) return false;
  if (track.analysis && typeof track.analysis === 'object' && track.analysis.bpm) return true;
  return !!track.structure && track.estimated !== true;
}

/**
 * True when a local track should be (re-)analysed in the background: never analysed, or analysed by an older
 * analysis version (ANALYSIS_VERSION). Older analyses stay in use until the new one is stored.
 */
export function needsAnalysis(track) {
  if (!isAnalysed(track)) return true;
  const v = track.analysis ? analysisVersionOf(track.analysis) : track.analysisVersion;
  return Number.isInteger(v) && v < ANALYSIS_VERSION;
}

/** Merge an `analyzeTrack` result (ARCHITECTURE §3) into a Track. Returns a new object. */
export function mergeAnalysis(track, a) {
  const { analysis: _drop, ...rest } = track;
  const s = a.structure || {};
  const regions = (list) => (Array.isArray(list) ? list.filter((r) => r && Number.isFinite(r.start) && r.end > r.start) : null);
  return {
    ...rest,
    duration: num(a.duration) || track.duration || 0,
    bpm: num(a.bpm) ? Math.round(a.bpm * 100) / 100 : track.bpm ?? null,
    bpmConfidence: num(a.bpmConfidence),
    key: normalizeKey(a.key?.camelot) ?? track.key ?? null,
    energy: clamp01(a.energy, track.energy),
    danceability: clamp01(a.danceability, track.danceability),
    loudness: a.loudness ?? null,
    waveform: Array.isArray(a.waveform) ? a.waveform : null,
    estimated: false,
    structure: {
      beatOffset: num(a.beatOffset) ?? 0,
      ...(num(a.beatInterval) > 0 ? { beatInterval: a.beatInterval } : {}),
      introEnd: num(s.introEnd) ?? 0,
      outroStart: num(s.outroStart) ?? (num(a.duration) || 0),
      drops: Array.isArray(s.drops) ? s.drops.filter(Number.isFinite) : [],
      breakdowns: Array.isArray(s.breakdowns) ? s.breakdowns : [],
      phraseBeats: num(s.phraseBeats) || 32,
      sections: regions(s.sections) ?? [],
    },
    meter: a.meter?.beats === 3 ? 3 : 4,
    driftMs: Number.isFinite(a.drift?.ms) ? a.drift.ms : 0, // how far a live band wanders off the constant beat grid
    meterConfidence: num(a.meter?.confidence) ?? null,
    sectionLabels: regions(a.sectionLabels) ?? [],
    vocalRegions: regions(a.vocalRegions),
    mix: a.mix && Array.isArray(a.mix.repeat) ? a.mix : null,
    analysisVersion: analysisVersionOf(a),
  };
}

function num(v) {
  return Number.isFinite(v) ? v : undefined;
}

function clamp01(v, fallback) {
  if (!Number.isFinite(v)) return fallback ?? null;
  return Math.min(1, Math.max(0, v));
}

/**
 * Context time at which a transition starts, so that its beat 0 falls on track A's beat grid. The session hands a plan
 * over a little before `plan.outStart`; `position` / `rate` are the outgoing deck's right now. Too late (a slow tick, an
 * ad, a seek)? Then it starts a whole number of beats later, never in between.
 */
export function alignedStart(plan, { now, position, rate = 1, lead }) {
  const soonest = now + lead;
  const gap = (plan.outStart - position) / (rate > 0 ? rate : 1);
  if (!(plan.beat > 0) || !Number.isFinite(gap) || gap > 2 || gap < -8) return soonest; // not about this moment
  const late = Math.max(0, lead - gap);
  return now + gap + Math.ceil(late / plan.beat - 1e-6) * plan.beat;
}

/** The events of a transition's plan B (performance.js) as seen from context time `at`, for scheduleEvents. */
export function rebaseEvents(events, start, at) {
  return events.map((e) => ({ ...e, t: Math.max(0, start + e.t - at) }));
}

/** Promise that rejects with `makeError()` after `ms` unless settled first. Always clears its timer. */
export function withTimeout(promise, ms, makeError, timers = globalThis) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = timers.setTimeout(() => reject(makeError()), ms);
  });
  return Promise.race([promise, timeout]).finally(() => timers.clearTimeout(timer));
}

/** Small listener registry: `add(fn)` returns an unsubscribe function. */
export function createListeners() {
  const set = new Set();
  return {
    add(fn) {
      if (typeof fn !== 'function') throw new TypeError('listener must be a function');
      set.add(fn);
      return () => set.delete(fn);
    },
    emit(...args) {
      for (const fn of [...set]) {
        try {
          fn(...args);
        } catch (err) {
          console.error('[sonara] listener failed', err);
        }
      }
    },
    clear: () => set.clear(),
  };
}
