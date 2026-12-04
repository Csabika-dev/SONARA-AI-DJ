// Catalog for YouTube capture mode (CONTRACTS §6).
//
// Discovery is the YouTube Music search (youtubeCatalog). `prepare(track)` measures the track with a pre-listen on
// the idle deck: the deck tab loads the video with its fader closed (the captured audio only reaches the recorder,
// never the mix), plays it at 2× with preservesPitch = false and records the capture. Playing 2× without pitch
// correction is plain time compression (x_rec(t) = x(2t)), so recorded sample n is the track at 2n / recordRate:
// the recording IS the original track sampled at recordRate / 2. `analyze(samples, recordRate / 2)` therefore
// returns the real BPM, key and structure in half the listening time. (CONTRACTS §6 says `2 * recordRate`; that
// would report 4× the BPM and a quarter of the duration, see the test "analysed on the track timeline".)
//
// Full pass when the live track leaves enough time (duration / 2 + 20 s); otherwise a partial pass (first 60 s +
// last 60 s) whose structure is marked `partial`. An ad interrupting a recording restarts that part. Full analyses
// are cached on the server under `yt-<videoId>`. The video stays loaded on the deck, so the performer's `load` only
// has to cue it.

import { createYouTubeCatalog } from './youtubeCatalog.js';
import { unplayable, mergeAnalysis } from './common.js';

const DEFAULTS = Object.freeze({
  partialSeconds: 60, // each window of a partial pass, in track seconds
  marginSeconds: 20, // a full pass needs duration / 2 + this much left on the live track
  maxRestarts: 3, // ad interruptions per window before giving up on the analysis
  startTimeoutMs: 20000, // deck must start playing within this
  adTimeoutMs: 150000, // an ad must end within this
  loadTimeoutMs: 20000,
  endGuardSeconds: 1, // the deck agent pauses just before the end of a video
  minWindowSeconds: 8, // shorter recordings can't give a tempo
});

const SILENCE_PEAK = 1e-4;
const TRACK_LOAD_ERRORS = new Set(['UNAVAILABLE', 'LOAD_TIMEOUT', 'PLAYBACK_ERROR', 'UNEXPECTED_VIDEO', 'BAD_REQUEST']);
const TRACK_EVENTS = new Set(['unavailable', 'playback_error', 'load_timeout', 'unexpected_video']);
/** Errors after which the track is still playable, only not measured: keep the genre estimates. */
const ANALYSIS_ERRORS = new Set(['AD_INTERRUPTED', 'NO_AUDIO', 'NOT_STARTED', 'ANALYSIS_FAILED', 'TOO_SHORT', 'AD_TIMEOUT']);

/**
 * @param {{
 *   api,                                     // createApi(): get/put for the analysis cache, YouTube search
 *   bridge,                                  // createCaptureBridge()
 *   performer,                               // createCapturePerformer(): idleDeck, timeLeft, claimPrelisten, ensureStream
 *   engine,                                  // AudioEngine: decks[d].record({ seconds, signal }), decks[d].setMuted (or param('gain'))
 *   analyze?: (samples, sampleRate) => analysis | Promise<analysis>,   // analyzeTrack (ARCHITECTURE §3)
 *   youtube?,                                // discovery catalog (default: createYouTubeCatalog({ api }))
 *   timers?, log?, options?: Partial<typeof DEFAULTS>,
 * }} deps
 */
