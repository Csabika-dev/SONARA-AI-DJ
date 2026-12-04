// Pre-listen orchestration (YT Music MAIN world): while the live deck plays, the next track is played at 2x
// on the idle, silent deck, recorded from its pre-fader tap and analysed in the analyzer frame.
// 2x without pitch correction, recorded at the context rate R, is the original audio at R / 2 (one real second
// holds two track seconds), so the deck sends segments whose sampleRate is per TRACK second and analyzeTrack
// sees the real track.

import { CMD } from '../shared/protocol.js';
import { unplayable } from '../../../src/providers/common.js';

export const HEAD_SEC = 45;
export const TAIL_SEC = 75;
const SPEED = 2;
const LOAD_OVERHEAD_SEC = 10;
const PARTIAL_NEEDS_SEC = 70; // (45 + 75) / 2 = 60 s of playback + load/seek overhead
// Tail of the playing track (75 / 2 ≈ 38 s + overhead), then a partial pre-listen of the next one (70 s),
// plus the 20 s margin: only worth starting with at least this much of the live track left.
export const TAIL_NEEDS_SEC = 48 + PARTIAL_NEEDS_SEC + 20;

/**
 * A tail-only analysis (the playing track's last TAIL_SEC seconds, already shifted onto the track's time
 * axis): fold the beat grid back to the first BAR of the track (the tempo is constant in the music this mixes,
 * and phrases count from the start of the track) and mark it partial. analyzeTrack's beatOffset is a downbeat,
 * so the fold is by whole bars (4 beats): folding by one beat would put the "downbeat" on a random beat of the
 * bar. The intro was not heard: 0.
 */
export function tailOnlyAnalysis(a, tailStart) {
  if (!a) return a;
  const beat = a.beatInterval > 0 ? a.beatInterval : a.bpm > 0 ? 60 / a.bpm : 0;
  const bar = 4 * beat;
  const bo = Number.isFinite(a.beatOffset) ? a.beatOffset : tailStart;
  const folded = bar > 0 ? Math.round((((bo % bar) + bar) % bar) * 1000) / 1000 : bo;
  return { ...a, beatOffset: folded, partial: true, structure: { ...(a.structure || {}), introEnd: 0, partial: true, tailStart } };
}

/**
 * Refine the head's beat grid with the tail's: both are anchored on downbeats of the same constant-tempo
 * track, so the whole number of beats between the two anchors gives a beat interval accurate over the whole
 * track (the head alone, 0.1-BPM resolution over 45 s, drifts by up to ~0.15 beat by the outro). Only when the
 * two tempos agree within 1 % and the beat count is unambiguous; otherwise null.
 */
export function refineGrid(head, tail, tailStart) {
  const hb = head?.beatInterval > 0 ? head.beatInterval : head?.bpm > 0 ? 60 / head.bpm : 0;
  const tb = tail?.beatInterval > 0 ? tail.beatInterval : tail?.bpm > 0 ? 60 / tail.bpm : 0;
  if (!(hb > 0) || !(tb > 0) || !Number.isFinite(head.beatOffset) || !Number.isFinite(tail.beatOffset)) return null;
  if (Math.abs(tb / hb - 1) > 0.01) return null;
  const span = tailStart + tail.beatOffset - head.beatOffset;
  if (!(span > 0)) return null;
  const n = Math.round(span / hb);
  // The head's own drift over the span must be well under half a beat, or n could be off by one.
  if (n < 4 || Math.abs(span / hb - n) > 0.35) return null;
  const beatInterval = span / n;
  if (Math.abs(beatInterval / hb - 1) > 0.005) return null;
  return { beatInterval: Math.round(beatInterval * 1e6) / 1e6, bpm: Math.round((60 / beatInterval) * 1000) / 1000 };
}

/**
 * 'full' when playing the whole track at 2x (duration/2 + 10 s) fits in the live deck's remaining time minus
 * `margin`; 'partial' (first 45 s + last 75 s) when 70 s fit; otherwise 'none'.
 */
