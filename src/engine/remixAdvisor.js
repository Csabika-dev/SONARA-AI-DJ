// Remix advisor (Remix Studio phase 5): decides whether a track would profit from a remix during a set, which kind
// (vocal remix, stem edit or mashup) and which style, and which remixes to prepare ahead of time.
//
// Everything here is pure: no I/O, no clock, no job queue. The session asks, the job queue renders, and only READY
// assets ever become playable candidates, so a deck never waits on a render (the original track plays instead).
// The mashup scorer is injected (`scorePair` / `rankMashups`), so this module does not depend on it.

import { targetAt } from './journey.js';
import { normalizeGenre } from './moods.js';
import { foldBpm } from './tempo.js';

const known = (x) => typeof x === 'number' && Number.isFinite(x);
const clamp01 = (x) => Math.min(1, Math.max(0, x));
const round2 = (x) => Math.round(x * 100) / 100;

/** User levels for `remix.auto`: off (never), suggest (prepare, ask before playing), auto (prepare and play). */
export const REMIX_AUTO_LEVELS = Object.freeze(['off', 'suggest', 'auto']);

/** The nine vocal-remix styles (ids match `normalizeGenre` spellings). */
export const REMIX_STYLES = Object.freeze([
  'house', 'deep house', 'tech house', 'techno', 'melodic techno', 'progressive house', 'drum and bass', 'hip-hop', 'r&b',
]);

/** Typical tempo and energy of each style (energy 0..1). Used by pickStyleForJourney. */
export const STYLE_PROFILES = Object.freeze({
  'house': { bpm: [120, 126], energy: 0.68 },
  'deep house': { bpm: [118, 124], energy: 0.48 },
  'tech house': { bpm: [124, 128], energy: 0.76 },
  'techno': { bpm: [128, 138], energy: 0.88 },
  'melodic techno': { bpm: [120, 126], energy: 0.72 },
  'progressive house': { bpm: [122, 128], energy: 0.62 },
  'drum and bass': { bpm: [170, 176], energy: 0.9 },
  'hip-hop': { bpm: [85, 100], energy: 0.55 },
  'r&b': { bpm: [65, 100], energy: 0.35 },
});

export const DEFAULTS = Object.freeze({
  cooldownMin: 20,        // at least this long between two remixes in a set
  maxPerSet: 6,           // remixes per set at most
  vocalHeavyCoverage: 0.35, // share of the track with vocals from which it counts as vocal-heavy
  mashupMinScore: { suggest: 0.6, auto: 0.75 }, // automatic mode is stricter
  acousticMinGap: 0.25,   // an acoustic track is only remixed when the journey wants this much more energy
  danceMinEnergy: 0.45,   // below this target energy (and without dance genres) nothing is remixed
  shortIntroSec: 8,       // a dance track with vocals and an intro shorter than this gets an extended intro
  safetySec: 30,          // a render must finish this long before the track is needed
  lookahead: 2,           // tracks ahead to prepare (at least 2)
  overlapSec: 20,         // assumed mix overlap between two tracks when computing deadlines
});

// ---------------------------------------------------------------------------------------------------------
// Classification

// Only unambiguous tags: plain 'garage', 'hardcore', 'disco' and 'club' also name rock, punk and soul genres.
const ELECTRONIC = ['house', 'techno', 'trance', 'edm', 'electronic', 'drum and bass', 'dubstep', 'electro', 'uk garage',
  'speed garage', 'future garage', '2-step', 'breakbeat', 'breaks', 'jungle', 'hardstyle', 'psytrance', 'nu disco',
  'italo disco', 'big room', 'dance', 'bass music', 'minimal', 'idm', 'synthwave', 'hardcore techno', 'happy hardcore',
  'gabber', 'eurodance'];
// A band genre in the same tag vetoes the electronic reading ("garage rock", "dance-punk", "industrial metal").
const BAND = ['rock', 'punk', 'metal', 'grunge', 'emo', 'hardcore punk'];
const ACOUSTIC = ['acoustic', 'folk', 'singer-songwriter', 'singer songwriter', 'classical', 'jazz', 'country',
  'unplugged', 'bluegrass', 'blues', 'piano', 'ballad', 'americana'];
