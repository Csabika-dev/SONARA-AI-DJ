// Mood presets (what the user picks on the Start screen) and genre profiles (typical tempo/energy of a genre,
// used to estimate attributes of tracks we could not analyse, e.g. YouTube).

import { foldBpm } from './tempo.js';

/**
 * shape: how energy moves over the set.
 *   build    – warm up, climb, short breather, peak, ease out a little
 *   plateau  – reach the peak quickly and hold it (with tiny breathers)
 *   wave     – repeated rises and releases
 *   steady   – stay in one zone
 *   descend  – start higher, wind down
 * familiarity: share of recognisable (popular) tracks to sprinkle into the set.
 */
export const MOODS = [
  {
    id: 'club', label: 'Club', description: 'Peak-time dance floor: house, tech house and techno that keep moving.',
    genres: ['tech house', 'house', 'techno', 'edm'], bpm: [122, 130], energy: { start: 0.55, peak: 0.9, end: 0.8 },
    shape: 'build', familiarity: 0.35, styles: ['blend', 'bassSwap', 'cut'],
    queries: ['tech house club mix', 'peak time house', 'club techno'], color: '#7c5cff',
  },
  {
    id: 'techno', label: 'Techno', description: 'Driving, hypnotic techno with long blends.',
    genres: ['techno', 'melodic techno', 'minimal techno'], bpm: [124, 134], energy: { start: 0.55, peak: 0.88, end: 0.75 },
    shape: 'build', familiarity: 0.15, styles: ['blend', 'bassSwap', 'filter'],
    queries: ['techno', 'melodic techno', 'hypnotic techno'], color: '#3d7bff',
  },
  {
    id: 'hard-techno', label: 'Hard Techno', description: 'Relentless, fast and heavy.',
    genres: ['hard techno', 'industrial techno', 'techno'], bpm: [140, 155], energy: { start: 0.75, peak: 0.97, end: 0.9 },
    shape: 'plateau', familiarity: 0.1, styles: ['bassSwap', 'cut', 'blend'],
    queries: ['hard techno', 'industrial techno', 'schranz'], color: '#ff3d5a',
  },
  {
    id: 'house', label: 'House', description: 'Warm, groovy house music.',
    genres: ['house', 'tech house', 'disco', 'deep house'], bpm: [118, 126], energy: { start: 0.5, peak: 0.8, end: 0.65 },
    shape: 'wave', familiarity: 0.4, styles: ['blend', 'filter'],
    queries: ['house music', 'groovy house', 'disco house'], color: '#ffb02e',
  },
  {
    id: 'deep-house', label: 'Deep House', description: 'Soft, deep and rolling grooves.',
    genres: ['deep house', 'house', 'melodic house'], bpm: [115, 124], energy: { start: 0.4, peak: 0.65, end: 0.5 },
    shape: 'steady', familiarity: 0.25, styles: ['blend', 'filter'],
    queries: ['deep house', 'soulful deep house', 'melodic deep house'], color: '#2ec4b6',
  },
  {
    id: 'progressive-house', label: 'Progressive House', description: 'Long melodic builds that take their time.',
    genres: ['progressive house', 'melodic house', 'melodic techno'], bpm: [120, 128], energy: { start: 0.45, peak: 0.85, end: 0.7 },
    shape: 'build', familiarity: 0.3, styles: ['blend', 'filter'],
    queries: ['progressive house', 'melodic progressive house', 'anjunadeep'], color: '#5ab8ff',
  },
  {
    id: 'edm', label: 'EDM', description: 'Big-room festival energy with drops.',
    genres: ['edm', 'big room', 'electro house', 'future house'], bpm: [124, 130], energy: { start: 0.65, peak: 0.95, end: 0.85 },
    shape: 'wave', familiarity: 0.65, styles: ['cut', 'bassSwap', 'echoOut'],
    queries: ['edm festival', 'big room', 'edm hits'], color: '#ff4fd8',
  },
  {
    id: 'rnb', label: 'R&B', description: 'Smooth R&B, old and new.',
    genres: ['r&b', 'soul', 'neo soul'], bpm: [70, 105], energy: { start: 0.4, peak: 0.6, end: 0.45 },
    shape: 'wave', familiarity: 0.6, styles: ['echoOut', 'filter', 'blend'],
    queries: ['r&b', 'smooth r&b', 'neo soul'], color: '#c46bff',
  },
  {
    id: 'hiphop', label: 'Hip-Hop', description: 'Hip-hop and trap bangers.',
    genres: ['hip-hop', 'trap', 'rap'], bpm: [80, 100], energy: { start: 0.55, peak: 0.85, end: 0.7 },
    shape: 'wave', familiarity: 0.6, styles: ['echoOut', 'cut', 'filter'],
    queries: ['hip hop', 'rap hits', 'trap'], color: '#ffd23f',
  },
  {
    id: 'chill', label: 'Chill', description: 'Laid-back downtempo and lo-fi.',
    genres: ['chillout', 'downtempo', 'lo-fi', 'chillhop'], bpm: [70, 105], energy: { start: 0.3, peak: 0.42, end: 0.28 },
    shape: 'steady', familiarity: 0.3, styles: ['blend', 'filter', 'echoOut'],
    queries: ['chill music', 'downtempo', 'lofi chill'], color: '#7ad7a8',
  },
  {
    id: 'late-night', label: 'Late Night', description: 'Dark, deep and hypnotic for the small hours.',
    genres: ['deep house', 'minimal techno', 'melodic techno', 'downtempo'], bpm: [110, 124], energy: { start: 0.5, peak: 0.6, end: 0.35 },
    shape: 'descend', familiarity: 0.15, styles: ['blend', 'filter'],
    queries: ['late night deep house', 'minimal deep tech', 'night drive electronic'], color: '#4b4bff',
  },
  {
    id: 'summer', label: 'Summer', description: 'Sunny, upbeat and feel-good.',
    genres: ['tropical house', 'afro house', 'disco', 'pop', 'house'], bpm: [100, 124], energy: { start: 0.5, peak: 0.78, end: 0.65 },
    shape: 'wave', familiarity: 0.55, styles: ['blend', 'filter', 'echoOut'],
    queries: ['summer house', 'tropical house', 'summer hits'], color: '#ff8c42',
  },
  {
    id: 'melancholic', label: 'Melancholic', description: 'Emotional, bittersweet and atmospheric.',
    genres: ['melodic techno', 'indie electronic', 'ambient', 'downtempo'], bpm: [90, 124], energy: { start: 0.35, peak: 0.6, end: 0.35 },
    shape: 'wave', familiarity: 0.25, styles: ['blend', 'echoOut', 'filter'],
    queries: ['melancholic electronic', 'emotional melodic techno', 'sad indie electronic'], color: '#6c7a9c',
  },
  {
    id: 'high-energy', label: 'High Energy', description: 'Non-stop momentum, no dips.',
    genres: ['techno', 'tech house', 'edm', 'drum and bass'], bpm: [126, 140], energy: { start: 0.75, peak: 0.95, end: 0.9 },
    shape: 'plateau', familiarity: 0.4, styles: ['cut', 'bassSwap', 'blend'],
    queries: ['high energy techno', 'peak time tech house', 'festival bangers'], color: '#ff2e63',
  },
  {
    id: 'focus', label: 'Focus', description: 'Unobtrusive, steady grooves for deep work.',
    genres: ['ambient', 'lo-fi', 'minimal techno', 'downtempo'], bpm: [80, 122], energy: { start: 0.3, peak: 0.4, end: 0.3 },
    shape: 'steady', familiarity: 0.05, styles: ['blend', 'filter'],
    queries: ['focus music electronic', 'lofi beats', 'ambient techno'], color: '#8fa3b8',
  },
  {
    id: 'custom', label: 'Custom', description: 'Your own description of the vibe.',
    genres: ['house', 'electronic'], bpm: [100, 130], energy: { start: 0.5, peak: 0.75, end: 0.6 },
    shape: 'wave', familiarity: 0.35, styles: ['blend', 'filter', 'echoOut'],
    queries: ['dj mix', 'electronic music'], color: '#9aa0a6',
  },
];

