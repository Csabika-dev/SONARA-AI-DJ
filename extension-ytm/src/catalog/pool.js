// Pure: turn YouTube Music items into Tracks, score them against the journey target and the user's taste,
// and rank the candidate pool.

import { estimateFromGenres } from '../../../src/engine/moods.js';
import { foldBpm } from '../../../src/engine/tempo.js';
import { mergeAnalysis, normalizeGenres } from '../../../src/providers/common.js';
import { genresInText } from '../../../src/providers/youtubeCatalog.js';
import { genresFor, trackWeight, isExcluded, artistNames } from '../taste/taste.js';

const NOVELTY_DAYS = 7;
const RADIO_SHARE = 0.4;

/**
 * YtmItem → Track (ARCHITECTURE §3). Measured attributes come from a cached analysis when there is one;
 * otherwise bpm/energy/danceability are estimated from the genres and `estimated: true`.
 */
export function toTrack(item, { taste = null, cachedAnalysis = null, queryGenres = [], origin } = {}) {
  const names = artistNames(item);
  const genres = normalizeGenres(queryGenres, taste ? genresFor(taste, names) : [], genresInText(`${item.title || ''} ${item.album || ''}`));
  const est = estimateFromGenres(genres);
  const base = {
    id: item.videoId,
    provider: 'youtube',
    videoId: item.videoId,
    title: item.title || 'Unknown title',
    artist: names.join(', ') || 'Unknown artist',
    artists: names,
    album: item.album || '',
    duration: Number.isFinite(item.duration) ? item.duration : 0,
    artwork: item.thumbnail || null,
    genres,
    bpm: est.bpm,
    key: null,
    energy: est.energy,
    danceability: est.danceability,
    popularity: 0.5,
    estimated: true,
    structure: null,
    videoType: item.videoType ?? null,
    origin: origin || item.origin || 'source',
    taste: taste ? trackWeight(taste, item) : 0,
  };
  if (cachedAnalysis && Number.isFinite(cachedAnalysis.bpm) && cachedAnalysis.bpm > 0) {
    const merged = withGrid(mergeAnalysis(base, cachedAnalysis), cachedAnalysis);
    if (cachedAnalysis.structure?.partial) merged.analysisPartial = true;
    return merged;
  }
  return base;
}

/**
 * mergeAnalysis (src/providers, shared) keeps only bpm + beatOffset: carry the measured beat interval (more
 * precise than 60 / the rounded bpm) and a separate outro grid into track.structure, where beatLength() and
 * bpmToBeat() read them. Mutates and returns `track`.
 */
export function withGrid(track, a) {
  if (!track?.structure || !a) return track;
  const bi = a.structure?.beatInterval > 0 ? a.structure.beatInterval : a.beatInterval;
  if (Number.isFinite(bi) && bi > 0 && track.bpm > 0 && Math.abs(bi * track.bpm / 60 - 1) < 0.01) track.structure.beatInterval = bi;
  const og = a.structure?.outroGrid;
  if (og && og.beatInterval > 0 && Number.isFinite(og.beatOffset) && Number.isFinite(og.from)) track.structure.outroGrid = { ...og };
  return track;
}

function bpmRange(target) {
  const b = target?.bpm;
  if (Array.isArray(b) && b.length === 2 && Number.isFinite(b[0]) && Number.isFinite(b[1]) && b[0] > 0) return [Math.min(...b), Math.max(...b)];
  if (Number.isFinite(b) && b > 0) return [b, b];
  return null;
}

function genreMatch(trackGenres, targetGenres) {
  if (!targetGenres.length) return 0.5;
  if (!trackGenres.length) return 0.3;
  let best = 0;
  for (const g of trackGenres) {
    for (const t of targetGenres) {
      if (g === t) return 1;
      if (g.includes(t) || t.includes(g)) best = Math.max(best, 0.7);
    }
  }
  return best;
}