export function createCaptureCatalog({
  api,
  bridge,
  performer,
  engine,
  analyze = defaultAnalyze,
  youtube,
  timers = globalThis,
  log = () => {},
  options = {},
}) {
  if (!api) throw new Error('createCaptureCatalog: api is required');
  if (!bridge) throw new Error('createCaptureCatalog: bridge is required');
  if (!performer || typeof performer.claimPrelisten !== 'function') throw new Error('createCaptureCatalog: capture performer is required');
  if (!engine?.decks?.A || !engine?.decks?.B) throw new Error('createCaptureCatalog: engine with decks A/B required');
  const O = { ...DEFAULTS, ...options };
  const search = youtube || createYouTubeCatalog({ api, log });
  const analyses = new Map(); // videoId → { analysis, partial }
  let queue = Promise.resolve(); // one pre-listen at a time (there is one idle deck)
  let progress = null;

  function discover(target, opts) {
    return search.discover(target, opts);
  }

  async function prepare(track) {
    const base = await search.prepare(track); // validates the id, attaches genre estimates
    const videoId = base.videoId;
    const known = analyses.get(videoId);
    if (known) return finish(base, known.analysis, known.partial);
    const cached = await fetchCached(videoId);
    if (cached) {
      analyses.set(videoId, { analysis: cached, partial: false });
      return finish(base, cached, false);
    }
    const run = queue.then(() => prelisten(base));
    queue = run.catch(() => {});
    return run;
  }

  function finish(base, analysis, partial) {
    const t = mergeAnalysis(base, analysis);
    t.provider = base.provider;
    t.videoId = base.videoId;
    if (partial) {
      t.structure = { ...t.structure, partial: true, windows: analysis.structure?.windows ?? null };
      t.analysisPartial = true;
    }
    return t;
  }

  async function fetchCached(videoId) {
    try {
      const a = await api.get(`/api/analysis/${cacheId(videoId)}`);
      return a && Number.isFinite(a.bpm) && a.duration > 0 ? a : null;
    } catch {
      return null; // 404: not analysed yet
    }
  }

  // ---- pre-listen ------------------------------------------------------------------------------------

  async function prelisten(base) {
    const videoId = base.videoId;
    const claim = performer.claimPrelisten(performer.idleDeck());
    const { deck, signal } = claim;
    const guard = createGuard(deck, signal);
    let muted = false;
    progress = { videoId, deck, phase: 'loading', done: 0 };
    try {
      await guard.race(performer.ensureStream(deck));
      muteDeck(deck, true);
      muted = true;
      try {
        await guard.race(bridge.load(deck, videoId, { startSeconds: 0, autoplay: false, timeoutMs: O.loadTimeoutMs }));
      } catch (err) {
        if (TRACK_LOAD_ERRORS.has(err.code)) throw unplayable(`Could not load "${base.title || videoId}": ${err.message}`, err, { captureCode: err.code });
        throw err;
      }
      const duration = bridge.getState(deck)?.duration > 0 ? bridge.getState(deck).duration : base.duration;
      if (!(duration > O.minWindowSeconds)) throw codeError('TOO_SHORT', 'the video reports no usable duration');

      const left = performer.timeLeft();
      const full = duration <= 2 * O.partialSeconds + 10 || left >= duration / 2 + O.marginSeconds;
      const windows = full
        ? [{ start: 0, end: duration }]
        : [{ start: 0, end: O.partialSeconds }, { start: duration - O.partialSeconds, end: duration }];
      log('info', `Pre-listening "${base.title || videoId}" on deck ${deck} (${full ? 'full' : 'partial'} pass, ${Math.round(windows.reduce((s, w) => s + w.end - w.start, 0) / 2)} s)`);

      await guard.race(bridge.setRate(deck, 2, { preservesPitch: false }));
      const parts = [];
      for (const w of windows) {
        progress = { ...progress, phase: 'recording', window: w };
        parts.push(await recordWindow(deck, w, duration, guard));
      }
      progress = { ...progress, phase: 'analysing' };
      await settleDeck(deck, guard);

      const measured = [];
      for (const p of parts) {
        // Recorded at 2× speed, so sample n holds the track at time 2n / recordRate: the samples are the track
        // sampled at recordRate / 2 (NOT 2 × recordRate, which would make BPM 4× too high and durations 4× short).
        const rate = p.sampleRate / 2;
        let a;
        try {
          a = await analyze(p.samples, rate);
        } catch (err) {
          throw codeError('ANALYSIS_FAILED', `analysis failed: ${err.message}`);
        }
        if (!a || !Number.isFinite(a.bpm)) throw codeError('ANALYSIS_FAILED', 'analysis returned no tempo');
        measured.push(shiftAnalysis(a, p.start, duration));
      }
      const analysis = full ? { ...measured[0], duration } : combinePartial(measured, windows, duration);
      analyses.set(videoId, { analysis, partial: !full });
      if (full) {
        try {
          await api.put(`/api/analysis/${cacheId(videoId)}`, analysis);
        } catch (err) {
          log('warn', `Could not cache analysis for ${videoId}: ${err.message}`);
        }
      }
      return finish(base, analysis, !full);
    } catch (err) {
      if (signal.aborted || err.code === 'ABORTED') throw codeError('ABORTED', `Pre-listen of "${base.title || videoId}" was cancelled`);
      if (err.code === 'UNPLAYABLE') throw err;
      if (ANALYSIS_ERRORS.has(err.code)) {
        log('warn', `Could not measure "${base.title || videoId}" (${err.message}); using genre estimates`);
        return base;
      }
      throw err; // the decks are not usable (extension, pairing, capture): the session reports it
    } finally {
      guard.dispose();
      if (!signal.aborted) {
        await settleDeck(deck, null);
        if (muted) muteDeck(deck, false);
      }
      claim.release();
      progress = null;
    }
  }

  /** Pause the deck and give it back its normal tempo (pitch preserved). Errors are ignored. */
  async function settleDeck(deck, guard) {
    const run = (p) => (guard ? guard.race(p) : p).catch(() => {});
    await run(bridge.pause(deck));
    await run(bridge.setRate(deck, 1, { preservesPitch: true }));
  }

  /** Record one window [start, end) of the track (track seconds), restarting it when an ad interrupts. */
  async function recordWindow(deck, w, duration, guard) {
    const end = Math.min(w.end, duration - O.endGuardSeconds);
    for (let attempt = 0; attempt <= O.maxRestarts; attempt++) {
      if (bridge.getState(deck)?.ad) {
        log('info', `Ad on deck ${deck}: waiting before pre-listening`);
        await guard.race(waitFor(deck, (s) => !s.ad, O.adTimeoutMs, 'AD_TIMEOUT'));
      }
      if (Math.abs(bridge.position(deck) - w.start) > 0.5) await guard.race(bridge.seek(deck, w.start));
      await guard.race(bridge.play(deck));
      const started = await guard.race(
        waitFor(deck, (s) => (s.ad ? 'ad' : s.playing ? 'playing' : null), O.startTimeoutMs, 'NOT_STARTED'),
      );
      if (started === 'ad') {
        log('info', `Ad on deck ${deck} before the pre-listen started; restarting`);
        continue;
      }
      const start = bridge.position(deck);
      const span = end - start;
      if (span < O.minWindowSeconds) throw codeError('TOO_SHORT', `only ${span.toFixed(1)} s left to record`);
      const outcome = await recordUntilAd(deck, span / 2, guard);
      if (outcome.interrupted) {
        log('info', `Ad interrupted the pre-listen on deck ${deck}; restarting this part`);
        continue;
      }
      const { samples, sampleRate } = outcome;
      if (!samples || !samples.length || peakOf(samples) < SILENCE_PEAK) {
        throw codeError('NO_AUDIO', `deck ${deck} recorded silence (is the tab muted?)`);
      }
      return { samples, sampleRate, start };
    }
    throw codeError('AD_INTERRUPTED', `ads interrupted the pre-listen ${O.maxRestarts + 1} times`);
  }

  /** deck.record() raced against an ad on the deck. Resolves { samples, sampleRate } or { interrupted: 'ad' }. */
  function recordUntilAd(deck, seconds, guard) {
    const ctrl = new AbortController();
    let off = null;
    const ad = new Promise((resolve) => {
      off = bridge.on('deckState', (s) => {
        if (s?.deck === deck && s.ad) resolve({ interrupted: 'ad' });
      });
    });
    const recording = Promise.resolve()
      .then(() => engine.decks[deck].record({ seconds, signal: ctrl.signal }))
      .then((res) => {
        const samples = res instanceof Float32Array ? res : res?.samples;
        const sampleRate = (res && !(res instanceof Float32Array) && res.sampleRate) || engine.context?.sampleRate;
        if (!(sampleRate > 0)) throw codeError('NO_AUDIO', 'unknown recording sample rate');
        return { samples, sampleRate };
      });
    return guard.race(Promise.race([recording, ad])).finally(() => {
      off?.();
      ctrl.abort(); // stop the recorder when the ad (or an error) won
      recording.catch(() => {});
    });
  }

  /** Resolve with `test(state)` once it is truthy (checked on the current state and every report). */
  function waitFor(deck, test, ms, code) {
    const current = bridge.getState(deck);
    const hit = current && test(current);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const off = bridge.on('deckState', (s) => {
        if (s?.deck !== deck) return;
        const v = test(s);
        if (v) done(() => resolve(v));
      });
      const timer = timers.setTimeout(() => done(() => reject(codeError(code, `deck ${deck}: ${code.toLowerCase().replace('_', ' ')}`))), ms);
      function done(fn) {
        off();
        timers.clearTimeout(timer);
        fn();
      }
    });
  }

  /** Rejects every raced promise when the pre-listen is aborted or the deck reports that the video failed. */
  function createGuard(deck, signal) {
    let fail;
    const failed = new Promise((_, reject) => {
      fail = reject;
    });
    failed.catch(() => {});
    const onAbort = () => fail(codeError('ABORTED', 'pre-listen aborted'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    const off = bridge.on('deckError', (e) => {
      if (e?.deck !== deck) return;
      if (TRACK_EVENTS.has(e.code)) fail(unplayable(`Deck ${deck}: ${e.message || e.code}`, undefined, { event: e.code }));
      else if (e.code === 'deck_lost' || e.code === 'navigated_away') fail(codeError(e.code.toUpperCase(), e.message || e.code));
    });
    const offStream = bridge.on('streamEnded', (e) => {
      if (e?.deck === deck) fail(codeError('STREAM_ENDED', `deck ${deck} capture ended`));
    });
    return {
      race: (p) => Promise.race([Promise.resolve(p), failed]),
      dispose() {
        off?.();
        offStream?.();
        signal.removeEventListener('abort', onAbort);
      },
    };
  }

  function paramOf(deck, name) {
    try {
      return engine.decks[deck].param(name) || null;
    } catch {
      return null;
    }
  }

  /**
   * Keep a pre-listening deck out of the mix. Prefers the engine's mute gate (deck.setMuted: it sits after the
   * recorder tap and automation/reset() never reopen it); falls back to closing the fader on engines without it.
   * After an aborted pre-listen the performer's load()/stop() pause the tab and then reopen the deck.
   */
  function muteDeck(deck, on) {
    const d = engine.decks[deck];
    if (d && typeof d.setMuted === 'function') {
      d.setMuted(on);
      return;
    }
    if (on) mute(paramOf(deck, 'gain'));
    else unmute(paramOf(deck, 'gain'));
  }

  function mute(param) {
    if (!param) return;
    const t = engine.context?.currentTime ?? 0;
    param.cancelScheduledValues(t);
    param.setValueAtTime(0, t);
  }

  function unmute(param) {
    if (!param) return;
    const t = engine.context?.currentTime ?? 0;
    param.cancelScheduledValues(t);
    param.setValueAtTime(1, t);
  }

  return {
    id: 'youtube-capture',
    capabilities: { tempo: true, eq: true, fx: true },
    discover,
    prepare,
    /** What the pre-listen is doing right now (for the setup/live view), or null. */
    progress: () => (progress ? { ...progress } : null),
    /** Analysis measured this session (or loaded from the cache) for a video id. */
    analysisFor: (videoId) => analyses.get(videoId)?.analysis ?? null,
  };
}

/** Server analysis-cache id of a YouTube video. */
export function cacheId(videoId) {
  return `yt-${videoId}`;
}

async function defaultAnalyze(samples, sampleRate) {
  const { analyzeTrack } = await import('../analysis/index.js');
  return analyzeTrack(samples, sampleRate);
}

function codeError(code, message) {
  return Object.assign(new Error(message), { code });
}

function peakOf(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = Math.abs(samples[i]);
    if (v > peak) peak = v;
  }
  return peak;
}

