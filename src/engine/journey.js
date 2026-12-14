// The energy journey: how a set moves over time (genres, energy and tempo per segment).
// Built from a mood preset, from Claude's JourneySpec, or from free text with a deterministic keyword parser.

import { getMood, estimateFromGenres, normalizeGenre } from './moods.js';
import {
  HUNGARIAN_THEME_SYNONYMS, detectTheme, isSongGenre, stripThemeWords, themeBpmFor, themeGenres, themeIsHungarian,
  themeQueries,
} from '../ai/themes.js';

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const clamp01 = (x) => clamp(x, 0, 1);
const lerp = (a, b, t) => a + (b - a) * t;
const round3 = (x) => Math.round(x * 1000) / 1000;
const num = (x, fallback) => (Number.isFinite(Number(x)) && x !== null && x !== '' ? Number(x) : fallback);

const BPM_MIN = 60;
const BPM_MAX = 200;
const MAX_GENRES = 8;
const MAX_QUERIES = 12;

// After the planned duration the set keeps going with a gentle wave around the final energy.
const AFTER_WAVE_AMPLITUDE = 0.07;
const AFTER_WAVE_PERIOD_MIN = 16;

// ---------------------------------------------------------------------------------------------------------
// Mood presets → Journey

// Energy key-points per shape as [share, energyAt(s, p, e)] pairs. Each segment goes from the previous
// point to this one. The small dips are "breathers": a DJ releases the floor briefly before the next push.
const SHAPES = {
  build: (s, p, e) => [
    [0.2, lerp(s, p, 0.45)], // warm-up
    [0.3, lerp(s, p, 0.85)], // build
    [0.08, lerp(s, p, 0.7)], // breather
    [0.27, p],               // peak
    [0.15, e],               // ease out
  ],
  plateau: (s, p, e) => [
    [0.12, p],
    [0.33, p],
    [0.05, p - 0.06],        // tiny breather, the floor never empties
    [0.06, p],
    [0.32, p],
    [0.12, e],
  ],
  wave: (s, p, e) => {
    const mid = (s + p) / 2;
    return [[0.18, p], [0.14, mid], [0.2, p], [0.14, mid], [0.2, p], [0.14, e]];
  },
  steady: (s, p, e) => [[0.3, (s + p) / 2], [0.4, p], [0.3, e]],
  descend: (s, p, e) => [[0.25, p], [0.35, (p + e) / 2], [0.4, e]],
};

/** Journey for a preset mood id (unknown ids use the generic `custom` preset). */
export function journeyFromMood(moodId, { durationMin = 60 } = {}) {
  const mood = getMood(moodId) || getMood('custom');
  const { start, peak, end } = mood.energy;
  const points = (SHAPES[mood.shape] || SHAPES.steady)(start, peak, end);
  const energies = [start, ...points.map((p) => p[1])];
  const eMin = Math.min(...energies);
  const eMax = Math.max(...energies);

  let from = 0;
  let prev = start;
  const segments = points.map(([share, target], i) => {
    const seg = {
      from, to: i === points.length - 1 ? 1 : from + share,
      genres: [...mood.genres],
      energy: [round3(clamp01(prev)), round3(clamp01(target))],
      bpm: bpmWindow(mood.bpm, ((prev + target) / 2 - eMin) / (eMax - eMin || 1)),
    };
    from = seg.to;
    prev = target;
    return seg;
  });

  return {
    moodId: getMood(moodId) ? moodId : 'custom',
    label: mood.label,
    durationMin: clamp(num(durationMin, 60), 5, 24 * 60),
    segments: segments.map(roundSegment),
    familiarity: mood.familiarity,
    searchQueries: [...mood.queries],
  };
}

// Higher energy sits in the upper part of the mood's tempo range: tempo rises with the journey.
function bpmWindow([lo, hi], relEnergy) {
  const span = hi - lo;
  const low = lo + clamp01(relEnergy) * 0.4 * span;
  return [Math.round(low), Math.round(low + 0.6 * span)];
}

function roundSegment(seg) {
  return { ...seg, from: round3(seg.from), to: round3(seg.to) };
}

// ---------------------------------------------------------------------------------------------------------
// JourneySpec (Claude or parser) → Journey

/** Validate and clamp a JourneySpec into a Journey. Invalid specs fall back to the mood preset. */
export function journeyFromSpec(spec, { moodId = 'custom', text, durationMin = 60 } = {}) {
  const fallback = journeyFromMood(moodId, { durationMin });
  const rawSegments = Array.isArray(spec?.segments) ? spec.segments.filter((s) => s && typeof s === 'object') : [];
  if (!rawSegments.length) return withText(fallback, text);

  const shares = rawSegments.map((s) => Math.max(0, num(s.share, 0)));
  const total = shares.reduce((a, b) => a + b, 0);
  const normalized = total > 0 ? shares.map((s) => s / total) : shares.map(() => 1 / shares.length);

  let from = 0;
  const segments = rawSegments.map((s, i) => {
    const to = i === rawSegments.length - 1 ? 1 : clamp01(from + normalized[i]);
    const seg = cleanSegment(s, from, to, fallback.segments[0]);
    from = to;
    return seg;
  });

  const journey = {
    moodId,
    label: cleanString(spec.label, 60) || fallback.label,
    durationMin: fallback.durationMin,
    segments: segments.filter((s) => s.to > s.from || segments.length === 1).map(roundSegment),
    familiarity: clamp01(num(spec.familiarity, fallback.familiarity)),
    searchQueries: cleanQueries(spec.searchQueries, segments),
  };
  return withText(journey, text);
}