const VOCAL = ['pop', 'r&b', 'soul', 'hip-hop', 'rap', 'vocal', 'singer', 'rock', 'indie', 'funk', 'gospel', 'k-pop',
  'latin', 'reggaeton', 'country', 'folk', 'ballad', 'disco'];

const wordHit = (genre, words) => words.some((w) => new RegExp(`(^|[^a-z])${w.replace(/[.*+?^${}()|[\]\\&]/g, '\\$&')}([^a-z]|$)`).test(genre));

/** True when a (normalized) genre tag names electronic, beat-driven music. */
const isElectronicGenre = (g) => wordHit(g, ELECTRONIC) && !wordHit(g, BAND);

function genresOf(track) {
  return (Array.isArray(track?.genres) ? track.genres : []).map(normalizeGenre).filter(Boolean);
}

/** Share of the track covered by vocal regions (0..1), or null when the vocals were never measured. */
export function vocalCoverage(track) {
  const regions = track?.vocalRegions;
  const duration = track?.duration;
  if (!Array.isArray(regions) || !known(duration) || duration <= 0) return null;
  // Merge overlapping regions so nothing is counted twice.
  const list = regions.filter((r) => r && known(r.start) && known(r.end) && r.end > r.start)
    .map((r) => [Math.max(0, r.start), Math.min(duration, r.end)]).filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cur = null;
  for (const [a, b] of list) {
    if (cur && a <= cur[1]) cur[1] = Math.max(cur[1], b);
    else { if (cur) total += cur[1] - cur[0]; cur = [a, b]; }
  }
  if (cur) total += cur[1] - cur[0];
  return clamp01(total / duration);
}

/**
 * What kind of track this is, from its analysis and tags. Missing data never invents certainty:
 * `source` says where each answer came from ('measured' analysis, 'genre' tags or 'unknown').
 * → { vocalHeavy, electronicBeat, acoustic, danceReady, vocalCoverage, source: { vocals, style } }
 */
export function classifyTrack(track) {
  const genres = genresOf(track);
  const analysed = track?.estimated !== true; // estimated = energy/bpm guessed from genre (e.g. YouTube)
  const coverage = vocalCoverage(track);
  const electronicTag = genres.some(isElectronicGenre);
  const acousticTag = genres.some((g) => wordHit(g, ACOUSTIC));
  const vocalTag = genres.some((g) => wordHit(g, VOCAL));
  const instrumentalTag = genres.some((g) => /instrumental|ambient/.test(g));

  let vocalHeavy;
  let vocalsSource;
  if (coverage !== null) { vocalHeavy = coverage >= DEFAULTS.vocalHeavyCoverage; vocalsSource = 'measured'; }
  else if (genres.length) { vocalHeavy = vocalTag && !instrumentalTag; vocalsSource = 'genre'; }
  else { vocalHeavy = false; vocalsSource = 'unknown'; }

  const energy = analysed && known(track?.energy) ? track.energy : null;
  const dance = analysed && known(track?.danceability) ? track.danceability : null;
  const bpm = analysed && known(track?.bpm) ? track.bpm : null;

  const electronicBeat = electronicTag;
  // Without tags, a quiet, undanceable analysed track is treated as acoustic; never from estimates.
  const acoustic = !electronicTag && (acousticTag || (!genres.length && energy !== null && dance !== null && energy < 0.35 && dance < 0.4));
  const steadyTempo = bpm !== null && foldBpm(bpm, 124) >= 115 && foldBpm(bpm, 124) <= 135;
  const danceReady = electronicBeat || (dance !== null && dance >= 0.65 && steadyTempo && !acoustic);

  const styleSource = genres.length ? 'genre' : (energy !== null ? 'measured' : 'unknown');
  return {
    vocalHeavy, electronicBeat, acoustic, danceReady,
    vocalCoverage: coverage === null ? null : round2(coverage),
    source: { vocals: vocalsSource, style: styleSource },
  };
}