function maxFinite(...values) {
  const list = values.filter(Number.isFinite);
  return list.length ? Math.max(...list) : null;
}

const clampTo = (v, d) => Math.min(d, Math.max(0, v));

/**
 * Move an analysis of a recording that started at track time `offset` onto the track's timeline.
 * The beat offset is folded back to the first downbeat at or after 0.
 */
export function shiftAnalysis(a, offset, duration) {
  const s = a.structure || {};
  const at = (t) => (Number.isFinite(t) ? Math.round(clampTo(t + offset, duration) * 1000) / 1000 : t);
  const beat = a.beatInterval > 0 ? a.beatInterval : a.bpm > 0 ? 60 / a.bpm : 0;
  let beatOffset = Number.isFinite(a.beatOffset) ? a.beatOffset + offset : offset;
  if (beat > 0) {
    const bar = 4 * beat;
    beatOffset -= Math.floor(beatOffset / bar) * bar;
  }
  return {
    ...a,
    beatOffset: Math.round(beatOffset * 1000) / 1000,
    structure: {
      ...s,
      introEnd: at(s.introEnd),
      outroStart: at(s.outroStart),
      drops: (s.drops || []).filter(Number.isFinite).map(at),
      breakdowns: (s.breakdowns || []).map((b) => ({ start: at(b.start), end: at(b.end) })),
      sections: (s.sections || []).map((x) => ({ ...x, start: at(x.start), end: at(x.end) })),
    },
  };
}

