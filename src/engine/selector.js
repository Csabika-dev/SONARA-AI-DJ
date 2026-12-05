// Track selection: weighted, explainable scoring of candidates plus a small beam search (look-ahead)
// so a good pick now doesn't leave the set without a good follow-up.

import { tempoScore, foldBpm } from './tempo.js';
import { harmonicScore, harmonicLabel } from './camelot.js';
import { normalizeGenre } from './moods.js';
import { trackMatchesTheme } from '../ai/themes.js';

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const known = (x) => Number.isFinite(x);

/** Weights of the score parts (sum 1). */
export const WEIGHTS = {
  tempo: 0.17, harmonic: 0.13, energy: 0.2, genre: 0.18, diversity: 0.1, familiarity: 0.07, danceability: 0.04, flow: 0.11,
};

const RECENT_ARTISTS = 3;       // same artist within this many tracks → strong penalty
const ARTIST_MEMORY = 10;       // softer penalty further back
export const REPEAT_WINDOW = 20; // same title+artist within this many tracks → excluded
const ARTIST_PENALTY = 0.35;    // score multiplier for an artist heard in the last 3 tracks
const MAX_JITTER = 0.03;
const POPULAR = 0.7;            // popularity from which a track counts as "recognisable"
const MAX_ENERGY_STEP = 0.15;   // biggest energy change a single mix should make
/**
 * Listener taste (src/engine/taste.js, ctx.taste): at most ±TASTE_WEIGHT added to the 0..1 score. A positive boost
 * is scaled by the mix's safety (the lower of the tempo and harmonic parts), so a liked track never wins a clashing
 * mix; the artist penalty and the repeat exclusion still apply afterwards (variety is kept).
 */
export const TASTE_WEIGHT = 0.08;

const norm = (s) => String(s || '').toLowerCase().replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const artistKey = (t) => norm(t?.artist);
const songKey = (t) => (norm(t?.title) ? `${norm(t?.artist)}|${norm(t?.title)}` : '|');

// ---------------------------------------------------------------------------------------------------------
// Part scores (each 0..1)

/** How well a tempo sits in the target range (half/double time accepted with a small discount). */
function rangeFit(bpm, [lo, hi] = []) {
  if (!known(bpm) || !known(lo) || !known(hi)) return 0.5;
  const fit = (b) => (b >= lo && b <= hi ? 1 : clamp01(1 - (b < lo ? (lo - b) / lo : (b - hi) / hi) / 0.08));
  const folded = foldBpm(bpm, (lo + hi) / 2);
  return Math.max(fit(bpm), folded === bpm ? 0 : 0.85 * fit(folded));
}

function tempoPart(track, ctx) {
  const fit = rangeFit(track.bpm, ctx.target?.bpm);
  if (!ctx.current) return fit;
  // Without tempo control (YouTube) the transition is a crossfade, so matching the current tempo matters less.
  const w = ctx.capabilities?.tempo === false ? 0.3 : 0.6;
  return w * tempoScore(ctx.current.bpm, track.bpm) + (1 - w) * fit;
}

function energyPart(track, target) {
  if (!known(track.energy) || !known(target?.energy)) return 0.5;
  return clamp01(1 - Math.abs(track.energy - target.energy) / 0.35);
}

/** Genre overlap: exact tag match 1, shared word ("melodic house" vs "house") 0.7, none 0.1. */
export function genreMatch(trackGenres, targetGenres) {
  const a = (trackGenres || []).map(normalizeGenre).filter(Boolean);
  const b = (targetGenres || []).map(normalizeGenre).filter(Boolean);
  if (!b.length) return 0.5;
  if (!a.length) return 0.4;
  if (a.some((g) => b.includes(g))) return 1;
  const words = (list) => new Set(list.flatMap((g) => g.split(/[\s-]+/)).filter((w) => w.length > 2));
  const wa = words(a);
  for (const w of words(b)) if (wa.has(w)) return 0.7;
  return 0.1;
}

function diversityPart(track, history) {
  const artist = artistKey(track);
  if (!artist) return 1;
  const recent = history.slice(-ARTIST_MEMORY).map(artistKey);
  if (recent.slice(-RECENT_ARTISTS).includes(artist)) return 0;
  return recent.includes(artist) ? 0.6 : 1;
}