export function choosePrelistenMode({ trackDuration, timeLeftSec, margin = 20 }) {
  const budget = (Number(timeLeftSec) || 0) - margin;
  const dur = trackDuration > 0 ? trackDuration : 240;
  if (dur / SPEED + LOAD_OVERHEAD_SEC <= budget) return 'full';
  if (dur > HEAD_SEC + TAIL_SEC && PARTIAL_NEEDS_SEC <= budget) return 'partial';
  if (dur <= HEAD_SEC + TAIL_SEC && dur / SPEED + LOAD_OVERHEAD_SEC <= budget) return 'full';
  return 'none';
}

const num = (v) => (Number.isFinite(v) ? v : undefined);

/**
 * Merge the analyses of the head segment [0, headDuration] and the tail segment [tailStart, duration] into
 * one Analysis (ARCHITECTURE §3 shape). Tempo, key, beat grid and intro come from the head (the beat grid
 * must be anchored at the start of the track); the outro and late drops/breakdowns come from the tail.
 */
export function mergePartial(head, tail, { tailStart, duration }) {
  if (!head) throw new Error('mergePartial: head analysis required');
  const dur = duration > 0 ? duration : (tailStart || 0) + (tail?.duration || 0);
  const ts = Number.isFinite(tailStart) ? tailStart : Math.max(0, dur - (tail?.duration || 0));
  const headDur = head.duration || 0;
  const hs = head.structure || {};
  const tsr = tail?.structure || {};
  const shift = (x) => Math.round((x + ts) * 1000) / 1000;

  const drops = [
    ...(hs.drops || []).filter((d) => Number.isFinite(d) && d < headDur),
    ...(tsr.drops || []).filter(Number.isFinite).map(shift),
  ].filter((d, i, arr) => arr.indexOf(d) === i && d < dur);
  const breakdowns = [
    ...(hs.breakdowns || []).filter((b) => b && b.end <= headDur),
    ...(tsr.breakdowns || []).filter((b) => b && Number.isFinite(b.start)).map((b) => ({ start: shift(b.start), end: shift(b.end) })),
  ];
  let outroStart = num(tsr.outroStart) !== undefined ? shift(tsr.outroStart) : dur;
  if (!(outroStart > headDur) || outroStart > dur) outroStart = Math.max(ts, Math.min(dur, outroStart));
  const introEnd = num(hs.introEnd) !== undefined && hs.introEnd < headDur ? hs.introEnd : 0;

  const tailWeight = tail ? Math.min(1, (tail.duration || 0) / Math.max(1, headDur + (tail.duration || 0))) : 0;
  const mix = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? a * (1 - tailWeight) + b * tailWeight : Number.isFinite(a) ? a : b);
  // Beat grid: head anchor + a beat interval measured across head and tail (see refineGrid). When the tempos
  // disagree, keep the tail's own grid for the outro (used while this track is the out deck).
  const grid = tail ? refineGrid(head, tail, ts) : null;
  const tailBeat = tail?.beatInterval > 0 ? tail.beatInterval : tail?.bpm > 0 ? 60 / tail.bpm : 0;
  const outroGrid = !grid && tailBeat > 0 && Number.isFinite(tail?.beatOffset)
    ? { beatInterval: tailBeat, beatOffset: shift(tail.beatOffset), from: ts }
    : undefined;

  return {
    ...head,
    ...(grid ? { bpm: grid.bpm, beatInterval: grid.beatInterval } : {}),
    duration: Math.round(dur * 1000) / 1000,
    energy: mix(head.energy, tail?.energy),
    danceability: head.danceability,
    loudness: head.loudness ?? tail?.loudness ?? null,
    waveform: mergeWaveform(head.waveform, tail?.waveform, { headDur, tailStart: ts, duration: dur }),
    structure: {
      ...hs,
      introEnd,
      outroStart: Math.round(outroStart * 1000) / 1000,
      drops: drops.sort((a, b) => a - b),
      breakdowns: breakdowns.sort((a, b) => a.start - b.start),
      phraseBeats: hs.phraseBeats || tsr.phraseBeats || 32,
      ...(grid ? { beatInterval: grid.beatInterval } : {}),
      ...(outroGrid ? { outroGrid } : {}),
      sections: undefined,
      partial: true,
    },
    partial: true,
  };
}

