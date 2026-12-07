// Browser-side analysis pipeline: download → decode → downmix/resample to 22.05 kHz mono → analysis worker.
// Runs one job at a time (decoded audio is large); foreground requests jump ahead of the background library queue.

import { isAnalysed, needsAnalysis, withTimeout } from './common.js';

const TARGET_RATE = 22050; // plenty for tempo/key/energy, and halves the work vs 44.1 kHz
const JOB_TIMEOUT_MS = 180_000;
const DECODE_TIMEOUT_MS = 120_000; // download + decode + downmix of one file
const HOLD_RETRY_MS = 15_000; // how often a held re-analysis queue checks whether it may continue
export const ANALYSIS_WORKER_URL = '/web/analysis-worker.js';

const defaultCreateWorker = (url) => new Worker(url, { type: 'module' });

/**
 * Runs `analyzeTrack(samples, sampleRate)` in web/analysis-worker.js (off the main thread). The samples' buffer is
 * transferred to the worker. A job that times out or crashes the worker terminates it; the next job starts a new one.
 *
 * @param {{ workerUrl?, createWorker?, timers?, jobTimeoutMs? }} [deps]
 * @returns {{ run: (samples: Float32Array, sampleRate: number) => Promise<object>, dispose: () => void }}
 */
export function createWorkerRunner({
  workerUrl = ANALYSIS_WORKER_URL,
  createWorker = defaultCreateWorker,
  timers = globalThis,
  jobTimeoutMs = JOB_TIMEOUT_MS,
} = {}) {
  let worker = null;
  let nextMessageId = 1;

  function getWorker() {
    if (!worker) worker = createWorker(workerUrl);
    return worker;
  }

  function killWorker() {
    if (worker) worker.terminate();
    worker = null;
  }

  /** Post samples to the worker and await its single reply (or a timeout / crash). */
  function run(samples, sampleRate) {
    let w;
    try {
      w = getWorker();
    } catch (err) {
      return Promise.reject(err);
    }
    const id = nextMessageId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        timers.clearTimeout(timer);
        w.removeEventListener('message', onMessage);
        w.removeEventListener('error', onError);
      };
      const onMessage = (e) => {
        if (e.data?.id !== id) return;
        cleanup();
        e.data.ok ? resolve(e.data.result) : reject(new Error(e.data.error || 'analysis failed'));
      };
      const onError = (e) => {
        cleanup();
        killWorker(); // a crashed module worker is not reusable
        reject(new Error(`analysis worker crashed: ${e.message || 'unknown error'}`));
      };
      const timer = timers.setTimeout(() => {
        cleanup();
        killWorker(); // the only way to stop a runaway analysis
        reject(new Error(`analysis timed out after ${Math.round(jobTimeoutMs / 1000)} s`));
      }, jobTimeoutMs);
      w.addEventListener('message', onMessage);
      w.addEventListener('error', onError);
      w.postMessage({ id, samples, sampleRate }, [samples.buffer]);
    });
  }

  return { run, dispose: killWorker };
}

/**
 * @param {{
 *   api,
 *   workerUrl?: string | URL,
 *   createWorker?: (url) => Worker,
 *   createOfflineContext?: (channels, length, sampleRate) => OfflineAudioContext,
 *   timers?: { setTimeout, clearTimeout },
 *   jobTimeoutMs?: number,      // the worker step
 *   decodeTimeoutMs?: number,   // download + decode + downmix
 *   backgroundGapMs?: () => number, // pause before each background job
 * }} deps
 */