// ---------------------------------------------------------------------------------------------------------
// Style choice

const STYLE_ALIASES = [['progressive', 'progressive house'], ['melodic', 'melodic techno'], ['deep', 'deep house'],
  ['tech house', 'tech house'], ['jungle', 'drum and bass'], ['rap', 'hip-hop'], ['soul', 'r&b']];

function styleFromGenre(genre) {
  const g = normalizeGenre(genre);
  if (REMIX_STYLES.includes(g)) return g;
  // Longest style name contained in the tag ("melodic techno" before "techno").
  const byLength = [...REMIX_STYLES].sort((a, b) => b.length - a.length);
  const hit = byLength.find((s) => wordHit(g, [s]));
  if (hit) return hit;
  const alias = STYLE_ALIASES.find(([w]) => wordHit(g, [w]));
  return alias ? alias[1] : null;
}

/**
 * One of the nine styles that fits the journey target ({ energy, bpm: [lo, hi], genres }) and the source track.
 * A style named by the journey's genres wins; otherwise energy and tempo decide, with a penalty for styles whose
 * tempo would stretch the source vocal by more than 12 % (half/double time accepted).
 */
export function pickStyleForJourney(target, track) {
  for (const g of Array.isArray(target?.genres) ? target.genres : []) {
    const s = styleFromGenre(g);
    if (s) return s;
  }
  const energy = known(target?.energy) ? target.energy : known(track?.energy) ? track.energy : 0.6;
  const [lo, hi] = Array.isArray(target?.bpm) ? target.bpm : [];
  const targetBpm = known(lo) && known(hi) ? (lo + hi) / 2 : null;
  const srcBpm = known(track?.bpm) && track.bpm > 0 ? track.bpm : null;
  const trackGenres = genresOf(track);
  const urban = trackGenres.some((g) => wordHit(g, ['hip-hop', 'rap', 'trap']));
  const smooth = trackGenres.some((g) => wordHit(g, ['r&b', 'soul', 'neo soul']));

  let best = null;
  for (const style of REMIX_STYLES) {
    const p = STYLE_PROFILES[style];
    const mid = (p.bpm[0] + p.bpm[1]) / 2;
    let score = 1 - Math.abs(energy - p.energy) / 0.4;
    if (targetBpm) {
      const folded = foldBpm(targetBpm, mid);
      const off = folded >= p.bpm[0] && folded <= p.bpm[1] ? 0 : Math.min(Math.abs(folded - p.bpm[0]), Math.abs(folded - p.bpm[1])) / mid;
      score -= off * 6 + (folded !== targetBpm ? 0.35 : 0); // the journey's own tempo matters, folding is a fallback
    }
    if (srcBpm) {
      const stretch = Math.abs(foldBpm(srcBpm, mid) / mid - 1);
      if (stretch > 0.12) score -= (stretch - 0.12) * 4;
    }
    if (urban && style === 'hip-hop') score += 0.3;
    if (smooth && style === 'r&b') score += 0.3;
    if (!best || score > best.score + 1e-9) best = { style, score };
  }
  return best.style;
}

// ---------------------------------------------------------------------------------------------------------
// Same song across originals and remixes

const norm = (s) => String(s || '').toLowerCase().replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

/** Ids of the originals a track is made from: its remix sources (plain ids or mashup { trackId, role }), or itself. */
export function rootIds(track) {
  const sources = Array.isArray(track?.remix?.sources) ? track.remix.sources
    .map((s) => (s && typeof s === 'object' ? s.trackId : s)).filter((s) => s != null).map(String) : [];
  if (sources.length) return sources;
  return track?.id != null ? [String(track.id)] : [];
}

