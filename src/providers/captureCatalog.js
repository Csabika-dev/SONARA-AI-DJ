// Catalog for YouTube capture mode (CONTRACTS §6).
//
// Discovery is the YouTube Music search (youtubeCatalog). `prepare(track)` measures the track with a pre-listen on
// the idle deck: the deck tab loads the video with its fader closed (the captured audio only reaches the recorder,
// never the mix), plays it at 2× with preservesPitch = false and records the capture. Playing 2× without pitch
// correction is plain time compression (x_rec(t) = x(2t)), so recorded sample n is the track at 2n / recordRate:
// the recording IS the original track sampled at recordRate / 2. `analyze(samples, recordRate / 2)` therefore
// returns the real BPM, key and structure in half the listening time. CONTRACTS §6 specifies exactly this
// (`recordRate / 2`); `2 * recordRate` would report 4× the BPM and a quarter of the duration, see the test
// "analysed on the track timeline". The 2× rate is only trusted once the deck reports it (rate 2, preservesPitch
// false); a rate the tab drops mid-window (`rate_reset`) restarts that window.
//
// Full pass when the live track leaves enough time (duration / 2 + 20 s); otherwise a partial pass (first 60 s +
// last 60 s) whose structure is marked `partial`. An ad or a SONARA pause interrupting a recording restarts that
// part, so a recording never has a gap. Full analyses are cached on the server under `yt-<videoId>`. The video
// stays loaded on the deck, so the performer's `load` only has to cue it. The analysis runs in
// web/analysis-worker.js when the page can start workers (the live deck keeps playing meanwhile).

import { createYouTubeCatalog, lookupYouTube } from './youtubeCatalog.js';
import { unplayable, mergeAnalysis } from './common.js';
import { createWorkerRunner } from './analyzerClient.js';
import { describeCaptureError, setupError } from './capturePerformer.js';

const DEFAULTS = Object.freeze({
  partialSeconds: 60, // each window of a partial pass, in track seconds
  marginSeconds: 20, // a full pass needs duration / 2 + this much left on the live track
  maxRestarts: 3, // ad interruptions per window before giving up on the analysis
  startTimeoutMs: 20000, // deck must start playing within this
  adTimeoutMs: 150000, // an ad must end within this
  loadTimeoutMs: 20000,
  endGuardSeconds: 1, // the deck agent pauses just before the end of a video
  minWindowSeconds: 8, // shorter recordings can't give a tempo
  rateTimeoutMs: 3000, // the deck must report the 2× rate (pitch correction off) within this
});

const SILENCE_PEAK = 1e-4;
// Progress shares of a pre-listen (onProgress): loading the video, listening at 2×, then the analysis.
const LOADING_FRACTION = 0.02;
const LISTEN_FROM = 0.05;
const ANALYSING_FRACTION = 0.9;
const listeningFraction = (heard, total) => LISTEN_FROM + (ANALYSING_FRACTION - LISTEN_FROM) * Math.min(1, Math.max(0, heard / (total || 1)));
const PRELISTEN_RATE = 2;
const TRACK_LOAD_ERRORS = new Set(['UNAVAILABLE', 'LOAD_TIMEOUT', 'PLAYBACK_ERROR', 'UNEXPECTED_VIDEO', 'BAD_REQUEST']);
const TRACK_EVENTS = new Set(['unavailable', 'playback_error', 'load_timeout', 'unexpected_video']);
/**
 * Errors after which the track is still playable, only not measured: keep the genre estimates. Includes recorder
 * failures (RECORDER_UNAVAILABLE, RECORD_TIMEOUT) and a deck that would not start or keep playing the pre-listen
 * (PLAY_FAILED, PAUSED_EXTERNALLY, ENDED): the real playback reports its own problems if there are any.
 */