const MOOD_INDEX = new Map(MOODS.map((m) => [m.id, m]));

/** Mood preset by id, or undefined. */
export function getMood(id) {
  return MOOD_INDEX.get(id);
}

/** Typical tempo, energy and danceability per genre. Values are typical, not rules. */
export const GENRE_PROFILES = {
  'techno': { bpm: 130, energy: 0.8, danceability: 0.75 },
  'hard techno': { bpm: 148, energy: 0.95, danceability: 0.7 },
  'industrial techno': { bpm: 140, energy: 0.9, danceability: 0.65 },
  'melodic techno': { bpm: 124, energy: 0.7, danceability: 0.7 },
  'minimal techno': { bpm: 126, energy: 0.6, danceability: 0.75 },
  'house': { bpm: 124, energy: 0.7, danceability: 0.85 },
  'deep house': { bpm: 120, energy: 0.55, danceability: 0.8 },
  'melodic house': { bpm: 122, energy: 0.6, danceability: 0.75 },
  'progressive house': { bpm: 126, energy: 0.72, danceability: 0.75 },
  'tech house': { bpm: 126, energy: 0.78, danceability: 0.88 },
  'afro house': { bpm: 122, energy: 0.7, danceability: 0.85 },
  'tropical house': { bpm: 110, energy: 0.6, danceability: 0.75 },
  'electro house': { bpm: 128, energy: 0.88, danceability: 0.78 },
  'future house': { bpm: 126, energy: 0.8, danceability: 0.82 },
  'edm': { bpm: 128, energy: 0.88, danceability: 0.75 },
  'big room': { bpm: 128, energy: 0.93, danceability: 0.7 },
  'trance': { bpm: 138, energy: 0.85, danceability: 0.7 },
  'psytrance': { bpm: 142, energy: 0.9, danceability: 0.72 },
  'drum and bass': { bpm: 174, energy: 0.88, danceability: 0.7 },
  'jungle': { bpm: 170, energy: 0.85, danceability: 0.68 },
  'dubstep': { bpm: 140, energy: 0.88, danceability: 0.6 },
  'garage': { bpm: 132, energy: 0.72, danceability: 0.82 },
  'uk garage': { bpm: 132, energy: 0.72, danceability: 0.82 },
  'breakbeat': { bpm: 130, energy: 0.78, danceability: 0.75 },
  'electronic': { bpm: 120, energy: 0.65, danceability: 0.7 },
  'synthwave': { bpm: 105, energy: 0.6, danceability: 0.65 },
  'disco': { bpm: 118, energy: 0.72, danceability: 0.88 },
  'nu disco': { bpm: 118, energy: 0.68, danceability: 0.86 },
  'funk': { bpm: 108, energy: 0.7, danceability: 0.85 },
  'pop': { bpm: 118, energy: 0.68, danceability: 0.75 },
  'dance pop': { bpm: 122, energy: 0.75, danceability: 0.82 },
  'indie': { bpm: 120, energy: 0.6, danceability: 0.55 },
  'indie electronic': { bpm: 115, energy: 0.55, danceability: 0.6 },
  'rock': { bpm: 125, energy: 0.78, danceability: 0.5 },
  'r&b': { bpm: 92, energy: 0.5, danceability: 0.72 },
  'soul': { bpm: 98, energy: 0.5, danceability: 0.68 },
  'neo soul': { bpm: 88, energy: 0.42, danceability: 0.68 },
  'hip-hop': { bpm: 92, energy: 0.68, danceability: 0.8 },
  'rap': { bpm: 92, energy: 0.7, danceability: 0.78 },
  'trap': { bpm: 140, energy: 0.78, danceability: 0.72 },
  'reggaeton': { bpm: 95, energy: 0.78, danceability: 0.88 },
  'afrobeats': { bpm: 106, energy: 0.72, danceability: 0.9 },
  'dancehall': { bpm: 100, energy: 0.75, danceability: 0.88 },
  'latin': { bpm: 100, energy: 0.72, danceability: 0.86 },
  'jazz': { bpm: 110, energy: 0.4, danceability: 0.5 },
  'lo-fi': { bpm: 82, energy: 0.3, danceability: 0.6 },
  'chillhop': { bpm: 88, energy: 0.35, danceability: 0.65 },
  'chillout': { bpm: 95, energy: 0.3, danceability: 0.5 },
  'downtempo': { bpm: 100, energy: 0.38, danceability: 0.58 },
  'ambient': { bpm: 90, energy: 0.15, danceability: 0.2 },
  // Seasonal and occasion songs (src/ai/themes.js): typical values; their real tempos vary widely.
  'christmas pop': { bpm: 115, energy: 0.62, danceability: 0.68 },
  'christmas classics': { bpm: 108, energy: 0.45, danceability: 0.55 },
  'christmas jazz': { bpm: 100, energy: 0.35, danceability: 0.5 },
  'christmas party': { bpm: 120, energy: 0.75, danceability: 0.75 },
  'halloween party': { bpm: 118, energy: 0.72, danceability: 0.75 },
  'halloween pop': { bpm: 115, energy: 0.66, danceability: 0.7 },
  'new years eve party': { bpm: 124, energy: 0.82, danceability: 0.82 },
  'party anthems': { bpm: 124, energy: 0.82, danceability: 0.82 },
  'wedding songs': { bpm: 112, energy: 0.66, danceability: 0.78 },
  'birthday party': { bpm: 118, energy: 0.74, danceability: 0.8 },
  'party pop': { bpm: 120, energy: 0.76, danceability: 0.8 },
};