/** True when a and b are (made from) the same song: shared remix sources, same id, or same artist + title. */
export function sameSong(a, b) {
  if (!a || !b) return false;
  const ra = rootIds(a);
  const rb = new Set(rootIds(b));
  if (ra.some((id) => rb.has(id))) return true;
  if (a.remix || b.remix) return false; // remixes are matched by their sources only (titles say "Remix")
  const ka = norm(a.title) ? `${norm(a.artist)}|${norm(a.title)}` : null;
  const kb = norm(b.title) ? `${norm(b.artist)}|${norm(b.title)}` : null;
  return ka !== null && ka === kb;
}

/** Candidates that are not the same song as anything in `played` (current track and history). */
export function excludeRepeats(candidates, played) {
  const heard = (Array.isArray(played) ? played : []).filter(Boolean);
  return (Array.isArray(candidates) ? candidates : []).filter((c) => c && !heard.some((h) => sameSong(c, h)));
}

// ---------------------------------------------------------------------------------------------------------
// Readiness

const isReadyAsset = (t) => !!t?.remix && t.remix.status === 'ready' && !t.unplayable;

/**
 * The playable candidates: originals always (the fallback), remix assets only when READY. Ready assets made from a
 * candidate are added next to it (`remixOf` = the original's id). `readyAssets` is the list of ready remix tracks.
 * `played` (current track and history) drops every remix asset made from a song already heard, so a mashup whose
 * OTHER source was played never brings it back. Recommended pipeline: eligibleAssets(excludeRepeats(c, played),
 * ready, played); originals are not filtered here, that is excludeRepeats' job.
 */
export function eligibleAssets(candidates, readyAssets = [], played = []) {
  const heard = (Array.isArray(played) ? played : []).filter(Boolean);
  const fresh = (a) => !heard.some((h) => sameSong(a, h));
  const ready = new Map();
  for (const a of Array.isArray(readyAssets) ? readyAssets : []) if (isReadyAsset(a) && a.id != null) ready.set(String(a.id), a);
  const out = [];
  const seen = new Set();
  const push = (t) => { const id = String(t.id); if (!seen.has(id)) { seen.add(id); out.push(t); } };
  for (const c of Array.isArray(candidates) ? candidates : []) {
    if (!c || c.id == null) continue;
    if (c.remix) {
      if (isReadyAsset(c) && ready.has(String(c.id)) && fresh(c)) push(c);
      continue;
    }
    push(c);
    for (const a of ready.values()) if (rootIds(a).includes(String(c.id)) && fresh(a)) push({ ...a, remixOf: String(c.id) });
  }
  return out;
}

/** The ready asset for this track and decision (same kind and, when given, the same style or preset), or null. */
export function findReadyAsset(track, readyAssets, { kind, style, preset, partnerId } = {}) {
  const id = track?.id != null ? String(track.id) : null;
  if (!id) return null;
  return (Array.isArray(readyAssets) ? readyAssets : []).find((a) => {
    if (!isReadyAsset(a) || !rootIds(a).includes(id)) return false;
    if (kind && a.remix.kind !== kind) return false;
    if (style && a.remix.style && a.remix.style !== style) return false;
    if (preset && a.remix.preset && a.remix.preset !== preset) return false;
    if (partnerId && !rootIds(a).includes(String(partnerId))) return false;
    return true;
  }) || null;
}

/**
 * Seconds a render would take (mirrors server/remix/jobs.js: separation at `speed` audio seconds per second, ×4 for
 * high quality, plus render time). Cached stems skip separation. null when the speed is unknown.
 */
export function estimateRenderSec({ duration, speed, kind = 'vocal-remix', stemsCached = false, quality = 'fast', sources = 1 } = {}) {
  if (!known(duration) || duration <= 0) return null;
  const render = kind === 'stem-edit' ? duration / 40 + 5 : duration / 20 + 10;
  if (stemsCached) return Math.round(render);
  if (!known(speed) || speed <= 0) return null;
  return Math.round((duration / speed) * (quality === 'high' ? 4 : 1) * Math.max(1, sources) + render);
}

// ---------------------------------------------------------------------------------------------------------
// The decision

const none = (reasons) => ({ action: 'none', reasons });