function cleanSegment(s, from, to, fallbackSeg) {
  const genres = cleanGenres(s.genres);
  const estimate = estimateFromGenres(genres.length ? genres : fallbackSeg.genres);
  let lo = clamp(num(s.bpmMin, estimate.bpm * 0.95), BPM_MIN, BPM_MAX);
  let hi = clamp(num(s.bpmMax, estimate.bpm * 1.05), BPM_MIN, BPM_MAX);
  if (lo > hi) [lo, hi] = [hi, lo];
  const e0 = clamp01(num(s.energyStart, estimate.energy));
  const e1 = clamp01(num(s.energyEnd, e0));
  return {
    from, to,
    genres: genres.length ? genres : [...fallbackSeg.genres],
    energy: [round3(e0), round3(e1)],
    bpm: [Math.round(lo), Math.round(hi)],
  };
}

function cleanGenres(genres) {
  if (!Array.isArray(genres)) return [];
  const out = [];
  for (const g of genres) {
    if (typeof g !== 'string') continue;
    const n = normalizeGenre(g).slice(0, 40);
    if (n && !out.includes(n)) out.push(n);
  }
  return out.slice(0, MAX_GENRES);
}

function cleanString(s, max) {
  return typeof s === 'string' ? s.trim().slice(0, max) : '';
}

function cleanQueries(queries, segments) {
  const list = Array.isArray(queries) ? queries.map((q) => cleanString(q, 80)).filter(Boolean) : [];
  if (!list.length) for (const seg of segments) list.push(...seg.genres);
  return [...new Set(list)].slice(0, MAX_QUERIES);
}

function withText(journey, text) {
  const t = cleanString(text, 500);
  return t ? { ...journey, text: t } : journey;
}

// ---------------------------------------------------------------------------------------------------------
// Target at a point in time

/**
 * What the set should sound like `elapsedMin` minutes in.
 * intensity 0.5 = as planned; every 0.1 away from it shifts energy by 0.05 (±0.25 at the extremes).
 */
export function targetAt(journey, elapsedMin, intensity = 0.5) {
  const segs = journey.segments;
  const duration = journey.durationMin || 60;
  const t = Math.max(0, num(elapsedMin, 0));
  const p = t / duration;
  const offset = (clamp01(num(intensity, 0.5)) - 0.5) * 0.5;

  let index;
  let energy;
  if (p >= 1) {
    // Never stop: breathe gently around where the journey ended.
    index = segs.length - 1;
    const base = segs[index].energy[1];
    const phase = ((t - duration) / AFTER_WAVE_PERIOD_MIN) * 2 * Math.PI;
    energy = base + AFTER_WAVE_AMPLITUDE * Math.sin(phase);
  } else {
    index = Math.max(0, segs.findIndex((s) => p >= s.from && p < s.to));
    const seg = segs[index];
    const local = seg.to > seg.from ? (p - seg.from) / (seg.to - seg.from) : 1;
    energy = lerp(seg.energy[0], seg.energy[1], smoothstep(local));
  }
  const seg = segs[index];
  return {
    energy: round3(clamp01(energy + offset)),
    bpm: [...seg.bpm],
    genres: [...seg.genres],
    segmentIndex: index,
    progress: round3(clamp01(p)),
  };
}

/**
 * Where in the night a moment `elapsedMin` minutes in lies, for planning how big a mix may be (performance.js):
 * { phase, level 0..1 (0 = the quietest the evening gets, 1 = its peak, less so for a journey that stays calm) }.
 * phase: 'peak', 'before' (the peak begins within PEAK_SOON_MIN: keep something in hand), 'steady' (a journey
 * without a real high point), otherwise 'on the way'.
 */
export function setMoment(journey, elapsedMin) {
  if (!journey?.segments?.length) return null;
  const duration = journey.durationMin || 60;
  const at = (min) => targetAt(journey, min).energy;
  const curve = Array.from({ length: 41 }, (_, i) => at((duration * i) / 40.001));
  const low = Math.min(...curve), high = Math.max(...curve);
  const energy = at(elapsedMin);
  if (high - low < STEADY_RANGE) return { phase: 'steady', level: round3(clamp01(0.25 + energy / 2)) };
  const heat = (min) => clamp01((at(min) - low) / (high - low));
  const now = heat(elapsedMin);
  let phase = 'on the way';
  if (now >= PEAK_HEAT) phase = 'peak';
  else for (let m = 1; m <= PEAK_SOON_MIN && phase !== 'before'; m++) if (heat(elapsedMin + m) >= PEAK_HEAT) phase = 'before';
  return { phase, level: round3((now + energy) / 2) };
}