const ANALYSIS_ERRORS = new Set([
  'AD_INTERRUPTED', 'NO_AUDIO', 'NOT_STARTED', 'ANALYSIS_FAILED', 'TOO_SHORT', 'AD_TIMEOUT', 'RATE_UNVERIFIED',
  'RECORDER_UNAVAILABLE', 'RECORD_TIMEOUT', 'ENDED', 'PLAY_FAILED', 'PAUSED_EXTERNALLY',
]);
const CANCELLED_CODES = new Set(['ABORTED', 'SUPERSEDED', 'SUPERSEDED_LOAD', 'DISPOSED']);
const PAUSED = Symbol('paused');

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
  const progressListeners = new Set();
  let lastEmitted = '';

  /**
   * Progress events for the "listening ahead" indicator (web live view, DJState.next.analysis):
   * { videoId, phase: 'queued'|'loading'|'recording'|'analysing'|'done', fraction: 0..1 }. Only emitted when the
   * phase or the whole percent changes. Listener errors are swallowed: progress must never break a pre-listen.
   */
  function emitProgress(event) {
    const key = `${event.videoId}|${event.phase}|${Math.floor(event.fraction * 100)}`;
    if (key === lastEmitted) return;
    lastEmitted = key;
    for (const fn of [...progressListeners]) {
      try {
        fn({ ...event });
      } catch {
        /* a broken view must not stop the pre-listen */
      }
    }
  }

  function setProgress(patch) {
    progress = { ...progress, ...patch };
    emitProgress({ videoId: progress.videoId, phase: progress.phase, fraction: progress.fraction ?? 0 });
  }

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
    emitProgress({ videoId, phase: 'queued', fraction: 0 });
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
    let claim;
    try {
      claim = performer.claimPrelisten(performer.idleDeck());
    } catch (err) {
      // DECK_BUSY: both decks are in use right now. Not the track's fault: the session holds and retries.
      throw setupError(err, err?.code === 'DECK_BUSY' ? 'Both decks are busy: measuring the next track as soon as one is free.' : undefined);
    }
    const { deck, signal } = claim;
    const guard = createGuard(deck, signal);
    let muted = false;
    progress = { videoId, deck, phase: 'loading', done: 0, fraction: 0 };
    setProgress({ fraction: LOADING_FRACTION });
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

      await guard.race(bridge.setRate(deck, PRELISTEN_RATE, { preservesPitch: false }));
      const parts = [];
      const spans = windows.map((w) => Math.max(0, Math.min(w.end, duration - O.endGuardSeconds) - w.start));
      const total = spans.reduce((s, v) => s + v, 0) || 1;
      let heard = 0; // track seconds recorded in finished windows
      for (const [i, w] of windows.entries()) {
        progress = { ...progress, phase: 'recording', window: w, heard, total };
        setProgress({ fraction: listeningFraction(heard, total) });
        parts.push(await recordWindow(deck, w, duration, guard));
        heard += spans[i];
      }
      setProgress({ phase: 'analysing', fraction: ANALYSING_FRACTION });
      await settleDeck(deck, guard);

      const measured = [];
      for (const [i, p] of parts.entries()) {
        if (i > 0) setProgress({ fraction: ANALYSING_FRACTION + ((1 - ANALYSING_FRACTION) * i) / parts.length });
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
      if (signal.aborted || CANCELLED_CODES.has(err?.code)) throw codeError('ABORTED', `Pre-listen of "${base.title || videoId}" was cancelled`);
      if (err?.code === 'UNPLAYABLE') throw err;
      if (ANALYSIS_ERRORS.has(err?.code)) {
        log('warn', `Could not measure "${base.title || videoId}" (${err.message}); using genre estimates`);
        return base;
      }
      // The decks are not usable (extension, pairing, capture, autoplay policy, player): not the track's fault.
      // setup: true makes the session show the message and retry instead of marking the track unplayable.
      throw setupError(err, describeCaptureError(err?.code, deck) || undefined);
    } finally {
      guard.dispose();
      if (!signal.aborted) {
        await settleDeck(deck, null);
        if (muted) muteDeck(deck, false);
      }
      claim.release();
      emitProgress({ videoId, phase: 'done', fraction: 1 });
      progress = null;
    }
  }

  /** While a window records: progress follows the deck's track position (2× speed, so it moves twice as fast). */
  function trackListening(deck, start, span) {
    return bridge.on('deckState', (s) => {
      if (s?.deck !== deck || !progress || progress.phase !== 'recording' || !Number.isFinite(s.position)) return;
      const inWindow = Math.min(span, Math.max(0, s.position - start));
      setProgress({ fraction: listeningFraction(progress.heard + inWindow, progress.total) });
    });
  }

  /** Pause the deck and give it back its normal tempo (pitch preserved). Errors are ignored. */
  async function settleDeck(deck, guard) {
    const run = (p) => (guard ? guard.race(p) : p).catch(() => {});
    await run(bridge.pause(deck));
    await run(bridge.setRate(deck, 1, { preservesPitch: true }));
  }

  /**
   * Record one window [start, end) of the track (track seconds). An ad or a 2× rate the tab did not keep restarts
   * the window (up to maxRestarts times); a SONARA pause restarts it after the resume without counting.
   */
  async function recordWindow(deck, w, duration, guard) {
    const end = Math.min(w.end, duration - O.endGuardSeconds);
    let restarts = 0;
    for (;;) {
      if (performer.isPaused?.()) await guard.race(waitResumed());
      const gate = pauseGate();
      let outcome;
      try {
        outcome = await recordAttempt(deck, w, end, guard, gate);
      } finally {
        gate.dispose();
      }
      if (outcome.samples) return outcome;
      const why = outcome.interrupted;
      if (why === 'pause') {
        log('info', `SONARA was paused during the pre-listen on deck ${deck}; recording this part again after the resume`);
        continue;
      }
      log('info', why === 'rate'
        ? `Deck ${deck} did not keep the ${PRELISTEN_RATE}× pre-listen rate; restarting this part`
        : `Ad interrupted the pre-listen on deck ${deck}; restarting this part`);
      if (++restarts > O.maxRestarts) {
        throw why === 'rate'
          ? codeError('RATE_UNVERIFIED', `deck ${deck} did not hold the ${PRELISTEN_RATE}× rate (${O.maxRestarts + 1} tries)`)
          : codeError('AD_INTERRUPTED', `ads interrupted the pre-listen ${O.maxRestarts + 1} times`);
      }
    }
  }

  /** One try at a window. Resolves { samples, sampleRate, start } or { interrupted: 'ad' | 'rate' | 'pause' }. */
  async function recordAttempt(deck, w, end, guard, gate) {
    // Every step also ends when SONARA pauses (the performer pauses the tab): nothing runs on after that.
    const step = (p) => guard.race(Promise.race([Promise.resolve(p), gate.promise]));
    const paused = { interrupted: 'pause' };
    if (bridge.getState(deck)?.ad) {
      log('info', `Ad on deck ${deck}: waiting before pre-listening`);
      if ((await step(waitFor(deck, (s) => !s.ad, O.adTimeoutMs, 'AD_TIMEOUT'))) === PAUSED) return paused;
    }
    if (Math.abs(bridge.position(deck) - w.start) > 0.5) {
      if ((await step(bridge.seek(deck, w.start))) === PAUSED) return paused;
    }
    if ((await step(bridge.play(deck))) === PAUSED) return paused;
    const started = await step(waitFor(deck, (s) => (s.ad ? 'ad' : s.playing ? 'playing' : null), O.startTimeoutMs, 'NOT_STARTED'));
    if (started === PAUSED) return paused;
    if (started === 'ad') return { interrupted: 'ad' };
    // The analysis assumes exactly 2× without pitch correction: only record once the deck reports it.
    const rate = await step(ensurePrelistenRate(deck));
    if (rate === PAUSED) return paused;
    if (!rate) return { interrupted: 'rate' };
    const start = bridge.position(deck);
    const span = end - start;
    if (span < O.minWindowSeconds) throw codeError('TOO_SHORT', `only ${span.toFixed(1)} s left to record`);
    const offListening = trackListening(deck, start, span);
    let outcome;
    try {
      outcome = await recordUntilInterrupted(deck, span / 2, guard, gate);
    } finally {
      offListening?.();
    }
    if (outcome.interrupted) return outcome;
    const { samples, sampleRate } = outcome;
    if (!samples || !samples.length || peakOf(samples) < SILENCE_PEAK) {
      throw codeError('NO_AUDIO', `deck ${deck} recorded silence (is the tab muted?)`);
    }
    return { samples, sampleRate, start };
  }

  /** True once the deck reports the pre-listen rate (re-sent once if it doesn't); false when it never does. */
  async function ensurePrelistenRate(deck) {
    if (isPrelistenRate(bridge.getState(deck))) return true;
    await bridge.setRate(deck, PRELISTEN_RATE, { preservesPitch: false }).catch(() => {});
    try {
      await waitFor(deck, isPrelistenRate, O.rateTimeoutMs, 'RATE_UNVERIFIED');
      return true;
    } catch {
      return false;
    }
  }

  /**
   * deck.record() raced against an ad on the deck, the tab dropping the 2× rate (a report, or the agent's
   * `rate_reset`) and a SONARA pause. Resolves { samples, sampleRate } or { interrupted: 'ad' | 'rate' | 'pause' }.
   */
  function recordUntilInterrupted(deck, seconds, guard, gate) {
    if (performer.isPaused?.()) return Promise.resolve({ interrupted: 'pause' });
    const ctrl = new AbortController();
    const offs = [];
    const interrupted = new Promise((resolve) => {
      offs.push(bridge.on('deckState', (s) => {
        if (s?.deck !== deck) return;
        if (s.ad) resolve({ interrupted: 'ad' });
        else if (s.playing && !isPrelistenRate(s)) resolve({ interrupted: 'rate' });
      }));
      offs.push(bridge.on('deckError', (e) => {
        if (e?.deck === deck && e.code === 'rate_reset') resolve({ interrupted: 'rate' });
      }));
      gate.promise.then(() => resolve({ interrupted: 'pause' }));
    });
    const recording = Promise.resolve()
      .then(() => engine.decks[deck].record({ seconds, signal: ctrl.signal }))
      .then((res) => {
        const samples = res instanceof Float32Array ? res : res?.samples;
        const sampleRate = (res && !(res instanceof Float32Array) && res.sampleRate) || engine.context?.sampleRate;
        if (!(sampleRate > 0)) throw codeError('NO_AUDIO', 'unknown recording sample rate');
        return { samples, sampleRate };
      });
    return guard.race(Promise.race([recording, interrupted])).finally(() => {
      offs.forEach((off) => off?.());
      ctrl.abort(); // stop the recorder when an interruption (or an error) won
      recording.catch(() => {});
    });
  }

  /** Resolves (with PAUSED) when SONARA pauses while it is pending; `dispose()` stops listening. */
  function pauseGate() {
    let off = null;
    const promise = new Promise((resolve) => {
      off = performer.onPause?.((paused) => {
        if (paused) resolve(PAUSED);
      });
    });
    return { promise, dispose: () => off?.() };
  }

  /** Resolves once SONARA is no longer paused. */
  function waitResumed() {
    if (!performer.isPaused?.()) return Promise.resolve();
    return new Promise((resolve) => {
      const off = performer.onPause((paused) => {
        if (paused) return;
        off?.();
        resolve();
      });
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
    radio: search.radio === true, // YouTube Music radio mode: discovery passes the option through
    discover,
    prepare,
    /** Tracks for specific video ids (DJSession.enqueue), with discovery's genre estimates. */
    lookup: (refs) => (typeof search.lookup === 'function' ? search.lookup(refs) : lookupYouTube(refs)),
    /** What the pre-listen is doing right now (for the setup/live view), or null. */
    progress: () => (progress ? { ...progress } : null),
    /**
     * Subscribe to pre-listen progress ({ videoId, phase, fraction }, see emitProgress); returns an unsubscribe
     * function. Optional extra: the Catalog interface (CONTRACTS §1) is unchanged.
     */
    onProgress(fn) {
      if (typeof fn !== 'function') return () => {};
      progressListeners.add(fn);
      return () => progressListeners.delete(fn);
    },
    /** Analysis measured this session (or loaded from the cache) for a video id. */
    analysisFor: (videoId) => analyses.get(videoId)?.analysis ?? null,
  };
}

/** Server analysis-cache id of a YouTube video. */
export function cacheId(videoId) {
  return `yt-${videoId}`;
}

let workerRunner = null;

/**
 * analyzeTrack off the main thread (web/analysis-worker.js) where the page can start module workers; a full-track
 * analysis takes about a second, which would otherwise stall the UI, bridge messages and the mix timers while the
 * live deck plays. Falls back to the main thread where there are no workers (Node, tests) or one can't be created.
 */
export async function defaultAnalyze(samples, sampleRate, { createWorker } = {}) {
  if (typeof createWorker === 'function' || typeof globalThis.Worker === 'function') {
    let runner = workerRunner;
    if (createWorker) runner = createWorkerRunner({ createWorker });
    else if (!runner) runner = workerRunner = createWorkerRunner();
    let worker = null;
    try {
      worker = runner.run(samples, sampleRate);
    } catch {
      worker = null;
    }
    if (worker) {
      try {
        return await worker;
      } catch (err) {
        // A worker that could not start leaves the samples here: analyse on the main thread instead.
        if (!isDetached(samples)) return mainThreadAnalyze(samples, sampleRate);
        throw err;
      }
    }
  }
  return mainThreadAnalyze(samples, sampleRate);
}

async function mainThreadAnalyze(samples, sampleRate) {
  const { analyzeTrack } = await import('../analysis/index.js');
  return analyzeTrack(samples, sampleRate);
}

/** True when the samples' buffer was transferred away (to a worker). */
function isDetached(samples) {
  try {
    return samples.buffer.byteLength === 0 && samples.length === 0;
  } catch {
    return true;
  }
}

const isPrelistenRate = (s) => !!s && Math.abs(Number(s.rate) - PRELISTEN_RATE) < 0.01 && s.preservesPitch === false;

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
    ...(a.mix ? { mix: { ...a.mix, origin: a.mix.origin + offset } } : {}),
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
    mix: combineMix(first.mix, last.mix, duration),
  };
}

/** The per-bar profiles of both windows on the first one's bars; what was not heard in between is null-like (0). */
function combineMix(a, b, duration) {
  if (!a || !b) return a || b || null;
  const n = Math.min(2000, Math.ceil((duration - a.origin) / a.barLen));
  const at = (field, i) => {
    if (i < a[field].length) return a[field][i];
    const j = Math.floor((a.origin + (i + 0.5) * a.barLen - b.origin) / b.barLen);
    return b[field][j] ?? 0;
  };
  const line = (field) => Array.from({ length: n }, (_, i) => at(field, i));
  return { ...a, low: line('low'), tone: line('tone'), repeat: line('repeat'), grooveOut: b.grooveOut };
}