function resolveTarget(ctx) {
  if (ctx.target) return ctx.target;
  if (ctx.journey?.segments?.length) return targetAt(ctx.journey, ctx.elapsedMin ?? 0, ctx.intensity ?? 0.5);
  return null;
}

function bestMashup(track, ctx, minScore) {
  const pool = (Array.isArray(ctx.pool) ? ctx.pool : []).filter((p) => p && !p.remix && !sameSong(p, track) && !p.unplayable);
  let best = null;
  const consider = (inst, res) => {
    if (!inst || !res || res.ok === false || !known(res.score) || res.score < minScore) return;
    if (!best || res.score > best.score) best = { partner: inst, score: res.score, reasons: Array.isArray(res.reasons) ? res.reasons : [] };
  };
  if (typeof ctx.scorePair === 'function') {
    for (const inst of pool) {
      let res;
      try { res = ctx.scorePair(track, inst); } catch { res = null; }
      consider(inst, res);
    }
  } else if (typeof ctx.rankMashups === 'function') {
    let ranked;
    try { ranked = ctx.rankMashups([track, ...pool], { vocalId: track.id }); } catch { ranked = null; }
    for (const r of Array.isArray(ranked) ? ranked : []) {
      const vocal = r?.vocal ?? r?.vocalTrack;
      const inst = r?.inst ?? r?.instrumental ?? r?.instTrack;
      if (vocal && String(vocal.id) === String(track.id) && pool.some((p) => p.id === inst?.id)) consider(inst, r);
    }
  }
  return best;
}

/**
 * Should `ctx.track` be remixed before it plays? Pure.
 * ctx: {
 *   track, level ('off'|'suggest'|'auto'),
 *   target | { journey, elapsedMin, intensity },  (journey segment and progress through targetAt)
 *   now, lastRemixAt (ms or null), remixesThisSet, cooldownMin, maxPerSet,
 *   readyAssets (ready remix tracks), stemsCached (bool, for ctx.track), stemsCachedFor(track) (optional, any track),
 *   runtime: { installed|ready, speed }, quality, secondsUntilNeeded,
 *   pool + scorePair(vocal, inst) | rankMashups(pool, opts)  (optional, for mashups)
 * }
 * → { action: 'none'|'vocal-remix'|'stem-edit'|'mashup', style?, preset?, partner?, score?, ready, needsRender,
 *     estimateSec, confirm, optional, asset?, reasons[] }
 */