const STEADY_RANGE = 0.15;
const PEAK_HEAT = 0.85;
const PEAK_SOON_MIN = 6;

// Ease in/out so energy changes feel like a DJ riding a curve rather than a straight ramp.
function smoothstep(x) {
  const c = clamp01(x);
  return c * c * (3 - 2 * c);
}

// ---------------------------------------------------------------------------------------------------------
// Free text → JourneySpec (deterministic fallback when Claude is unavailable)

// Genre phrases (longest first when matching). Values are canonical genre tags.
const GENRE_LEXICON = [
  ['melodic house', ['melodic house', 'progressive house']],
  ['melodic techno', ['melodic techno']],
  ['hard techno', ['hard techno', 'industrial techno']],
  ['industrial', ['industrial techno']],
  ['minimal', ['minimal techno']],
  ['deep house', ['deep house']],
  ['tech house', ['tech house']],
  ['progressive', ['progressive house']],
  ['afro house', ['afro house']],
  ['tropical', ['tropical house']],
  ['big room', ['big room', 'edm']],
  ['drum and bass', ['drum and bass']],
  ['drum & bass', ['drum and bass']],
  ['dnb', ['drum and bass']],
  ['jungle', ['jungle', 'drum and bass']],
  ['dubstep', ['dubstep']],
  ['trance', ['trance']],
  ['techno', ['techno']],
  ['house', ['house']],
  ['edm', ['edm']],
  ['electro', ['electro house']],
  ['disco', ['disco', 'nu disco']],
  ['funk', ['funk']],
  ['garage', ['uk garage']],
  ['hip hop', ['hip-hop']],
  ['hip-hop', ['hip-hop']],
  ['rap', ['rap', 'hip-hop']],
  ['trap', ['trap']],
  ['r&b', ['r&b']],
  ['rnb', ['r&b']],
  ['soul', ['soul', 'neo soul']],
  ['jazz', ['jazz']],
  ['lo-fi', ['lo-fi', 'chillhop']],
  ['lofi', ['lo-fi', 'chillhop']],
  ['ambient', ['ambient']],
  ['downtempo', ['downtempo']],
  ['synthwave', ['synthwave']],
  ['pop', ['pop', 'dance pop']],
  ['indie', ['indie electronic', 'indie']],
  ['reggaeton', ['reggaeton']],
  ['afrobeats', ['afrobeats']],
  ['latin', ['latin', 'reggaeton']],
  ['breakbeat', ['breakbeat']],
].sort((a, b) => b[0].length - a[0].length);

// Feeling words → energy and, when no genre is named, genres that carry that feeling.
const FEELINGS = [
  { words: ['late-night drive', 'late night drive', 'night drive', 'night-drive', 'road trip', 'driving at night'],
    energy: 0.5, genres: ['synthwave', 'deep house', 'melodic techno', 'downtempo'], drive: true },
  { words: ['never loses momentum', 'non-stop', 'nonstop', 'keep it going', 'no breaks', 'relentless', 'momentum'],
    energy: 0.85, momentum: true },
  { words: ['high-energy', 'high energy', 'energetic', 'intense', 'banging', 'bangers', 'hard', 'heavy', 'peak time',
    'peak-time', 'hype', 'wild', 'pumping', 'rave', 'powerful', 'aggressive', 'fast'], energy: 0.88 },
  { words: ['workout', 'gym', 'running', 'run', 'cardio'], energy: 0.88, genres: ['edm', 'tech house', 'drum and bass'] },
  { words: ['club', 'dance floor', 'dancefloor', 'party', 'night out'], energy: 0.78, genres: ['tech house', 'house', 'techno'] },
  { words: ['groovy', 'groove', 'funky'], energy: 0.65, genres: ['house', 'disco', 'funk'] },
  { words: ['happy', 'sunny', 'summer', 'uplifting', 'feel-good', 'feel good', 'beach', 'sunset'],
    energy: 0.65, genres: ['house', 'disco', 'tropical house'] },
  { words: ['dark', 'hypnotic', 'underground'], energy: 0.62, genres: ['melodic techno', 'minimal techno'] },
  { words: ['late-night', 'late night', 'midnight', 'after hours', 'afterhours', 'night'],
    energy: 0.5, genres: ['deep house', 'minimal techno', 'downtempo'] },
  { words: ['deep'], energy: 0.5, genres: ['deep house'] },
  { words: ['sad', 'melancholic', 'melancholy', 'emotional', 'bittersweet', 'rainy'],
    energy: 0.4, genres: ['melodic techno', 'indie electronic', 'downtempo'] },
  { words: ['focus', 'study', 'studying', 'work', 'working', 'concentrate', 'coding'], energy: 0.3, genres: ['lo-fi', 'ambient'] },
  { words: ['chill', 'chilled', 'calm', 'relaxed', 'relaxing', 'mellow', 'soft', 'gentle', 'laid-back', 'laid back',
    'cozy', 'cosy', 'easy', 'sunday', 'smooth', 'quiet'], energy: 0.3, genres: ['chillout', 'downtempo', 'lo-fi'] },
  { words: ['sleep', 'sleepy', 'meditation', 'ambient'], energy: 0.15, genres: ['ambient'] },
];