/** 200-point overview: head and tail where measured, linear between them. */
export function mergeWaveform(headWave, tailWave, { headDur, tailStart, duration, points = 200 }) {
  if (!Array.isArray(headWave) || !headWave.length || !(duration > 0)) return Array.isArray(headWave) ? headWave : null;
  const sample = (wave, frac) => wave[Math.min(wave.length - 1, Math.max(0, Math.round(frac * (wave.length - 1))))];
  const tailLen = duration - tailStart;
  const hasTail = Array.isArray(tailWave) && tailWave.length && tailLen > 0;
  const headEnd = sample(headWave, 1);
  const tailBegin = hasTail ? sample(tailWave, 0) : headEnd;
  const out = [];
  for (let i = 0; i < points; i++) {
    const t = (i / (points - 1)) * duration;
    let v;
    if (headDur > 0 && t <= headDur) v = sample(headWave, t / headDur);
    else if (hasTail && t >= tailStart) v = sample(tailWave, (t - tailStart) / tailLen);
    else {
      const span = Math.max(1e-6, tailStart - headDur);
      const x = Math.max(0, Math.min(1, (t - headDur) / span));
      v = headEnd + (tailBegin - headEnd) * x;
    }
    out.push(Math.round(v * 1000) / 1000);
  }
  return out;
}

/**
 * @param {{
 *   decks: { send(deck, type, payload, { timeoutMs }) → Promise<any> },
 *   analyzer: { analyze(samples: Float32Array, sampleRate: number) → Promise<Analysis> },
 *   getIdleDeck: () => 'A'|'B'|null,
 *   getLiveTimeLeft: () => number,     // seconds left on the live deck (0 when nothing plays)
 *   log?: (level, message) => void,
 *   onState?: (state) => void,         // { deck, videoId, phase: 'listening'|'analysing'|'done'|'failed', mode }
 * }} deps
 */