export function shouldRemix(ctx = {}) {
  const level = REMIX_AUTO_LEVELS.includes(ctx.level) ? ctx.level : 'off';
  const track = ctx.track;
  if (level === 'off') return none(['Automatic remixing is off']);
  if (!track || track.id == null) return none(['No track']);
  if (track.remix) return none(['Already a remix']);
  if (track.provider && track.provider !== 'local') return none(['Only tracks from your music folder can be remixed']);

  const cooldownMin = known(ctx.cooldownMin) ? ctx.cooldownMin : DEFAULTS.cooldownMin;
  const maxPerSet = known(ctx.maxPerSet) ? ctx.maxPerSet : DEFAULTS.maxPerSet;
  if ((ctx.remixesThisSet || 0) >= maxPerSet) return none([`Remix limit for this set reached (${maxPerSet})`]);
  if (known(ctx.lastRemixAt) && known(ctx.now) && ctx.now - ctx.lastRemixAt < cooldownMin * 60000) {
    const left = Math.ceil((cooldownMin * 60000 - (ctx.now - ctx.lastRemixAt)) / 60000);
    return none([`Last remix too recent (${left} min of cooldown left)`]);
  }

  const target = resolveTarget(ctx);
  const cls = classifyTrack(track);
  const reasons = [];
  if (target) reasons.push(`Journey segment ${target.segmentIndex ?? 0} (${Math.round((target.progress ?? 0) * 100)} %)`);

  // Does the journey call for a dance version at all?
  const targetEnergy = known(target?.energy) ? target.energy : null;
  // Only real electronic tags count; aliases ('soul' -> r&b, 'rap' -> hip-hop, 'deep') never override a calm target.
  const targetDance = (Array.isArray(target?.genres) ? target.genres : []).some((g) => isElectronicGenre(normalizeGenre(g)));
  if (targetEnergy !== null && targetEnergy < DEFAULTS.danceMinEnergy && !targetDance) {
    return none([...reasons, 'The journey is calm here: the original fits better']);
  }
  const gap = targetEnergy !== null && known(track.energy) && track.estimated !== true ? targetEnergy - track.energy : null;

  // Pick the kind of remix from what the track is.
  let proposal = null;
  if (cls.electronicBeat && !cls.vocalHeavy) {
    return none([...reasons, 'Already an electronic track: kept as it is']);
  }
  if (cls.electronicBeat && cls.vocalHeavy) {
    const introEnd = track.structure?.introEnd;
    // analysis stores beatInterval at the top level; an estimated bpm (genre guess) is no beat grid.
    const gridded = known(track.beatInterval) || known(track.structure?.beatInterval) || (known(track.bpm) && track.estimated !== true);
    if (known(introEnd) && introEnd < DEFAULTS.shortIntroSec && gridded) {
      proposal = { action: 'stem-edit', preset: 'extended-intro', why: 'Dance track with vocals and a short intro: extended intro for a cleaner mix-in' };
    } else {
      return none([...reasons, 'Dance track with vocals: mixes well as it is']);
    }
  } else if (cls.vocalHeavy || cls.acoustic) {
    const minScore = DEFAULTS.mashupMinScore[level] ?? DEFAULTS.mashupMinScore.auto;
    const mash = cls.vocalHeavy && !cls.acoustic ? bestMashup(track, ctx, minScore) : null;
    if (mash) {
      proposal = { action: 'mashup', partner: mash.partner, score: round2(mash.score),
        why: `Compatible pair with "${mash.partner.title || mash.partner.id}" (score ${round2(mash.score)})`, extra: mash.reasons.slice(0, 3) };
    } else if (cls.acoustic) {
      if (gap === null || gap < DEFAULTS.acousticMinGap) {
        return none([...reasons, 'Acoustic track and the energy already fits: the original plays']);
      }
      proposal = { action: 'vocal-remix', style: pickStyleForJourney(target, track), optional: true,
        why: `Acoustic track, the journey wants more energy (+${round2(gap)})` };
    } else {
      proposal = { action: 'vocal-remix', style: pickStyleForJourney(target, track),
        why: cls.source.vocals === 'measured' ? `Vocal-heavy (${Math.round(cls.vocalCoverage * 100)} % vocals)` : 'Vocal track (from its genre)' };
    }
  } else {
    const why = cls.source.vocals === 'unknown' && cls.source.style === 'unknown' ? 'Not enough analysis to judge this track' : 'No remix would help this track';
    return none([...reasons, why]);
  }
  reasons.push(proposal.why);
  if (proposal.style) reasons.push(`Style: ${proposal.style}`);
  if (gap !== null && Math.abs(gap) >= 0.1) reasons.push(gap > 0 ? 'Raises the energy towards the target' : 'Brings the energy down towards the target');
  if (proposal.extra) reasons.push(...proposal.extra);

  // Is it ready, or can it be ready in time?
  const asset = findReadyAsset(track, ctx.readyAssets, {
    kind: proposal.action, style: proposal.style, preset: proposal.preset, partnerId: proposal.partner?.id,
  });
  const result = {
    action: proposal.action,
    ...(proposal.style ? { style: proposal.style } : {}),
    ...(proposal.preset ? { preset: proposal.preset } : {}),
    ...(proposal.partner ? { partner: proposal.partner, score: proposal.score } : {}),
    optional: proposal.optional === true,
    confirm: level === 'suggest',
    reasons,
  };
  // Automatic mode does not take optional remixes on its own, not even ready ones.
  if (level === 'auto' && result.optional) return none([...reasons, 'Optional remix: only suggested, not automatic']);
  if (asset) return { ...result, ready: true, needsRender: false, estimateSec: 0, asset, reasons: [...reasons, 'Remix is ready'] };

  const rt = ctx.runtime || {};
  const available = rt.installed === true || rt.ready === true;
  if (!available) return none([...reasons, 'The remix engine is not set up: the original plays']);
  const duration = known(track.duration) ? track.duration : null;
  // Separation is counted for every source whose stems are not cached (a mashup needs both).
  const cachedFor = (t) => { try { return typeof ctx.stemsCachedFor === 'function' && ctx.stemsCachedFor(t) === true; } catch { return false; } };
  const srcs = proposal.action === 'mashup' ? [track, proposal.partner] : [track];
  const uncached = srcs.filter((t, i) => !((i === 0 && ctx.stemsCached === true) || cachedFor(t))).length;
  const estimateSec = estimateRenderSec({
    duration: proposal.action === 'mashup' ? Math.max(duration ?? 0, proposal.partner?.duration ?? 0) || null : duration,
    speed: rt.speed, kind: proposal.action, stemsCached: uncached === 0, quality: ctx.quality, sources: uncached,
  });
  if (estimateSec === null) return none([...reasons, 'Render time unknown (engine speed or track length missing): the original plays']);
  if (known(ctx.secondsUntilNeeded) && estimateSec + DEFAULTS.safetySec > ctx.secondsUntilNeeded) {
    return none([...reasons, `Not enough time to render (about ${estimateSec} s, needed in ${Math.round(ctx.secondsUntilNeeded)} s): the original plays`]);
  }
  return { ...result, ready: false, needsRender: true, estimateSec };
}