// Default genres for an energy level when the text names none (a DJ's ladder from chill to peak time).
function genresForEnergy(e) {
  if (e < 0.38) return ['chillout', 'downtempo', 'lo-fi'];
  if (e < 0.55) return ['deep house', 'melodic house'];
  if (e < 0.7) return ['house', 'melodic techno'];
  if (e < 0.85) return ['tech house', 'techno'];
  return ['techno', 'tech house'];
}

const UP_WORDS = /\b(build|builds|building|climb|climbing|rise|rising|ramp|ramping|grow|growing|more|harder|faster|higher|intens|up\b|peak|escalat)/;
const DOWN_WORDS = /\b(wind(?:ing)? down|calm(?:er)? down|cool(?:ing)? down|slow(?:er|ing)? down|down\b|softer|slower|less|end (?:soft|calm|chill)|come down)/;
const GRADUAL_WORDS = /\b(gradual|gradually|slowly|steadily|eventually|over time|step by step|little by little)\b/;

// "start with X … build into Y", "begin X then move to Y", "from X to Y".
const PHASE_PATTERNS = [
  /\b(?:start|begin|open|kick off|starting|beginning)(?:\s+(?:with|off|on|in|out))?\s+(.+?)\s*[,;.]?\s+(?:and\s+)?(?:then\s+)?(?:(?:gradually|slowly|steadily|eventually|later)\s+)?(?:build|move|go|transition|evolve|end|finish|shift|climb|ramp|get|turn|drift|wind|head|progress|switch|take|bring|lead)\w*\s+(?:it\s+)?(?:up\s+|down\s+)?(?:into|to|towards|toward|with|in|more|at|on)?\s*(.+)$/,
  /\bfrom\s+(.+?)\s+(?:to|into|towards)\s+(.+)$/,
];