/** Fold `bpm` to within ×1.5 / ×0.75 of `ref` (half/double time count as the same tempo). */
function fold(bpm, ref) {
  let b = bpm;
  while (b / ref > 1.5) b /= 2;
  while (b / ref < 0.75) b *= 2;
  return b;
}

/**
 * Combine the analyses of the first and last window (already on the track timeline) into one analysis of the
 * whole track: tempo agreed between both (or the more confident one), key from the more confident one, intro and
 * beat grid from the start, outro from the end, drops/breakdowns from both. Structure is marked `partial`.
 */
export function combinePartial([first, last], windows, duration) {
  const cf = first.bpmConfidence ?? 0.5;
  const cl = last.bpmConfidence ?? 0.5;
  let bpm = first.bpm;
  let bpmConfidence = cf;
  if (Number.isFinite(last.bpm) && last.bpm > 0) {
    const lf = fold(last.bpm, first.bpm);
    if (Math.abs(lf / first.bpm - 1) <= 0.03) {
      bpm = (first.bpm * cf + lf * cl) / Math.max(1e-9, cf + cl);
      bpmConfidence = Math.min(1, Math.max(cf, cl));
    } else if (cl > cf) {
      bpm = last.bpm;
      bpmConfidence = cl;
    }
  }
  bpm = Math.round(bpm * 100) / 100;
  const kf = first.key?.confidence ?? 0;
  const kl = last.key?.confidence ?? 0;
  const key = (kl > kf ? last.key : first.key) || last.key || null;
  const mean = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? (a + b) / 2 : Number.isFinite(a) ? a : b);
  const fs = first.structure || {};
  const ls = last.structure || {};
  const firstEnd = windows[0].end;
  const lastStart = windows[1].start;
  const beatInterval = 60 / bpm;
  let beatOffset = first.beatOffset ?? 0;
  const bar = 4 * beatInterval;
  beatOffset -= Math.floor(beatOffset / bar) * bar;
  return {
    duration,
    bpm,
    bpmConfidence,
    beatInterval: Math.round(beatInterval * 1e6) / 1e6,
    beatOffset: Math.round(beatOffset * 1000) / 1000,
    key,
    energy: mean(first.energy, last.energy),
    danceability: mean(first.danceability, last.danceability),
    loudness: {
      rmsDb: mean(first.loudness?.rmsDb, last.loudness?.rmsDb),
      peakDb: maxFinite(first.loudness?.peakDb, last.loudness?.peakDb),
      lufs: mean(first.loudness?.lufs, last.loudness?.lufs),
    },
    structure: {
      introEnd: Number.isFinite(fs.introEnd) ? Math.min(fs.introEnd, firstEnd) : 0,
      outroStart: Number.isFinite(ls.outroStart) ? Math.max(ls.outroStart, lastStart) : lastStart,
      drops: [...(fs.drops || []).filter((t) => t < firstEnd), ...(ls.drops || []).filter((t) => t >= lastStart)],
      breakdowns: [...(fs.breakdowns || []), ...(ls.breakdowns || [])],
      phraseBeats: fs.phraseBeats || ls.phraseBeats || 32,
      sections: [...(fs.sections || []), ...(ls.sections || [])],
      partial: true,
      windows: windows.map((w) => ({ start: w.start, end: w.end })),
    },
    waveform: null, // only two windows were heard: no overview of the whole track
  };
}