// ---------------------------------------------------------------------------------------------------------
// Lookahead

/**
 * Prepare requests for the next tracks (at least 2), so renders finish before the track is needed.
 * session: { queue: [Track] (upcoming, in order), now (ms), position: { remainingSec } of the current track }
 * ctx: the shouldRemix ctx without track/secondsUntilNeeded (journey/elapsedMin are advanced per track),
 *      plus lookahead (default 2), overlapSec.
 * → [{ trackId, track, index, deadline (ms), secondsUntilNeeded, decision }] for tracks that need a render, in
 *   play order. Planned remixes count towards the cap and the cooldown of the tracks after them.
 */
export function planLookahead(session = {}, ctx = {}) {
  const queue = (Array.isArray(session.queue) ? session.queue : []).filter(Boolean);
  const depth = Math.max(DEFAULTS.lookahead, Math.floor(known(ctx.lookahead) ? ctx.lookahead : DEFAULTS.lookahead));
  const overlap = known(ctx.overlapSec) ? ctx.overlapSec : DEFAULTS.overlapSec;
  const now = known(session.now) ? session.now : known(ctx.now) ? ctx.now : 0;
  let untilSec = Math.max(0, known(session.position?.remainingSec) ? session.position.remainingSec - overlap : 0);
  let remixes = ctx.remixesThisSet || 0;
  let lastRemixAt = known(ctx.lastRemixAt) ? ctx.lastRemixAt : null;
  const requests = [];

  for (let i = 0; i < Math.min(depth, queue.length); i++) {
    const track = queue[i];
    const playAt = now + untilSec * 1000;
    const decision = shouldRemix({
      ...ctx, track, now: playAt, lastRemixAt, remixesThisSet: remixes, secondsUntilNeeded: untilSec,
      elapsedMin: known(ctx.elapsedMin) ? ctx.elapsedMin + untilSec / 60 : undefined,
      stemsCached: typeof ctx.stemsCachedFor === 'function' ? ctx.stemsCachedFor(track) === true : ctx.stemsCached,
    });
    if (decision.action !== 'none') {
      remixes += 1;
      lastRemixAt = playAt;
      if (decision.needsRender) {
        requests.push({ trackId: String(track.id), track, index: i, deadline: Math.round(playAt - DEFAULTS.safetySec * 1000), secondsUntilNeeded: Math.round(untilSec), decision });
      }
    }
    const length = known(track.duration) && track.duration > 0 ? track.duration : 240;
    untilSec += Math.max(30, length - overlap);
  }
  return requests;
}