// Hungarian vibe words → the English words the parser above understands (SONARA's UI is English and Hungarian).
// Each entry is a word stem: any Hungarian suffix after it is part of the match ("nyugis" also covers "nyugisan",
// "technó" covers "technóval", "technóba"). Longer phrases come first. Matching is on whole words with Hungarian
// letters, so English text never changes.
const HU_LETTERS = 'a-záéíóöőúüű';
const HUNGARIAN_SYNONYMS = [
  // phases and direction: "kezdj nyugisan, aztán fokozatosan építkezz technóig"
  ['kezdj(?:ük|en|jen)?', 'start with'], ['kezdés(?:nek|ként)?', 'start with'], ['indíts(?:uk|unk)?', 'start with'],
  ['induljon', 'start with'], ['induljunk', 'start with'], ['eleinte', 'start with'], ['először', 'start with'],
  ['aztán', 'then move to'], ['majd', 'then move to', true], ['utána', 'then move to', true], ['később', 'later'], ['végül', 'eventually'],
  ['fokozatosan', 'gradually'], ['lépésről lépésre', 'step by step'], ['apránként', 'little by little'],
  ['lassan', 'slowly'], ['egyenletesen', 'steadily'],
  ['építkezz(?:en|ünk|ünk)?', 'build'], ['építkezés', 'build'], ['építsd fel', 'build'], ['építs fel', 'build'],
  ['épüljön fel', 'build'], ['épüljön', 'build'], ['fokozd', 'build up'], ['fokozódjon', 'build up'],
  ['pörgesd fel', 'build up'], ['pörögjön fel', 'build up'], ['menjen át', 'move to'], ['váltson át', 'move to'],
  ['vezesd le', 'wind down'], ['levezetés', 'wind down'], ['nyugodjon le', 'calm down'], ['lassuljon le', 'slow down'],
  ['csendesedjen el', 'wind down'], ['lecsendesedés', 'wind down'],
  // "egyre …-abb/-ebb" (more and more …) is how Hungarian says "build up"; softer comparatives are handled first.
  ['egyre inkább', 'build up', true], ['egyre', 'build up', true],
  ['megállás nélkül', 'non-stop'], ['végig pörögjön', 'non-stop'], ['ne álljon le', 'non-stop'], ['lendület', 'momentum'],
  // feelings
  ['késő esti', 'late night'], ['késő este', 'late night'], ['késő éjjeli', 'late night'], ['késő éjszakai', 'late night'],
  ['éjszakai autózás', 'night drive'], ['éjszak[aá]', 'late night'], ['éjjel', 'late night'], ['éjfél', 'midnight'],
  ['hajnali', 'after hours'], ['autózás', 'road trip'], ['est[eéi]', 'night', true],
  // comparatives ("pörgősebb" = more high-energy; "lazább" = more relaxed) before their base stems
  ['pörgősebb', 'more high energy'], ['keményebb', 'harder heavy'], ['durvább', 'harder heavy'], ['gyorsabb', 'faster fast'],
  ['intenzívebb', 'more intense'], ['energikusabb', 'more energetic'], ['bulisabb', 'more party'],
  ['laz[aá]bb', 'softer chill'], ['nyugisabb', 'softer chill'], ['nyugodtabb', 'softer calm'], ['lágyabb', 'softer'],
  ['csendesebb', 'softer quiet'], ['lassabb', 'slower'],
  ['nyugis', 'chill'], ['nyugi', 'chill'], ['nyugodt', 'calm'], ['laz[aá]', 'chill'], ['lazulós', 'chill'], ['chilles', 'chill'],
  ['relaxálós', 'relaxing'], ['pihentető', 'relaxing'], ['lágy', 'soft'], ['csendes', 'quiet'], ['kényelmes', 'cozy'],
  ['pörgős', 'high energy'], ['pörgés', 'high energy'], ['pörög', 'high energy'], ['energikus', 'energetic'],
  ['bulis', 'party'], ['buli', 'party'], ['házibuli', 'party'], ['tánc', 'dance floor'], ['táncol', 'dance floor'],
  ['kemény techno', 'hard techno'], ['kemény technó', 'hard techno'], ['keménytechno', 'hard techno'], ['kemény', 'hard'], ['durva', 'hard'],
  ['brutális', 'banging'], ['intenzív', 'intense'], ['gyors', 'fast'], ['vad', 'wild', true], ['vadul', 'wild'],
  ['groove-os', 'groovy'], ['grooveos', 'groovy'], ['funkys', 'funky'],
  ['vidám', 'happy'], ['napos', 'sunny'], ['napsütéses', 'sunny'], ['nyári', 'summer'], ['nyár', 'summer'],
  ['strand(?:on|ra|ol|os|ra)', 'beach'], ['naplement[eé]', 'sunset'], ['felemelő', 'uplifting'],
  ['sötét', 'dark'], ['hipnotikus', 'hypnotic'], ['mély', 'deep'],
  ['szomorú', 'sad'], ['melankolikus', 'melancholic'], ['érzelmes', 'emotional'], ['keserédes', 'bittersweet'], ['esős', 'rainy'],
  ['fókusz', 'focus'], ['koncentrál', 'focus'], ['tanul', 'study'], ['munká', 'work'], ['munka', 'work'], ['kódol', 'coding'],
  ['alvás', 'sleep'], ['alváshoz', 'sleep'], ['meditáció', 'meditation'],
  ['edzés', 'workout'], ['futás', 'running'], ['konditerem', 'gym'],
  ['slágerek', 'hits'], ['sláger', 'hits'], ['ismert', 'popular'], ['ismeretlen', 'unknown'], ['új zenék', 'new music'],
  // genre spellings Hungarian text uses
  ['technó', 'techno'], ['hiphop', 'hip hop'], ['háusz', 'house'], ['diszkó', 'disco'], ['dzsessz', 'jazz'], ['dzsungel', 'jungle'],
  ['transz', 'trance'], ['popzene', 'pop'], ['elektronikus', 'electro'],
  // seasonal and occasion themes ("karácsonyi zenék" = Christmas songs; src/ai/themes.js)
  ...HUNGARIAN_THEME_SYNONYMS,
  // postpositions with no meaning for the parser ("techno felé" = towards techno)
  ['felé', ' '], ['irányába', ' '], ['zenével', ' '], ['zen[eé]', ' '], ['és', 'and', true],
].sort((a, b) => b[0].length - a[0].length)
  .map(([stem, en, exact]) => [new RegExp(`(^|[^${HU_LETTERS}])${stem}${exact ? '' : `[${HU_LETTERS}-]*`}(?=[^${HU_LETTERS}]|$)`, 'g'), en]);

const HU_EGYRE_SOFTER = new RegExp(`(^|[^${HU_LETTERS}])egyre(?: inkább)?(?=\\s+(?:laz[aá]bb|nyugisabb|nyugodtabb|lágyabb|csendesebb|lassabb|halkabb)(?:[^${HU_LETTERS}]|$))`, 'g');

/**
 * Hungarian vibe text → the English words parseMoodText understands, or null when nothing Hungarian was found.
 * Exported for tests.
 */
export function translateHungarianVibe(raw) {
  let out = String(raw || '');
  // "egyre lazább" (more and more relaxed) winds down; every other "egyre …" builds up (table below).
  const softer = out.replace(HU_EGYRE_SOFTER, (m, pre) => `${pre}wind down to`);
  let changed = softer !== out;
  out = softer;
  for (const [re, en] of HUNGARIAN_SYNONYMS) {
    re.lastIndex = 0;
    if (!re.test(out)) continue;
    re.lastIndex = 0;
    out = out.replace(re, (m, pre) => `${pre}${en}`);
    changed = true;
  }
  return changed ? out.replace(/\s+/g, ' ').replace(/\s+([,;.])/g, '$1').trim() : null;
}