export function createPrelistener({ decks, analyzer, getIdleDeck, getLiveTimeLeft, log = () => {}, onState = () => {} }) {
  if (!decks || !analyzer) throw new Error('createPrelistener: decks and analyzer are required');
  // One pre-listen at a time: the idle deck is a single resource, so jobs queue.
  let chain = Promise.resolve();
  let pending = 0;

  function analyze(track, opts = {}) {
    pending++;
    const job = chain.then(() => analyzeNow(track, opts));
    chain = job.catch(() => {});
    return job.finally(() => {
      pending--;
    });
  }

  async function analyzeNow(track, { signal, mode: wanted } = {}) {
    const videoId = track?.videoId || track?.id;
    if (!videoId || signal?.aborted) return null;
    const deck = getIdleDeck?.();
    if (!deck) return null;
    const timeLeftSec = getLiveTimeLeft?.() ?? 0;
    // 'tail' (the playing track's own outro) only when the next track's pre-listen still fits afterwards.
    const mode = wanted === 'tail'
      ? (timeLeftSec >= TAIL_NEEDS_SEC ? 'tail' : 'none')
      : choosePrelistenMode({ trackDuration: track.duration, timeLeftSec });
    if (mode === 'none') return null;
    return run(deck, videoId, track, mode, signal);
  }

  async function run(deck, videoId, track, mode, signal) {
    const dur = track.duration > 0 ? track.duration : 300;
    const listenSec = mode === 'full' ? dur / SPEED : mode === 'tail' ? TAIL_SEC / SPEED : (HEAD_SEC + TAIL_SEC) / SPEED;
    const timeoutMs = Math.round(listenSec * 1000 + 30000);
    const onAbort = () => {
      decks.send(deck, CMD.PRELISTEN_ABORT, {}, { timeoutMs: 5000 }).catch(() => {});
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    onState({ deck, videoId, phase: 'listening', mode });
    let res;
    try {
      res = await decks.send(deck, CMD.PRELISTEN, { videoId, mode, head: HEAD_SEC, tail: TAIL_SEC }, { timeoutMs });
    } catch (err) {
      onState({ deck, videoId, phase: 'failed', mode });
      // The deck may still be pre-listening (it never answered): stop it, or it would keep the deck busy and
      // its late cleanup would race the next command.
      if (err?.code === 'TIMEOUT') onAbort();
      if (err?.code === 'UNPLAYABLE') throw unplayable(`YouTube can't play "${track.title || videoId}" here: ${err.message}`, err);
      log('warn', `Pre-listen of "${track.title || videoId}" failed (${err?.message || err}); using estimates`);
      return null;
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
    }
    if (signal?.aborted) return null;
    const segments = Array.isArray(res?.segments) ? res.segments.map(toSegment).filter(Boolean) : [];
    if (!segments.length) {
      onState({ deck, videoId, phase: 'failed', mode });
      return null;
    }
    onState({ deck, videoId, phase: 'analysing', mode });
    try {
      let analysis;
      if (segments.length === 1 || mode === 'full') {
        const s = segments[0];
        analysis = shiftAnalysis(await analyzer.analyze(s.samples, s.sampleRate), s.start);
        if (res.duration > 0) analysis = { ...analysis, duration: Math.round(res.duration * 1000) / 1000 };
        if (mode === 'tail') analysis = tailOnlyAnalysis(analysis, s.start);
      } else {
        const [h, t] = segments;
        const head = shiftAnalysis(await analyzer.analyze(h.samples, h.sampleRate), h.start);
        const tail = await analyzer.analyze(t.samples, t.sampleRate);
        analysis = mergePartial(head, tail, { tailStart: t.start, duration: res.duration || track.duration });
      }
      onState({ deck, videoId, phase: 'done', mode });
      return analysis;
    } catch (err) {
      onState({ deck, videoId, phase: 'failed', mode });
      log('warn', `Analysis of "${track.title || videoId}" failed (${err?.message || err}); using estimates`);
      return null;
    }
  }

  return { analyze, isBusy: () => pending > 0 };
}

/**
 * Move an analysis of a segment that began at track time `start` onto the track's time axis (beat grid,
 * intro/outro, drops, breakdowns, sections and duration).
 */
export function shiftAnalysis(a, start) {
  if (!a || !(start > 0.0005)) return a;
  const r = (x) => Math.round((x + start) * 1000) / 1000;
  const s = a.structure || {};
  return {
    ...a,
    duration: Number.isFinite(a.duration) ? r(a.duration) : a.duration,
    beatOffset: Number.isFinite(a.beatOffset) ? r(a.beatOffset) : a.beatOffset,
    structure: {
      ...s,
      introEnd: Number.isFinite(s.introEnd) ? r(s.introEnd) : s.introEnd,
      outroStart: Number.isFinite(s.outroStart) ? r(s.outroStart) : s.outroStart,
      drops: Array.isArray(s.drops) ? s.drops.filter(Number.isFinite).map(r) : s.drops,
      breakdowns: Array.isArray(s.breakdowns) ? s.breakdowns.map((b) => ({ ...b, start: r(b.start), end: r(b.end) })) : s.breakdowns,
      sections: Array.isArray(s.sections) ? s.sections.map((x) => ({ ...x, start: r(x.start), end: r(x.end) })) : s.sections,
    },
  };
}

function toSegment(s) {
  if (!s) return null;
  const samples = s.samples instanceof Float32Array ? s.samples : s.samples instanceof ArrayBuffer ? new Float32Array(s.samples) : null;
  if (!samples || !samples.length || !(s.sampleRate > 0)) return null;
  return { start: Number(s.start) || 0, samples, sampleRate: s.sampleRate };
}