/** 0..1: how well a track fits the target (folded bpm distance, energy distance, genre overlap). */
export function fitScore(track, target = {}) {
  // Tempo: 1 inside the target range (half/double time folded), falling to 0 at 12 % outside it.
  let tempo = 0.5;
  const range = bpmRange(target);
  if (range && Number.isFinite(track?.bpm) && track.bpm > 0) {
    const center = Math.sqrt(range[0] * range[1]);
    const folded = foldBpm(track.bpm, center);
    const d = folded < range[0] ? (range[0] - folded) / range[0] : folded > range[1] ? (folded - range[1]) / range[1] : 0;
    tempo = Math.max(0, 1 - d / 0.12);
  }
  let energy = 0.5;
  if (Number.isFinite(target?.energy) && Number.isFinite(track?.energy)) energy = Math.max(0, 1 - Math.abs(track.energy - target.energy) * 2);
  const genre = genreMatch(normalizeGenres(track?.genres), normalizeGenres(target?.genres));
  // Estimated attributes come from the genre guess, so they carry less evidence than measured ones.
  const wTempo = track?.estimated ? 0.3 : 0.4;
  const wEnergy = track?.estimated ? 0.3 : 0.35;
  const wGenre = 1 - wTempo - wEnergy;
  return Math.max(0, Math.min(1, tempo * wTempo + energy * wEnergy + genre * wGenre));
}

/**
 * Rank candidates: drop excluded / disliked / unplayable, score = 0.45·taste + 0.35·fit + 0.20·novelty.
 * `mode: 'stick'` keeps only source tracks; `'similar'` lets radio tracks fill at most 40 % of the result.
 */
export function rankPool(tracks, target, { taste = null, exclude = new Set(), mode = 'stick', limit = 40, rng = Math.random, now = Date.now() } = {}) {
  const ex = exclude instanceof Set ? exclude : new Set(exclude || []);
  const seen = new Set();
  const scored = [];
  const recent = now - NOVELTY_DAYS * 24 * 3600 * 1000;
  for (const t of tracks || []) {
    if (!t || !t.id || seen.has(t.id)) continue;
    seen.add(t.id);
    if (ex.has(t.id) || t.unplayable) continue;
    if (taste && isExcluded(taste, t)) continue;
    if (mode === 'stick' && t.origin === 'radio') continue;
    const w = taste ? trackWeight(taste, t) : 0;
    const last = taste?.tracks?.[t.id]?.last || 0;
    const novelty = last && last > recent ? 0 : 1;
    const score = 0.45 * ((w + 3) / 6) + 0.35 * fitScore(t, target) + 0.2 * novelty + rng() * 0.02;
    scored.push({ t, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const max = Math.max(0, Math.floor(limit));
  if (mode !== 'similar') return scored.slice(0, max).map((s) => s.t);

  const size = Math.min(max, scored.length);
  const sourceCount = scored.filter((s) => s.t.origin !== 'radio').length;
  // Radio tracks are at most 40 % of the result (so with few source tracks left, few radio tracks join them).
  const radioCap = Math.floor(Math.min(size * RADIO_SHARE, (Math.min(sourceCount, size) * RADIO_SHARE) / (1 - RADIO_SHARE) + 1e-9));
  const out = [];
  let radio = 0;
  for (const s of scored) {
    if (out.length >= size) break;
    if (s.t.origin === 'radio') {
      if (radio >= radioCap) continue;
      radio++;
    }
    out.push(s.t);
  }
  return out;
}

/** Stable cache key of a music source. */
export function sourceKey(source) {
  const s = source || { kind: 'mood' };
  const mode = s.mode === 'similar' ? 'similar' : 'stick';
  switch (s.kind) {
    case 'playlist':
      return `playlist:${s.playlistId || ''}:${mode}`;
    case 'liked':
      return `liked:${mode}`;
    case 'link':
      return `link:${String(s.link || '').trim()}:${mode}`;
    case 'artists':
      return `artists:${[...(s.artists || [])].map((a) => String(a).trim().toLowerCase()).filter(Boolean).sort().join('|')}:${mode}`;
    default:
      return 'mood';
  }
}