/** Deterministic text → JourneySpec. Handles genres, feelings, "start X … build into Y", momentum and intensity words. */
export function parseMoodText(text) {
  const original = String(text || '').toLowerCase().replace(/[“”„"]/g, '').replace(/\s+/g, ' ').trim();
  const hungarian = translateHungarianVibe(original);
  const raw = hungarian ?? original;
  // A seasonal or occasion theme ("christmas songs") shapes genres, tempo, familiarity and queries.
  const theme = detectTheme(raw);
  const phases = splitPhases(raw);
  const familiarity = familiarityFrom(raw);
  // Each part keeps its own theme: "start with deep house and build into christmas songs" opens with plain deep house.
  let themes = phases ? phases.map(detectTheme) : [theme];
  if (theme && !themes.some(Boolean)) themes = themes.map(() => theme);
  const parts = phases
    ? [analysePhrase(phases[0], '', themes[0]), analysePhrase(phases[1], phases[1], themes[1])]
    : [analysePhrase(raw, '', theme)];
  const spec = phases ? twoPhaseSpec(parts[0], parts[1], raw) : singlePhaseSpec(parts[0], raw);
  const themed = parts.filter((p) => p.theme);
  const allThemed = themed.length === parts.length;
  const named = themed.flatMap((p) => p.named);
  spec.familiarity = familiarity ?? (themed.length
    ? (named.length || !allThemed ? 0.6 : themed[0].theme.familiarity)
    : spec.familiarity);
  // Hungarian text keeps the listener's own words as the label (the phases are in the translated words).
  spec.label = labelFrom(text, hungarian === null ? phases : null);
  // Descriptive words stay with the phase they were said about ("energetic techno", not "energetic melodic house").
  const words = phases ? [phases[0], phases[0], phases[1]] : spec.segments.map(() => raw);
  if (!themed.length) {
    spec.searchQueries = queriesFor(spec.segments, words);
    return spec;
  }
  const hu = (th) => themeIsHungarian(th, original);
  if (allThemed && parts.every((p) => p.theme === parts[0].theme)) {
    spec.searchQueries = themedQueries(parts[0].theme, parts, hu(parts[0].theme));
    return spec;
  }
  // Two parts, only one themed (or two different themes): each part brings its own searches, in playing order.
  const ends = [spec.segments[0], spec.segments.at(-1)];
  const perPart = parts.map((p, i) => (p.theme ? themedQueries(p.theme, [p], hu(p.theme)) : queriesFor([ends[i]], [phases[i]])));
  spec.searchQueries = [...new Set(perPart.flatMap((q) => q.slice(0, 6)))].slice(0, MAX_QUERIES);
  return spec;
}

// Famous songs of the theme for phases without a named genre, remixes for phases with one ("christmas house").
function themedQueries(theme, parts, hungarian) {
  const pure = parts.filter((p) => !p.named.length);
  const named = [...new Set(parts.flatMap((p) => p.named))];
  const energy = pure.length ? pure.reduce((a, p) => a + (p.energy ?? theme.energy), 0) / pure.length : theme.energy;
  const songs = pure.length ? themeQueries(theme, { energy, hungarian }) : [];
  const remixes = named.length ? themeQueries(theme, { named }) : [];
  if (!songs.length || !remixes.length) return [...songs, ...remixes].slice(0, MAX_QUERIES);
  return [...new Set([...songs.slice(0, 6), ...remixes.slice(0, 6)])].slice(0, MAX_QUERIES);
}

/**
 * A theme named in the text ("Christmas songs") must survive an AI plan. When the plan ignored the theme
 * (e.g. a model answered with house and melodic techno), the deterministic themed plan replaces it; when the
 * plan kept the theme, it gains the theme's song queries, its wide tempo window and crowd-pleaser familiarity.
 * Specs for texts without a theme are returned unchanged.
 */
export function applyThemeToSpec(spec, text) {
  const theme = detectTheme(text);
  if (!theme || !spec || !Array.isArray(spec.segments) || !spec.segments.length) return spec;
  const parsed = parseMoodText(text);
  const segs = spec.segments.filter((s) => s && typeof s === 'object');
  const themedSegment = (s) => detectTheme((Array.isArray(s.genres) ? s.genres : []).join(' , ')) === theme;
  const queries = Array.isArray(spec.searchQueries) ? spec.searchQueries.filter((q) => typeof q === 'string') : [];
  const themedQueries = queries.filter((q) => detectTheme(q) === theme);
  const pureTheme = parsed.segments.every((s) => themeBpmFor(s.genres));
  // For a pure theme ("Christmas songs") the plan's genres must carry it: a house plan with two Christmas searches
  // would still select house at house tempos.
  const kept = segs.some(themedSegment) || (!pureTheme && themedQueries.length >= 2);
  if (!kept) return parsed;
  const segments = segs.map((s) => {
    const wide = themeBpmFor(s.genres);
    if (!wide || !Number.isFinite(s.bpmMin) || !Number.isFinite(s.bpmMax)) return { ...s };
    return { ...s, bpmMin: Math.min(s.bpmMin, wide[0]), bpmMax: Math.max(s.bpmMax, wide[1]) };
  });
  const familiarity = Number.isFinite(spec.familiarity) ? spec.familiarity : parsed.familiarity;
  return {
    ...spec,
    segments,
    familiarity: pureTheme ? Math.max(familiarity, 0.7) : familiarity,
    searchQueries: [...new Set([...queries.slice(0, 8), ...parsed.searchQueries])].slice(0, MAX_QUERIES),
  };
}

function splitPhases(raw) {
  for (const re of PHASE_PATTERNS) {
    const m = re.exec(raw);
    if (m && m[1].trim() && m[2].trim()) return [m[1].trim(), m[2].replace(/[.!?]+$/, '').trim()];
  }
  return null;
}

/** Genres, energy and flags implied by a phrase. Energy is null when nothing in it hints at a level. */
function analysePhrase(phrase, directionText = '', theme = null) {
  const genres = [];
  let rest = ` ${theme ? stripThemeWords(theme, phrase) : phrase} `;
  for (const [word, tags] of GENRE_LEXICON) {
    const re = new RegExp(`(^|[^a-z&])${escapeRegExp(word)}(?=[^a-z]|$)`);
    if (re.test(rest)) {
      for (const t of tags) if (!genres.includes(t)) genres.push(t);
      rest = rest.replace(re, '$1 ');
    }
  }

  const energies = [];
  const feelingGenres = [];
  const flags = { momentum: false, drive: false };
  for (const f of FEELINGS) {
    const hit = f.words.find((w) => new RegExp(`(^|[^a-z])${escapeRegExp(w)}(?=[^a-z]|$)`).test(rest));
    if (!hit) continue;
    rest = rest.replace(hit, ' ');
    energies.push(f.energy);
    if (f.genres) feelingGenres.push(...f.genres);
    if (f.momentum) flags.momentum = true;
    if (f.drive) flags.drive = true;
  }

  // The strongest feeling wins: "energetic techno" is about energy even if "dark" is also mentioned.
  let energy = energies.length ? energies.reduce((a, b) => (Math.abs(b - 0.5) > Math.abs(a - 0.5) ? b : a)) : null;
  if (directionText && energy === null) {
    if (UP_WORDS.test(directionText)) energy = 0.85;
    else if (DOWN_WORDS.test(directionText)) energy = 0.3;
  }
  if (energy === null && genres.length) energy = estimateFromGenres(genres).energy;
  if (theme) {
    // A theme brings its own songs; a named genre becomes the theme's flavour of it ("christmas house").
    // Song styles ("christmas pop", "christmas jazz") are the theme's own songs; only dance genres count as named.
    energy ??= theme.energy;
    return {
      genres: themeGenres(theme, genres, energy).slice(0, MAX_GENRES),
      energy, theme, styles: genres, named: genres.filter((g) => !isSongGenre(g)), ...flags,
    };
  }
  const finalGenres = genres.length ? genres : [...new Set(feelingGenres)];
  return { genres: finalGenres.slice(0, MAX_GENRES), energy, theme: null, named: genres, ...flags };
}

function twoPhaseSpec(a, b, raw) {
  let eA = a.energy ?? 0.45;
  let eB = b.energy ?? eA;
  // Respect the direction the text asks for, even if the words alone don't imply enough of a change.
  const up = UP_WORDS.test(raw) && !DOWN_WORDS.test(raw);
  const down = DOWN_WORDS.test(raw) && !UP_WORDS.test(raw);
  if (up && eB < eA + 0.2) eB = Math.min(0.95, eA + 0.3);
  if (down && eB > eA - 0.15) eB = Math.max(0.15, eA - 0.25);
  // A build needs room to climb: open warmer than the genre's typical peak-time energy.
  if (up && a.energy !== null) eA = Math.min(eA, eB - 0.3);
  eA = clamp01(eA);
  eB = clamp01(eB);
  // A themed part picks its tags at its final energy ("christmas party" for a part that was pushed up to a peak).
  const ends = (p, e) => (p.theme ? themeGenres(p.theme, p.styles, e).slice(0, MAX_GENRES) : p.genres);
  const gA = a.genres.length ? ends(a, eA) : genresForEnergy(eA);
  const gB = b.genres.length ? ends(b, eB) : genresForEnergy(eB);
  // The bridge mixes both ends plus what sits between them on the energy ladder (chill → house → techno); between
  // two parts of the same theme it stays in the theme.
  const mid = (eA + eB) / 2;
  const sameTheme = a.theme && a.theme === b.theme;
  const between = sameTheme ? themeGenres(a.theme, [], mid) : Math.abs(eB - eA) >= 0.3 ? genresForEnergy(mid) : [];
  const bridge = [...new Set([...gA.slice(0, 2), ...between, ...gB.slice(0, 2)])];
  // "Gradually" spends longer in the bridge; otherwise the switch happens faster.
  const shares = GRADUAL_WORDS.test(raw) ? [0.3, 0.4, 0.3] : [0.4, 0.2, 0.4];
  return {
    segments: [
      segmentSpec(shares[0], gA, eA, lerp(eA, eB, 0.25)),
      segmentSpec(shares[1], bridge, lerp(eA, eB, 0.25), lerp(eA, eB, 0.75)),
      segmentSpec(shares[2], gB, lerp(eA, eB, 0.75), eB),
    ],
    familiarity: 0.3,
  };
}

function singlePhaseSpec(a, raw) {
  const e = clamp01(a.energy ?? 0.6);
  const genres = a.genres.length ? a.genres : genresForEnergy(e);
  if (a.momentum) {
    // Never let the floor drop: ramp quickly, hold, push a little further, never dip more than 0.05.
    const hold = Math.max(e, 0.8);
    return {
      segments: [
        segmentSpec(0.12, genres, hold - 0.05, hold),
        segmentSpec(0.5, genres, hold, Math.min(0.97, hold + 0.04)),
        segmentSpec(0.38, genres, Math.min(0.97, hold + 0.04), Math.min(0.97, hold + 0.06)),
      ],
      familiarity: 0.4,
    };
  }
  if (a.drive) {
    // A drive is steady and hypnotic: small, slow undulations.
    return {
      segments: [
        segmentSpec(0.3, genres, e - 0.05, e + 0.03),
        segmentSpec(0.4, genres, e + 0.03, e + 0.08),
        segmentSpec(0.3, genres, e + 0.08, e - 0.05),
      ],
      familiarity: 0.25,
    };
  }
  if (UP_WORDS.test(raw) && !DOWN_WORDS.test(raw)) {
    const start = Math.max(0.2, e - 0.3);
    return {
      segments: [
        segmentSpec(0.35, genres, start, lerp(start, e, 0.5)),
        segmentSpec(0.4, genres, lerp(start, e, 0.5), e),
        segmentSpec(0.25, genres, e, e),
      ],
      familiarity: 0.3,
    };
  }
  // Default: a wave around the requested level so the set breathes.
  return {
    segments: [
      segmentSpec(0.25, genres, e - 0.1, e),
      segmentSpec(0.25, genres, e, e + 0.08),
      segmentSpec(0.25, genres, e + 0.08, e - 0.02),
      segmentSpec(0.25, genres, e - 0.02, e + 0.05),
    ],
    familiarity: 0.35,
  };
}

function segmentSpec(share, genres, energyStart, energyEnd) {
  const { bpm } = estimateFromGenres(genres);
  // Wider tempo window when genres span different tempos (e.g. a bridge between house and techno).
  const bpms = genres.map((g) => estimateFromGenres([g]).bpm);
  // Seasonal songs (christmas pop …) span a wide range of tempos: never force a club window on them.
  const wide = themeBpmFor(genres) || [Infinity, -Infinity];
  const lo = Math.min(bpm * 0.95, wide[0], ...bpms.map((b) => b * 0.97));
  const hi = Math.max(bpm * 1.05, wide[1], ...bpms.map((b) => b * 1.03));
  return {
    share,
    genres: [...genres],
    energyStart: round3(clamp01(energyStart)),
    energyEnd: round3(clamp01(energyEnd)),
    bpmMin: Math.round(clamp(lo, BPM_MIN, BPM_MAX)),
    bpmMax: Math.round(clamp(hi, BPM_MIN, BPM_MAX)),
  };
}

function familiarityFrom(raw) {
  if (/\b(hits|popular|classics|anthems|sing-?along|well[- ]known|everyone knows|crowd pleasers?)\b/.test(raw)) return 0.75;
  if (/\b(underground|deep cuts|obscure|discover|unknown|fresh|new music)\b/.test(raw)) return 0.1;
  return null;
}

function labelFrom(text, phases) {
  if (phases) return `${capitalize(phases[0])} → ${phases[1]}`.slice(0, 60);
  const t = String(text || '').trim().replace(/[.!?]+$/, '');
  return t ? capitalize(t).slice(0, 60) : 'Custom';
}

function queriesFor(segments, phraseTexts) {
  const queries = [];
  for (const [i, seg] of segments.entries()) {
    const adjective = /\b(dark|melodic|energetic|deep|uplifting|groovy|hypnotic|driving)\b/.exec(phraseTexts[i] || '')?.[1];
    for (const g of seg.genres.slice(0, 2)) {
      queries.push(adjective && !g.includes(adjective) ? `${adjective} ${g}` : g);
      queries.push(g);
    }
  }
  return [...new Set(queries)].slice(0, 8);
}

const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