const DEFAULT_PROFILE = { bpm: 120, energy: 0.6, danceability: 0.65 };

// Spelling variants people (and tag databases) use for the same genre.
const GENRE_ALIASES = {
  'hip hop': 'hip-hop', 'hiphop': 'hip-hop', 'rnb': 'r&b', 'r and b': 'r&b', 'randb': 'r&b',
  'dnb': 'drum and bass', 'drum & bass': 'drum and bass', 'drum n bass': 'drum and bass', "drum'n'bass": 'drum and bass',
  'lofi': 'lo-fi', 'lo fi': 'lo-fi', 'chill out': 'chillout', 'chill': 'chillout', 'ukg': 'uk garage',
  'electronica': 'electronic', 'dance': 'electronic', 'nu-disco': 'nu disco', 'techhouse': 'tech house',
  'tech-house': 'tech house', 'deephouse': 'deep house', 'deep-house': 'deep house', 'psy': 'psytrance',
};

/** Normalise a genre tag: lower case, trimmed, aliases resolved ("Hip Hop" → "hip-hop"). */
export function normalizeGenre(genre) {
  const g = String(genre || '').toLowerCase().trim().replace(/\s+/g, ' ');
  return GENRE_ALIASES[g] || g;
}

/** Best profile for one tag: exact match, otherwise the longest known genre contained in the tag. */
function profileFor(genre) {
  const g = normalizeGenre(genre);
  if (GENRE_PROFILES[g]) return GENRE_PROFILES[g];
  let best = null;
  for (const name of Object.keys(GENRE_PROFILES)) {
    if (new RegExp(`(^|[^a-z])${escapeRegExp(name)}([^a-z]|$)`).test(g) && (!best || name.length > best.length)) best = name;
  }
  return best ? GENRE_PROFILES[best] : null;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Estimated { bpm, energy, danceability } from genre tags (average of the recognised ones).
 * Used for YouTube and not-yet-analysed tracks; unknown genres give a neutral dance-music default.
 */
export function estimateFromGenres(genres) {
  const profiles = (Array.isArray(genres) ? genres : [genres]).map(profileFor).filter(Boolean);
  if (!profiles.length) return { ...DEFAULT_PROFILE };
  const avg = (k) => profiles.reduce((s, p) => s + p[k], 0) / profiles.length;
  // Tempo is averaged in the log domain so 85 and 170 BPM don't average to a meaningless 127.
  const ref = profiles[0].bpm;
  const logAvg = profiles.reduce((s, p) => s + Math.log(foldBpm(p.bpm, ref)), 0) / profiles.length;
  return {
    bpm: Math.round(Math.exp(logAvg)),
    energy: round2(avg('energy')),
    danceability: round2(avg('danceability')),
  };
}

const round2 = (x) => Math.round(x * 100) / 100;