/**
 * Sprinkle recognisable tracks: when the recent share of popular tracks is below the journey's familiarity,
 * favour popular tracks; when above, favour discoveries.
 */
function familiarityPart(track, ctx) {
  if (!known(track.popularity)) return 0.5;
  const want = clamp01(ctx.target?.familiarity ?? ctx.familiarity ?? 0.35);
  const recent = ctx.history.slice(-4).filter((t) => known(t.popularity));
  const share = recent.length ? recent.filter((t) => t.popularity >= POPULAR).length / recent.length : 0;
  return share < want ? track.popularity : 1 - 0.6 * track.popularity;
}

function danceabilityPart(track, target) {
  if (!known(track.danceability)) return 0.5;
  // More energy on the floor → more danceable tracks wanted.
  const desired = 0.35 + 0.55 * (known(target?.energy) ? target.energy : 0.5);
  return clamp01(1 - Math.abs(track.danceability - desired) / 0.5);
}

/** Smoothness of the step from the current track: energy moves toward the target by at most one step. */
function flowPart(track, ctx) {
  const cur = ctx.current;
  if (!cur) return 0.5;
  let energyFlow = 0.5;
  if (known(cur.energy) && known(track.energy)) {
    const wanted = known(ctx.target?.energy)
      ? Math.max(-MAX_ENERGY_STEP, Math.min(MAX_ENERGY_STEP, ctx.target.energy - cur.energy)) : 0;
    energyFlow = clamp01(1 - Math.abs(track.energy - cur.energy - wanted) / (2 * MAX_ENERGY_STEP));
  }
  return 0.7 * energyFlow + 0.3 * genreMatch(track.genres, cur.genres);
}

// ---------------------------------------------------------------------------------------------------------

/** Score one candidate for the given context. See CONTRACTS §1 for ctx. */
export function scoreCandidate(track, ctx) {
  const c = { history: [], playedIds: new Set(), capabilities: {}, rng: Math.random, ...ctx };
  const target = c.target || {};
  const parts = {
    tempo: tempoPart(track, c),
    harmonic: c.current ? harmonicScore(c.current.key, track.key) : 0.5,
    energy: energyPart(track, target),
    // A themed set ("christmas pop") also accepts a song whose title names the theme ("Last Christmas").
    genre: trackMatchesTheme(track, target.genres) ? 1 : genreMatch(track.genres, target.genres),
    diversity: diversityPart(track, c.history),
    familiarity: familiarityPart(track, c),
    danceability: danceabilityPart(track, target),
    flow: flowPart(track, c),
  };

  const excluded = isRepeat(track, c);
  let score = Object.entries(WEIGHTS).reduce((s, [k, w]) => s + w * parts[k], 0);
  const taste = tasteTerm(track, c, parts);
  score += taste;
  if (parts.diversity === 0) score *= ARTIST_PENALTY;
  score += (c.rng() - 0.5) * 2 * MAX_JITTER;
  score = excluded ? 0 : clamp01(score);

  for (const k of Object.keys(parts)) parts[k] = Math.round(parts[k] * 1000) / 1000;
  const reasons = reasonsFor(track, c, parts, excluded, taste);
  return { score, parts, reasons, excluded, taste: Math.round(taste * 1000) / 1000 };
}

/** The bounded taste term (−TASTE_WEIGHT..+TASTE_WEIGHT); 0 without ctx.taste. */
function tasteTerm(track, ctx, parts) {
  const fn = typeof ctx.taste === 'function' ? ctx.taste : typeof ctx.taste?.score === 'function' ? (t) => ctx.taste.score(t) : null;
  if (!fn) return 0;
  let v;
  try { v = Number(fn(track)); } catch { return 0; }
  if (!Number.isFinite(v) || v === 0) return 0;
  v = Math.max(-1, Math.min(1, v));
  // A boost only counts as far as the mix is safe (tempo and key); a penalty always counts in full.
  const safety = v > 0 ? clamp01(Math.min(parts.tempo, parts.harmonic)) : 1;
  return TASTE_WEIGHT * v * safety;
}

/** Same recording (by id) or same song (artist + title, e.g. a duplicate upload) heard recently. */
function isRepeat(track, ctx) {
  const key = songKey(track);
  const same = (h) => h && ((track.id !== undefined && h.id === track.id) || (key !== '|' && songKey(h) === key));
  return same(ctx.current) || ctx.history.slice(-REPEAT_WINDOW).some(same);
}