export function createAnalyzer({
  api,
  workerUrl = ANALYSIS_WORKER_URL,
  createWorker = defaultCreateWorker,
  createOfflineContext = (ch, len, rate) => new OfflineAudioContext(ch, len, rate),
  timers = globalThis,
  jobTimeoutMs = JOB_TIMEOUT_MS,
  decodeTimeoutMs = DECODE_TIMEOUT_MS,
  backgroundGapMs = () => 0, // pause before the next background job (ms): slower computers give the decks room
} = {}) {
  if (!api) throw new Error('createAnalyzer: api is required');

  const foreground = []; // jobs: { track, resolve, reject, promise }
  const background = [];
  const jobsById = new Map();
  const runner = createWorkerRunner({ workerUrl, createWorker, timers, jobTimeoutMs });
  let running = false;
  let disposed = false;
  let library = null; // { total, done, failed, onProgress, resolve, fresh: Set, freshLeft, outdatedTotal, holdOutdated }
  let holdTimer = null;

  // ---- decoding ----------------------------------------------------------------------------------

  async function decode(track, signal) {
    const res = await api.raw(`/api/track/${encodeURIComponent(track.id)}`, { signal });
    const bytes = await res.arrayBuffer();
    if (!bytes.byteLength) throw new Error('empty audio file');
    // An OfflineAudioContext can decode without a user gesture (unlike a realtime AudioContext), and
    // decodeAudioData resamples to the context's rate, so the buffer comes back at 22.05 kHz already.
    const decoder = createOfflineContext(1, 1, TARGET_RATE);
    return decoder.decodeAudioData(bytes);
  }

  /** Downmix to mono and resample to 22.05 kHz by rendering through a 1-channel OfflineAudioContext. */
  async function toMono(buffer) {
    const length = Math.max(1, Math.ceil(buffer.duration * TARGET_RATE));
    const ctx = createOfflineContext(1, length, TARGET_RATE);
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(ctx.destination); // 1-channel destination: speakers downmix = (L + R) / 2
    src.start(0);
    const rendered = await ctx.startRendering();
    return rendered.getChannelData(0);
  }

  async function analyseNow(track) {
    // A stalled download or decode must not hold the one-job queue forever: time it out and abort the fetch.
    const ctrl = new AbortController();
    const samples = await withTimeout(
      (async () => toMono(await decode(track, ctrl.signal)))(),
      decodeTimeoutMs,
      () => {
        const err = Object.assign(new Error(`download/decode of "${track.title || track.id}" timed out after ${Math.round(decodeTimeoutMs / 1000)} s`), { code: 'ANALYSIS_TIMEOUT' });
        ctrl.abort(err);
        return err;
      },
      timers,
    );
    return runner.run(samples, TARGET_RATE);
  }

  // ---- queue -----------------------------------------------------------------------------------

  function enqueue(track, queue) {
    const id = String(track.id);
    const existing = jobsById.get(id);
    if (existing) {
      if (queue === foreground && background.includes(existing)) {
        background.splice(background.indexOf(existing), 1); // promote: the session is waiting for it
        foreground.push(existing);
      }
      return existing.promise;
    }
    const job = { track };
    job.promise = new Promise((resolve, reject) => Object.assign(job, { resolve, reject }));
    jobsById.set(id, job);
    queue.push(job);
    pump();
    return job.promise;
  }

  // A background job for a track that already has an (older-version) analysis is only an upgrade: it waits while
  // the library's holdOutdated() says so (e.g. a set is playing), so it never competes with the decks for CPU and
  // network. Never-analysed tracks are sorted first and are not held.
  function heldOutdated(job) {
    if (!job || !library?.holdOutdated || library.fresh.has(job.track) || !isAnalysed(job.track)) return false;
    try { return Boolean(library.holdOutdated()); } catch { return false; }
  }

  async function pump() {
    if (running || disposed) return;
    let job = foreground.shift();
    if (!job) {
      if (heldOutdated(background[0])) {
        if (!holdTimer) holdTimer = timers.setTimeout(() => { holdTimer = null; pump(); }, HOLD_RETRY_MS);
        return;
      }
      job = background.shift();
    }
    if (!job) return;
    running = true;
    try {
      job.resolve(await analyseNow(job.track));
    } catch (err) {
      job.reject(err);
    } finally {
      jobsById.delete(String(job.track.id));
      running = false;
      // Yield to the event loop between jobs so the UI stays responsive during a library scan; before another
      // background job, a slower computer also pauses (web/ui/performance.js) so playback keeps the processor.
      let gap = 0;
      if (!foreground.length) { try { gap = Math.max(0, Math.min(60_000, Number(backgroundGapMs()) || 0)); } catch { gap = 0; } }
      timers.setTimeout(pump, gap);
    }
  }

  // ---- public API --------------------------------------------------------------------------------

  /** Analyse one track now (ahead of background work). Resolves with the `analyzeTrack` result. */
  function analyze(track) {
    if (disposed) return Promise.reject(new Error('analyzer disposed'));
    if (!track || track.id == null) return Promise.reject(new Error('track has no id'));
    return enqueue(track, foreground);
  }

  /**
   * Analyse every unanalysed track (then every track analysed by an older ANALYSIS_VERSION) in the background and store results via `PUT /api/analysis/:id`.
   * `prioritize(track) → number`: higher numbers are analysed first (e.g. tracks matching the current mood).
   * `holdOutdated() → boolean`: while true, re-analysis of tracks that already have an older analysis waits.
   * Resolves with `{ total, done, failed }` when the queue drains or `cancelLibrary()` is called.
   */
  function analyzeLibrary(tracks, { prioritize, onProgress, holdOutdated } = {}) {
    cancelLibrary();
    // Never-analysed tracks first; then those analysed by an older analysis version (re-analysed lazily, still
    // playable with their old analysis meanwhile).
    const todo = tracks.filter((t) => t && t.id != null && needsAnalysis(t));
    const fresh = new Map(todo.map((t) => [t, isAnalysed(t) ? 0 : 1]));
    const score = prioritize ? new Map(todo.map((t) => [t, Number(prioritize(t)) || 0])) : null;
    todo.sort((a, b) => fresh.get(b) - fresh.get(a) || (score ? score.get(b) - score.get(a) : 0));
    return new Promise((resolve) => {
      const freshTracks = new Set(todo.filter((t) => fresh.get(t) === 1));
      const state = {
        total: todo.length, done: 0, failed: 0, onProgress, resolve, pending: todo.length,
        fresh: freshTracks, freshLeft: freshTracks.size, outdatedTotal: todo.length - freshTracks.size, holdOutdated,
      };
      library = state;
      if (!todo.length) return finishLibrary(state);
      for (const track of todo) {
        enqueue(track, background).then(
          (analysis) => saveResult(state, track, analysis),
          (err) => libraryStep(state, track, err),
        );
      }
    });
  }

  async function saveResult(state, track, analysis) {
    try {
      await api.put(`/api/analysis/${encodeURIComponent(track.id)}`, analysis);
      libraryStep(state, track, null, analysis);
    } catch (err) {
      libraryStep(state, track, err);
    }
  }

  function libraryStep(state, track, error, analysis) {
    if (library !== state) return; // cancelled
    if (error) state.failed++;
    else state.done++;
    state.pending--;
    if (state.fresh.has(track)) state.freshLeft--;
    state.onProgress?.({ total: state.total, done: state.done, failed: state.failed, track, analysis, error });
    if (state.pending <= 0) finishLibrary(state);
  }

  function finishLibrary(state) {
    if (library === state) library = null;
    state.resolve({ total: state.total, done: state.done, failed: state.failed });
  }

  /** Drop queued background jobs (the one currently running finishes). */
  function cancelLibrary() {
    const cancelled = new Error('library analysis cancelled');
    for (const job of background.splice(0)) {
      jobsById.delete(String(job.track.id));
      job.reject(cancelled);
    }
    if (library) finishLibrary(library);
  }

  /**
   * `freshPending`: never-analysed tracks still queued (0 = only upgrades of older analyses are left);
   * `outdatedTotal` / `outdatedDone`: the upgrade part of the queue.
   */
  function progress() {
    if (!library) return { active: false, total: 0, done: 0, failed: 0, freshPending: 0, outdatedTotal: 0, outdatedDone: 0 };
    const finished = library.done + library.failed;
    const freshFinished = library.fresh.size - library.freshLeft;
    return {
      active: true, total: library.total, done: library.done, failed: library.failed,
      freshPending: library.freshLeft, outdatedTotal: library.outdatedTotal, outdatedDone: finished - freshFinished,
    };
  }

  function dispose() {
    cancelLibrary();
    if (holdTimer) timers.clearTimeout(holdTimer);
    holdTimer = null;
    disposed = true;
    const err = new Error('analyzer disposed');
    for (const job of foreground.splice(0)) job.reject(err);
    jobsById.clear();
    runner.dispose();
  }

  return { analyze, analyzeLibrary, cancelLibrary, progress, dispose };
}