function reasonsFor(track, ctx, parts, excluded, taste = 0) {
  if (excluded) return ['Already played'];
  const reasons = [];
  if (taste >= TASTE_WEIGHT * 0.4) reasons.push('You liked this kind of track');
  if (ctx.current && known(track.bpm) && parts.tempo >= 0.8) reasons.push(`Tempo match (${Math.round(track.bpm)} BPM)`);
  if (ctx.current && parts.harmonic >= 0.85) reasons.push(harmonicLabel(ctx.current.key, track.key));
  if (parts.energy >= 0.8) reasons.push('Right energy');
  else if (known(track.energy) && known(ctx.target?.energy)) {
    reasons.push(track.energy > ctx.target.energy ? 'Raises the energy' : 'Brings the energy down');
  }
  if (parts.genre === 1) {
    const hit = (track.genres || []).map(normalizeGenre).find((g) => (ctx.target?.genres || []).map(normalizeGenre).includes(g));
    if (hit) reasons.push(`Genre: ${hit}`);
  }
  if (parts.diversity === 0) reasons.unshift('Artist played recently'); // the penalty explains the score most
  if (known(track.popularity) && track.popularity >= POPULAR && parts.familiarity >= 0.7) reasons.push('Familiar favourite');
  return reasons.slice(0, 4);
}

// ---------------------------------------------------------------------------------------------------------
// Picking with look-ahead

const stable = () => 0.5; // jitter-free rng for follow-up evaluation, so look-ahead is deterministic

function eligible(candidates, ctx) {
  const played = ctx.playedIds || new Set();
  const seen = new Set();
  return candidates.filter((t) => {
    if (!t || t.unplayable || played.has(t.id) || seen.has(t.id) || t.id === ctx.current?.id) return false;
    seen.add(t.id);
    return true;
  });
}

function rank(pool, ctx) {
  return pool
    .map((track) => ({ track, ...scoreCandidate(track, ctx) }))
    .filter((r) => !r.excluded)
    .sort((a, b) => b.score - a.score);
}

function advance(ctx, track) {
  return {
    ...ctx,
    current: track,
    history: [...(ctx.history || []), track],
    playedIds: new Set([...(ctx.playedIds || []), track.id]),
    target: ctx.nextTarget || ctx.target,
    rng: stable,
  };
}

/** Best achievable score of the next `depth` picks (beam search). */
function bestPath(pool, ctx, depth, beam) {
  if (depth <= 0) return { value: 0, path: [] };
  const ranked = rank(pool, ctx).slice(0, beam);
  let best = { value: 0, path: [] };
  for (const r of ranked) {
    const rest = bestPath(pool.filter((t) => t.id !== r.track.id), advance(ctx, r.track), depth - 1, beam);
    const value = r.score + rest.value;
    if (value > best.value) best = { value, path: [r.track, ...rest.path] };
  }
  return best;
}

/**
 * Choose the next track. With look-ahead, each of the best `beam` first picks is judged together with the best
 * follow-up(s) it leaves available. Optional `ctx.nextTarget` is the target for the follow-up slot.
 */
export function pickNext(candidates, ctx, { lookahead = 2, beam = 4 } = {}) {
  const pool = eligible(candidates || [], ctx);
  const ranked = rank(pool, { history: [], ...ctx });
  if (!ranked.length) return null;

  const depth = Math.max(1, Math.floor(lookahead));
  let choice = { first: ranked[0], total: ranked[0].score, path: [ranked[0].track] };
  if (depth > 1) {
    choice = null;
    for (const r of ranked.slice(0, Math.max(1, beam))) {
      const rest = bestPath(pool.filter((t) => t.id !== r.track.id), advance({ history: [], ...ctx }, r.track), depth - 1, beam);
      // Weighting the follow-up slightly less than the immediate pick: the future is less certain.
      const total = r.score + 0.8 * rest.value;
      if (!choice || total > choice.total) choice = { first: r, total, path: [r.track, ...rest.path] };
    }
  }
  return { track: choice.first.track, score: choice.first.score, reasons: choice.first.reasons, plan: choice.path };
}
