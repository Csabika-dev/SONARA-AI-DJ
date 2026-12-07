// Remix Studio job queue (docs/REMIX.md): a persisted FIFO (data/remix/jobs.json), one job at a time, stages
// separate → render → analyse → register. Every stage is idempotent (stems are cached, the render is skipped when its
// file is complete), so a job that was running when the server stopped goes back to the queue and continues.
//
// Never disturbing a set: while the host plays a set the worker runs at below-normal priority; in CPU-only mode a
// new job waits until the set stops unless the user presses "Run now"; an asset is listed only after its file is
// complete and fsynced, so a deck never loads a partial file.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MODELS, RECIPE_VERSION, buildStemEditPlan, editAnalysis, editTitle, normalizeStemEdit, recipeKey } from '../../src/remix/recipes.js';
import {
  VOCAL_REMIX_ERRORS, VOCAL_REMIX_VERSION, buildVocalRemixPlan, checkVocalRemix, normalizeVocalRemix, vocalRemixAnalysis,
  vocalRemixKey, vocalRemixTitle,
} from '../../src/remix/vocalRemix.js';
import {
  MASHUP_ERRORS, MASHUP_VERSION, buildMashupPlan, mashupAnalysis, mashupKey, mashupTitle, mashupTrack, normalizeMashup, scoreMashup,
} from '../../src/remix/mashupPlan.js';
import { RX_ID_RE, TRACK_ID_RE, validateAnalysis } from '../analysis-store.js';
import { PCM_RATE, createAnalyser, readPcm } from './analyse.js';
import { rxId } from './assets.js';
import { fingerprintFile } from './stems.js';

export const JOB_STAGES = Object.freeze(['separate', 'render', 'analyse', 'register']);
export const JOB_WEIGHTS = Object.freeze({ separate: 68, render: 22, analyse: 6, register: 4 });
export const JOB_KINDS = Object.freeze(['stem-edit', 'vocal-remix', 'mashup']);
/** A vocal remix measures the vocal regions and builds its arrangement between the separation and the render. */
export const VOCAL_REMIX_STAGES = Object.freeze(['separate', 'arrange', 'render', 'analyse', 'register']);
export const VOCAL_REMIX_WEIGHTS = Object.freeze({ separate: 56, arrange: 8, render: 24, analyse: 8, register: 4 });
/** A mashup separates both tracks, then scores, aligns and builds its plan (arrange) before the render. */
export const MASHUP_STAGES = VOCAL_REMIX_STAGES;
export const MASHUP_WEIGHTS = Object.freeze({ separate: 62, arrange: 6, render: 22, analyse: 6, register: 4 });
const stagesOf = (job) => (job?.kind === 'vocal-remix' || job?.kind === 'mashup' ? VOCAL_REMIX_STAGES : JOB_STAGES);
const weightsOf = (job) => (job?.kind === 'mashup' ? MASHUP_WEIGHTS : job?.kind === 'vocal-remix' ? VOCAL_REMIX_WEIGHTS : JOB_WEIGHTS);
export const MAX_QUEUED = 20;
export const MAX_FINISHED = 50;
export const MAX_SOURCE_SECONDS = 20 * 60;
export const JOB_ID_RE = /^job-[0-9a-f]{12}$/;
/** The devices the remix engine's setup can choose (server/remix/runtime.js); a job asks the worker for exactly it. */
export const SEPARATION_DEVICES = Object.freeze(['cuda', 'mps', 'igpu', 'npu', 'cpu']);
const ACTIVE = new Set(['queued', 'running']);
// Memory for one separation: the model and torch (about 2 GB) plus the decoded track, four stems and the
// accumulators (float32 stereo at 44.1 kHz, about 3.2 MB per second of audio).
const BASE_RAM = 2 * 1024 ** 3;
const RAM_PER_SECOND = 3.2 * 1024 ** 2;

/** Plain-language messages for the worker's error codes (English; the page translates known ones). */
export const ERROR_MESSAGES = Object.freeze({
  'low-vram': 'Not enough free graphics memory. Close other programs that use the graphics card and try again',
  'low-memory': 'Not enough free memory for this track. Close other programs and try again',
  decode: 'This audio file could not be decoded',
  cuda: 'The graphics card is not available right now (switched off or in use). Try again, or set up the remix engine again to measure the devices once more',
  igpu: 'The Intel graphics are not available right now (switched off or in use). Try again, or set up the remix engine again to measure the devices once more',
  npu: 'The NPU is not available right now. Try again, or set up the remix engine again to measure the devices once more',
  openvino: 'OpenVINO is missing from the remix engine. Set up the remix engine again',
  'worker-crashed': 'The remix engine stopped unexpectedly. Try again',
  spawn: 'The remix engine could not start. Set up the remix engine again',
  'not-installed': 'Set up the remix engine first',
  'source-missing': 'The source track is no longer in your library',
  'source-changed': 'The source file changed after the remix was requested. Create it again',
  'too-long': `Tracks longer than ${MAX_SOURCE_SECONDS / 60} minutes can't be remixed yet`,
  'needs-analysis': 'The extended intro needs the track’s beat grid: let SONARA analyse the track first',
  drift: VOCAL_REMIX_ERRORS.drift,
  'meter-uncertain': VOCAL_REMIX_ERRORS['meter-uncertain'],
  'style-tempo': VOCAL_REMIX_ERRORS['style-tempo'],
  'no-vocals': VOCAL_REMIX_ERRORS['no-vocals'],
  stretch: 'Changing the tempo needs a newer remix engine: set up the remix engine again',
  effects: 'Changing the tempo is not available on Windows on ARM yet (the effects library has no build for it)',
});

/**
 * The message of a vocal-remix refusal raised while the job runs (the arrange stage): the plan's own message when it
 * is one of VOCAL_REMIX_ERRORS (e.g. the explicit drum-replace refusal), else the vocal-remix text of the code (not
 * the stem edit's 'needs-analysis' text). null for other codes.
 */
function vocalRemixMessage(code, err) {
  if (!Object.hasOwn(VOCAL_REMIX_ERRORS, code)) return null;
  const own = typeof err?.message === 'string' ? err.message : '';
  return Object.values(VOCAL_REMIX_ERRORS).includes(own) ? own : VOCAL_REMIX_ERRORS[code];
}

/**
 * The stored analysis bounded by the real source: its duration (and so the remix plan built on it) never exceeds the
 * source's real length (`seconds`: the length the separation decoded, else the library's) or MAX_SOURCE_SECONDS, and
 * vocal regions past that end are dropped or clipped. Any paired device may write an analysis, so its duration and
 * regions are not trusted to size a render. null stays null; an analysis without a duration is returned unchanged.
 */
export function boundedAnalysis(analysis, seconds) {
  if (!analysis || typeof analysis !== 'object' || !Number.isFinite(analysis.duration)) return analysis;
  const limits = [analysis.duration, MAX_SOURCE_SECONDS];
  if (Number.isFinite(seconds) && seconds > 0) limits.push(seconds);
  const duration = Math.min(...limits);
  const out = { ...analysis, duration };
  if (Array.isArray(analysis.vocalRegions)) {
    out.vocalRegions = analysis.vocalRegions
      .filter((r) => Number.isFinite(r?.start) && Number.isFinite(r?.end) && r.start < duration)
      .map((r) => (r.end > duration ? { ...r, end: duration } : r));
  }
  return out;
}

const clip = (s, n = 300) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const httpError = (status, code, error) => ({ ok: false, status, code, error });

/**
 * createRemixJobs({ dataDir, library, runtime, stems, assets, hub, log, now, freemem, version, pollMs, analyser }) → {
 *   submit(body) → Promise<{ ok, job } | { ok: false, status, code, error }>,
 *   cancel(id), runNow(id) → { ok, job } | { ok: false, status, code, error },
 *   get(id), list(), load() (boot, before serving), start() (after the first scan), recover(), pump(), close()
 * }
 * `runtime` is server/remix/runtime.js (or a fake): ready, device, speed, setupState(), ensureWorker(), setPriority().
 * `analyser` is server/remix/analyse.js createAnalyser() (worker_thread analysis; injectable for tests).
 */
export function createRemixJobs({
  dataDir, library, runtime, stems, assets, hub = null, log = () => {}, now = Date.now, freemem = os.freemem,
  version = '0.0.0', pollMs = 2000, analyser = createAnalyser(),
}) {
  const file = path.join(dataDir, 'remix', 'jobs.json');
  const pcmDir = path.join(dataDir, 'remix', 'pcm'); // short-lived decoded audio for the Node analysis
  let jobs = []; // oldest first
  let current = null; // { job, ctrl }
  let timer = null;
  let closing = false;
  let loaded = false; // the saved queue is in memory (load())
  let started = false; // the queue may run jobs (start(), after the first library scan)
  let writing = Promise.resolve();

  const setRunning = () => hub?.state?.running === true;
  const snapshot = (j) => (j ? structuredClone(j) : null);
  const find = (id) => jobs.find((j) => j.id === id) || null;

  function persist() {
    const doc = JSON.stringify({ version: 1, jobs }, null, 1);
    writing = writing.then(async () => {
      await mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, doc);
      await rename(tmp, file);
    }).catch((err) => log('warn', `Could not save the remix queue: ${err.message}`));
    return writing;
  }

  function trimFinished() {
    const finished = jobs.filter((j) => !ACTIVE.has(j.state));
    if (finished.length <= MAX_FINISHED) return;
    const drop = new Set(finished.slice(0, finished.length - MAX_FINISHED).map((j) => j.id));
    jobs = jobs.filter((j) => !drop.has(j.id));
  }

  function progressOf(job, stage, frac) {
    const stages = stagesOf(job);
    const weights = weightsOf(job);
    let done = 0;
    for (const st of stages) {
      if (st === stage) break;
      done += weights[st];
    }
    const f = Number.isFinite(frac) ? Math.max(0, Math.min(1, frac)) : 0;
    const total = stages.reduce((a, st) => a + weights[st], 0);
    return Math.min(100, Math.floor(((done + (weights[stage] || 0) * f) / total) * 1000) / 10);
  }

  /** Applies a patch to the running job, unless that run was cancelled or replaced (stale ctrl). */
  function update(job, ctrl, patch) {
    if (current?.ctrl !== ctrl || current.job !== job || job.state !== 'running') return false;
    Object.assign(job, patch);
    return true;
  }

  function enter(job, ctrl, stage) {
    if (!update(job, ctrl, { stage, percent: Math.max(job.percent, progressOf(job, stage, 0)) })) return false;
    persist();
    return true;
  }

  function finish(job, ctrl, patch) {
    if (!update(job, ctrl, { ...patch, finishedAt: now(), waiting: null })) return;
    current = null;
    trimFinished();
    persist();
    if (job.state === 'done') log('info', `Remix ready: ${job.title}`);
    else if (job.state === 'error') log('warn', `Remix failed (${job.title}): ${job.error?.message}`);
  }

  // ---- submit / cancel / run now ----

  /** Checks one source of a request: a scanned local library track. → { ok, entry, track } | httpError */
  function localSource(trackId, name) {
    if (typeof trackId !== 'string' || !trackId) return httpError(400, 'bad-request', `${name} is required`);
    if (trackId.startsWith('yt-')) return httpError(400, 'not-local', 'Remix Studio works only with your own music files');
    if (RX_ID_RE.test(trackId)) return httpError(400, 'not-local', 'A remix can’t be the source of another remix yet');
    if (!TRACK_ID_RE.test(trackId) || !library.isScanned?.(trackId)) return httpError(404, 'not-found', 'Unknown track');
    const entry = library.getFile(trackId);
    if (!entry) return httpError(404, 'not-found', 'Unknown track');
    return { ok: true, entry, track: library.getTrack(trackId) || {} };
  }

  /** The scorer's view of a library track: its stored analysis bounded by its real length (null: not analysed). */
  function scoringTrack(trackId, seconds) {
    const t = library.getTrack(trackId) || {};
    const meta = { id: trackId, title: t.title, artist: t.artist, genres: Array.isArray(t.genres) ? t.genres : [], energy: t.energy ?? null };
    const stored = library.analysis?.get(trackId) ?? null;
    return mashupTrack(meta, stored ? boundedAnalysis(stored, seconds ?? t.duration) : null);
  }

  /** POST /api/remix kind 'mashup': the vocal of vocalTrackId over the instrumental of instTrackId. */
  async function submitMashup(body) {
    const v = localSource(body.vocalTrackId, 'vocalTrackId');
    if (!v.ok) return v;
    const x = localSource(body.instTrackId, 'instTrackId');
    if (!x.ok) return x;
    const checked = normalizeMashup(body);
    if (!checked.ok) return httpError(400, 'bad-request', checked.error);
    const spec = checked.value;
    if (!runtime.ready) return httpError(409, 'not-installed', ERROR_MESSAGES['not-installed']);
    for (const t of [v.track, x.track]) {
      if (Number.isFinite(t.duration) && t.duration > MAX_SOURCE_SECONDS) return httpError(400, 'too-long', ERROR_MESSAGES['too-long']);
    }
    // what is known before the stems exist (the vocal regions of the vocal track are measured on its stem later)
    const score = scoreMashup(scoringTrack(body.vocalTrackId), scoringTrack(body.instTrackId), { provisional: true });
    if (!score.ok) return httpError(409, score.refuse, MASHUP_ERRORS[score.refuse] || 'These tracks can’t be mashed up');
    let vocalFingerprint, instFingerprint;
    try {
      [vocalFingerprint, instFingerprint] = await Promise.all([fingerprintFile(v.entry.file), fingerprintFile(x.entry.file)]);
    } catch {
      return httpError(404, 'source-missing', ERROR_MESSAGES['source-missing']);
    }
    const assetId = rxId(mashupKey(spec, { vocalTrackId: body.vocalTrackId, vocalFingerprint, instTrackId: body.instTrackId, instFingerprint }));
    const active = jobs.find((j) => j.assetId === assetId && ACTIVE.has(j.state));
    if (active) return { ok: true, job: snapshot(active) };
    const base = {
      id: `job-${randomBytes(6).toString('hex')}`, kind: 'mashup', trackId: body.instTrackId, spec, assetId,
      fingerprint: instFingerprint, vocalTrackId: body.vocalTrackId, vocalFingerprint, instTrackId: body.instTrackId,
      title: mashupTitle(v.track.title, x.track.title),
      sourceTitle: clip(x.track.title || '', 200), vocalTitle: clip(v.track.title || '', 200),
      artist: clip([v.track.artist, x.track.artist].filter(Boolean).join(' x '), 200),
      score: score.score, model: MODELS[spec.quality], plan: [...MASHUP_STAGES], stage: null, percent: 0, waiting: null,
      runNow: false, device: null, error: null, existing: false, rendered: false,
      estimateS: estimate((Number(v.track.duration) || 0) + (Number(x.track.duration) || 0) || undefined, spec.quality),
      createdAt: now(), startedAt: null, finishedAt: null,
    };
    if (assets.get(assetId)?.status === 'ready') {
      const job = { ...base, state: 'done', stage: 'register', percent: 100, existing: true, startedAt: now(), finishedAt: now() };
      jobs.push(job);
      trimFinished();
      await persist();
      return { ok: true, job: snapshot(job) };
    }
    if (jobs.filter((j) => j.state === 'queued').length >= MAX_QUEUED) return httpError(409, 'busy', 'The remix queue is full: wait for a job to finish');
    const job = { ...base, state: 'queued' };
    jobs.push(job);
    await persist();
    log('info', `Remix queued: ${job.title}`);
    pump();
    return { ok: true, job: snapshot(job) };
  }

  async function submit(body) {
    if (body?.kind === 'mashup') return submitMashup(body);
    const trackId = body?.trackId;
    if (typeof trackId !== 'string' || !trackId) return httpError(400, 'bad-request', 'trackId is required');
    if (trackId.startsWith('yt-')) return httpError(400, 'not-local', 'Remix Studio works only with your own music files');
    if (RX_ID_RE.test(trackId)) return httpError(400, 'not-local', 'A remix can’t be the source of another remix yet');
    if (!TRACK_ID_RE.test(trackId) || !library.isScanned?.(trackId)) return httpError(404, 'not-found', 'Unknown track');
    const entry = library.getFile(trackId);
    if (!entry) return httpError(404, 'not-found', 'Unknown track');
    const kind = body.kind ?? 'stem-edit';
    if (!JOB_KINDS.includes(kind)) return httpError(400, 'bad-request', `kind must be one of ${JOB_KINDS.join(', ')}`);
    const vocal = kind === 'vocal-remix';
    const checked = vocal ? normalizeVocalRemix(body) : normalizeStemEdit(body);
    if (!checked.ok) return httpError(400, 'bad-request', checked.error);
    const spec = checked.value;
    if (!runtime.ready) return httpError(409, 'not-installed', ERROR_MESSAGES['not-installed']);
    const track = library.getTrack(trackId) || {};
    if (Number.isFinite(track.duration) && track.duration > MAX_SOURCE_SECONDS) {
      return httpError(400, 'too-long', ERROR_MESSAGES['too-long']);
    }
    const stored = library.analysis?.get(trackId) ?? null;
    const analysis = vocal ? boundedAnalysis(stored, track.duration) : stored;
    if (vocal) {
      // what is known before the stems exist: grid, drift, meter, tempo fit (the vocal regions are measured later)
      const ok = checkVocalRemix(spec, analysis);
      if (!ok.ok) return httpError(409, ok.code, ok.error);
    } else {
      try {
        buildStemEditPlan(spec, analysis);
      } catch (err) {
        return httpError(409, err.code || 'bad-request', err.message);
      }
    }
    let fingerprint;
    try {
      fingerprint = await fingerprintFile(entry.file);
    } catch {
      return httpError(404, 'source-missing', ERROR_MESSAGES['source-missing']);
    }
    const assetId = rxId(vocal ? vocalRemixKey(spec, { trackId, fingerprint }) : recipeKey(spec, { trackId, fingerprint }));
    const active = jobs.find((j) => j.assetId === assetId && ACTIVE.has(j.state));
    if (active) return { ok: true, job: snapshot(active) };
    const base = {
      id: `job-${randomBytes(6).toString('hex')}`, kind, trackId, spec, assetId, fingerprint,
      title: vocal ? vocalRemixTitle(track.title, spec.style) : editTitle(track.title, spec.preset),
      sourceTitle: clip(track.title || '', 200), artist: clip(track.artist || '', 200),
      model: MODELS[spec.quality], plan: [...(vocal ? VOCAL_REMIX_STAGES : JOB_STAGES)], stage: null, percent: 0, waiting: null, runNow: false,
      device: null, error: null, existing: false, rendered: false, estimateS: estimate(track.duration, spec.quality),
      createdAt: now(), startedAt: null, finishedAt: null,
    };
    if (assets.get(assetId)?.status === 'ready') {
      const job = { ...base, state: 'done', stage: 'register', percent: 100, existing: true, startedAt: now(), finishedAt: now() };
      jobs.push(job);
      trimFinished();
      await persist();
      return { ok: true, job: snapshot(job) };
    }
    if (jobs.filter((j) => j.state === 'queued').length >= MAX_QUEUED) return httpError(409, 'busy', 'The remix queue is full: wait for a job to finish');
    const job = { ...base, state: 'queued' };
    jobs.push(job);
    await persist();
    log('info', `Remix queued: ${job.title}`);
    pump();
    return { ok: true, job: snapshot(job) };
  }

  function estimate(duration, quality) {
    const speed = runtime.speed;
    if (!Number.isFinite(duration) || !Number.isFinite(speed) || speed <= 0) return null;
    return Math.round((duration / speed) * (quality === 'high' ? 4 : 1) + duration / 40 + 5);
  }

  function cancel(id) {
    const job = find(id);
    if (!job) return httpError(404, 'not-found', 'Unknown remix job');
    if (!ACTIVE.has(job.state)) return httpError(409, 'not-running', 'That remix job has already finished');
    if (current?.job === job) {
      const { ctrl } = current;
      current = null;
      ctrl.abort(); // kills the worker process; the partial stems/render files are cleaned up on the next run
    }
    Object.assign(job, { state: 'cancelled', waiting: null, finishedAt: now() });
    trimFinished();
    persist();
    log('info', `Remix cancelled: ${job.title}`);
    pump();
    return { ok: true, job: snapshot(job) };
  }

  /** CPU mode: start this queued job now even though a set is playing (the user's explicit choice). */
  function runNow(id) {
    const job = find(id);
    if (!job) return httpError(404, 'not-found', 'Unknown remix job');
    if (job.state !== 'queued') return httpError(409, 'not-queued', 'That remix job is not waiting');
    job.runNow = true;
    persist();
    pump();
    return { ok: true, job: snapshot(job) };
  }

  // ---- the queue ----

  function pump() {
    if (closing || !started) return;
    if (current) {
      runtime.setPriority?.(setRunning() ? 'below-normal' : 'normal');
      return;
    }
    const job = jobs.find((j) => j.state === 'queued');
    if (!job) return;
    let waiting = null;
    if (runtime.setupState?.().state === 'running') waiting = 'setup';
    else if (!runtime.ready) waiting = 'runtime';
    else if (runtime.device === 'cpu' && setRunning() && !job.runNow) waiting = 'set-running';
    if (waiting) {
      if (job.waiting !== waiting) { job.waiting = waiting; persist(); }
      return;
    }
    job.waiting = null;
    run(job);
  }

  async function run(job) {
    const ctrl = new AbortController();
    current = { job, ctrl };
    Object.assign(job, { state: 'running', startedAt: job.startedAt ?? now(), error: null, percent: 0, stage: null });
    persist();
    runtime.setPriority?.(setRunning() ? 'below-normal' : 'normal');
    let release = () => {};
    try {
      await stage(job, ctrl, (r) => { release = r; });
    } catch (err) {
      if (closing || current?.ctrl !== ctrl) return;
      const code = typeof err?.code === 'string' ? err.code : 'internal';
      if (code === 'aborted') return;
      const message = (job.kind === 'vocal-remix' && vocalRemixMessage(code, err))
        || (job.kind === 'mashup' && Object.hasOwn(MASHUP_ERRORS, code) && MASHUP_ERRORS[code])
        || ERROR_MESSAGES[code] || clip(err?.message || 'The remix failed');
      finish(job, ctrl, { state: 'error', error: { code, message } });
    } finally {
      release();
      if (current?.ctrl === ctrl && job.state !== 'running') current = null;
      if (!closing) setTimeout(pump, 0);
    }
  }

  /**
   * Decodes an audio file to mono PCM at PCM_RATE with the sidecar (`pcm`) for the Node analysis; the file is deleted
   * right after reading. Progress maps onto [from, to] of `stage`. → { samples, sampleRate }
   */
  async function decodePcm({ worker, job, ctrl, signal, input, name, stage: st, from, to }) {
    await mkdir(pcmDir, { recursive: true });
    const out = path.join(pcmDir, `${job.id}-${name}.f32`);
    try {
      const res = await worker.request('pcm', { input, output: out, sampleRate: PCM_RATE, maxSeconds: MAX_SOURCE_SECONDS }, {
        signal,
        onProgress: ({ frac }) => update(job, ctrl, { percent: Math.max(job.percent, progressOf(job, st, from + (to - from) * (Number(frac) || 0))) }),
      });
      return { samples: await readPcm(out), sampleRate: Number(res?.sampleRate) || PCM_RATE };
    } finally {
      // also the sidecar's partial file, left behind when a cancel killed it mid-write
      await Promise.all([out, `${out}.part`].map((f) => rm(f, { force: true }).catch(() => {})));
    }
  }

  /**
   * Decoded audio left by an earlier cancelled job (a killed sidecar can hold its file open for a moment on Windows,
   * so the cancelling job's own cleanup may miss it). One job runs at a time: nothing else is in use.
   */
  async function cleanPcm(job) {
    await readdir(pcmDir).then((names) => Promise.all(names.filter((n) => !n.startsWith(`${job.id}-`))
      .map((n) => rm(path.join(pcmDir, n), { force: true }).catch(() => {})))).catch(() => {});
  }

  async function stage(job, ctrl, setRelease) {
    if (job.kind === 'mashup') return mashupStages(job, ctrl, setRelease);
    const worker = await runtime.ensureWorker();
    const entry = library.getFile(job.trackId);
    if (!entry) throw Object.assign(new Error(''), { code: 'source-missing' });
    const fp = await fingerprintFile(entry.file).catch(() => null);
    if (!fp) throw Object.assign(new Error(''), { code: 'source-missing' });
    if (fp !== job.fingerprint) throw Object.assign(new Error(''), { code: 'source-changed' });
    const { signal } = ctrl;
    const live = () => current?.ctrl === ctrl && !signal.aborted;

    // 1. separate (skipped when the stems of this file version are cached)
    if (!enter(job, ctrl, 'separate')) return;
    setRelease(await stems.acquire(job.trackId, job.model, job.fingerprint));
    let cached = await stems.lookup(job.trackId, job.model, job.fingerprint);
    const separatedNow = !cached;
    if (!cached) {
      const duration = library.getTrack(job.trackId)?.duration;
      const need = BASE_RAM + RAM_PER_SECOND * (Number.isFinite(duration) && duration > 0 ? duration : 600);
      if (freemem() < need) throw Object.assign(new Error(''), { code: 'low-memory' });
      const outDir = await stems.prepare(job.trackId, job.model, job.fingerprint);
      // The device the setup tested: the worker refuses ('cuda', 'igpu', 'npu') instead of silently falling back to the processor,
      // which would bypass the "CPU jobs wait while a set plays" rule above. It also checks the real decoded length.
      const device = SEPARATION_DEVICES.includes(runtime.device) ? runtime.device : 'auto';
      const res = await worker.request('separate', { input: entry.file, outDir, model: job.model, device, maxSeconds: MAX_SOURCE_SECONDS }, {
        signal,
        onProgress: ({ stage: st, frac }) => {
          const f = st === 'load' ? 0 : st === 'write' ? 0.95 + 0.05 * frac : 0.95 * frac;
          update(job, ctrl, { percent: Math.max(job.percent, progressOf(job, 'separate', f)) });
        },
      });
      if (!live()) return;
      update(job, ctrl, { device: res?.device || null });
      cached = await stems.commit(job.trackId, job.model, job.fingerprint, res || {});
      if (!cached) throw Object.assign(new Error('The separated stems are incomplete'), { code: 'internal' });
    }
    if (!live()) return;
    if (job.kind === 'vocal-remix') {
      await vocalRemixStages(job, ctrl, { worker, entry, cached, separatedNow, signal, live });
      return;
    }

    // 2. render (skipped when an earlier run already wrote the complete file)
    if (!enter(job, ctrl, 'render')) return;
    const sourceAnalysis = library.analysis?.get(job.trackId) ?? null;
    const plan = buildStemEditPlan(job.spec, sourceAnalysis);
    const output = assets.fileFor(job.assetId);
    let rendered = job.rendered ? await stat(output).then((s) => (s.size > 0 ? job.renderResult : null)).catch(() => null) : null;
    if (!rendered) {
      await mkdir(path.dirname(output), { recursive: true });
      rendered = await worker.request('render', { plan, stemsDir: cached.dir, output }, {
        signal,
        onProgress: ({ frac }) => update(job, ctrl, { percent: Math.max(job.percent, progressOf(job, 'render', frac)) }),
      });
      if (!live()) return;
      update(job, ctrl, { rendered: true, renderResult: rendered || {} });
      persist();
    }

    // 3. analyse (analysis v2). The vocal stem gives the vocal regions, stored on the SOURCE track's analysis and
    // inherited by the edit; a source nobody analysed yet is analysed here (worker_thread, PCM from the sidecar).
    // The edit's analysis is the source's (sample-aligned), shifted for the extended intro. Analysis problems never
    // fail the job: the edit is still made, its analysis then stays pending for the browser.
    if (!enter(job, ctrl, 'analyse')) return;
    let source = library.analysis?.get(job.trackId) ?? null;
    const hadSourceAnalysis = Boolean(source);
    const soft = (err) => {
      if (err?.code === 'aborted' || !live()) throw err;
      log('warn', `Remix analysis skipped (${job.title}): ${err?.message || err}`);
      return null;
    };
    const decode = (input, name, from, to) => decodePcm({ worker, job, ctrl, signal, input, name, stage: 'analyse', from, to });
    await cleanPcm(job);
    // The analysis store can change while this stage decodes and analyses (the browser re-analyses tracks and PUTs
    // the result): write against the latest entry, never the snapshot read above. A store error is soft too.
    const putAnalysis = (id, value) => Promise.resolve().then(() => library.analysis.put(id, value)).then(() => true, soft);
    // Regions measured by an earlier job on these same stems are reused (new stems: measured again).
    let vocalRegions = !separatedNow && Array.isArray(source?.vocalRegions) ? source.vocalRegions : null;
    let vocals = null;
    if (!vocalRegions && cached.files?.vocals) {
      vocals = await decode(cached.files.vocals, 'vocals', 0, 0.3).catch(soft);
      if (!live()) return;
      if (vocals && source) {
        vocalRegions = await analyser.vocalRegions(vocals.samples, vocals.sampleRate, { signal }).catch(soft);
        if (!live()) return;
      }
    }
    if (!source) {
      const mix = await decode(entry.file, 'source', 0.3, 0.6).catch(soft);
      if (!live()) return;
      const full = mix ? await analyser.analyse(mix.samples, mix.sampleRate, { vocals, signal }).catch(soft) : null;
      if (!live()) return;
      const checked = full ? validateAnalysis(full) : null;
      const latest = library.analysis?.get(job.trackId) ?? null;
      if (latest) {
        // analysed meanwhile (by the browser): that analysis wins; the vocal regions measured here are added to it
        source = latest;
        const regions = checked?.ok ? checked.value.vocalRegions : null;
        if (Array.isArray(regions) && !Array.isArray(latest.vocalRegions)) {
          const merged = validateAnalysis({ ...latest, vocalRegions: regions });
          if (merged.ok && await putAnalysis(job.trackId, merged.value)) source = merged.value;
        }
      } else if (checked?.ok) {
        source = checked.value;
        await putAnalysis(job.trackId, source);
      } else if (checked) {
        log('warn', `Source analysis not stored (${checked.error})`);
      }
    } else if (vocalRegions && source.vocalRegions !== vocalRegions) {
      const latest = library.analysis?.get(job.trackId) ?? source;
      const checked = validateAnalysis({ ...latest, vocalRegions });
      if (checked.ok) {
        source = checked.value;
        await putAnalysis(job.trackId, source);
      }
    } else {
      source = library.analysis?.get(job.trackId) ?? source;
    }
    if (!live()) return;
    update(job, ctrl, { percent: Math.max(job.percent, progressOf(job, 'analyse', 0.9)) });
    let analysisState = 'pending';
    const inherited = editAnalysis(source, plan, { duration: rendered?.duration });
    let assetVocals = null;
    if (inherited) {
      const checked = validateAnalysis(inherited);
      if (checked.ok) {
        if (!live()) return;
        const hadAnalysis = Boolean(library.analysis.get(job.assetId));
        let stored = true;
        try {
          await library.analysis.put(job.assetId, checked.value);
        } catch (err) {
          stored = false; // the edit is still made; its analysis stays pending for the browser
          if (live()) log('warn', `Remix analysis not stored (${job.title}): ${err?.message || err}`);
        }
        if (!live()) {
          // cancelled while writing: leave no orphan analysis behind (unless an earlier asset owns it)
          if (!hadAnalysis && !assets.has(job.assetId)) await Promise.resolve(library.analysis.remove?.(job.assetId)).catch(() => {});
          return;
        }
        if (stored) {
          analysisState = hadSourceAnalysis ? 'inherited' : 'analysed';
          assetVocals = Array.isArray(checked.value.vocalRegions) ? checked.value.vocalRegions : null;
        }
      } else {
        log('warn', `Remix analysis not stored (${checked.error})`);
      }
    }
    if (!live()) return;

    // 4. register: listed in the library, playable in sets
    if (!enter(job, ctrl, 'register')) return;
    const sourceTrack = library.getTrack(job.trackId) || {};
    const existed = assets.has(job.assetId);
    if (!live()) return;
    await assets.put({
      id: job.assetId,
      kind: 'stem-edit',
      title: job.title,
      artist: sourceTrack.artist || job.artist || '',
      album: sourceTrack.album || '',
      genres: Array.isArray(sourceTrack.genres) ? sourceTrack.genres.slice(0, 20) : [],
      hasArtwork: Boolean(sourceTrack.artwork),
      duration: Number(rendered?.duration) || null,
      sources: [{ trackId: job.trackId, fingerprint: job.fingerprint, role: 'full', title: job.sourceTitle }],
      stems: [{ trackId: job.trackId, model: job.model, fingerprint: job.fingerprint }],
      settings: { ...job.spec },
      render: { gainDb: rendered?.gainDb ?? null, peakDb: rendered?.peakDb ?? null, loudnessDb: rendered?.loudnessDb ?? null },
      analysis: analysisState,
      ...(assetVocals ? { vocalRegions: assetVocals } : {}),
      engine: { sonaraVersion: version, recipeVersion: RECIPE_VERSION, model: job.model, device: job.device },
    });
    if (!live()) {
      // cancelled while registering: the job says cancelled, so the asset must not stay listed
      if (!existed) await assets.remove(job.assetId).catch(() => {});
      return;
    }
    finish(job, ctrl, { state: 'done', stage: 'register', percent: 100 });
    stems.prune().catch((err) => log('warn', `Stem cache cleanup failed: ${err.message}`));
  }

  /**
   * The stages of a vocal remix after the separation (docs/REMIX.md §6):
   *  arrange   the vocal regions (measured on the vocal stem when unknown, stored on the source's analysis) and the
   *            RenderPlan (src/remix/vocalRemix.js: arrangement, drum hits, kit, mix chain);
   *  render    the sidecar executes the plan (skipped when an earlier run already wrote the complete file);
   *  analyse   the rendered file is decoded and analysed in the worker_thread (verification: its grid must be the
   *            remix tempo); the stored analysis is the plan's exact grid and sections over the measured analysis;
   *  register  listed in the library, playable in sets.
   * Unlike a stem edit, the vocal regions are required: their measurement errors fail the job.
   */
  async function vocalRemixStages(job, ctrl, { worker, entry, cached, separatedNow, signal, live }) {
    if (!enter(job, ctrl, 'arrange')) return;
    // the real length: what the separation decoded (host-measured), else the library's
    const realSeconds = Number(cached.meta?.duration) || Number(library.getTrack(job.trackId)?.duration) || null;
    let source = library.analysis?.get(job.trackId) ?? null;
    if (!source) throw Object.assign(new Error(VOCAL_REMIX_ERRORS['needs-analysis']), { code: 'needs-analysis' });
    await cleanPcm(job);
    let vocalRegions = !separatedNow && Array.isArray(source.vocalRegions) ? source.vocalRegions : null;
    if (!vocalRegions) {
      if (!cached.files?.vocals) throw Object.assign(new Error('The vocal stem is missing'), { code: 'internal' });
      const vocals = await decodePcm({ worker, job, ctrl, signal, input: cached.files.vocals, name: 'vocals', stage: 'arrange', from: 0, to: 0.5 });
      if (!live()) return;
      vocalRegions = await analyser.vocalRegions(vocals.samples, vocals.sampleRate, { signal });
      if (!live()) return;
      // stored on the source (against the latest entry: the browser may have re-analysed meanwhile)
      const latest = library.analysis?.get(job.trackId) ?? source;
      const checked = validateAnalysis({ ...latest, vocalRegions });
      if (checked.ok) {
        source = checked.value;
        try {
          await library.analysis.put(job.trackId, source);
        } catch (err) {
          if (!live()) return;
          log('warn', `Vocal regions not stored (${job.title}): ${err?.message || err}`);
        }
      }
    }
    if (!live()) return;
    const plan = buildVocalRemixPlan(job.spec, boundedAnalysis({ ...source, vocalRegions }, realSeconds));
    update(job, ctrl, {
      percent: Math.max(job.percent, progressOf(job, 'arrange', 1)),
      summary: {
        bpm: plan.bpm, sourceBpm: plan.fit.sourceBpm, feel: plan.fit.feel, drums: plan.drums, bars: plan.bars,
        duration: plan.duration, sections: plan.arrangement.map((x) => ({ section: x.section, startBar: x.startBar, bars: x.bars })),
      },
    });
    persist();

    if (!enter(job, ctrl, 'render')) return;
    const output = assets.fileFor(job.assetId);
    let rendered = job.rendered ? await stat(output).then((st) => (st.size > 0 ? job.renderResult : null)).catch(() => null) : null;
    if (!rendered) {
      await mkdir(path.dirname(output), { recursive: true });
      rendered = await worker.request('render', { plan, stemsDir: cached.dir, output }, {
        signal,
        onProgress: ({ frac }) => update(job, ctrl, { percent: Math.max(job.percent, progressOf(job, 'render', frac)) }),
      });
      if (!live()) return;
      update(job, ctrl, { rendered: true, renderResult: rendered || {} });
      persist();
    }

    if (!enter(job, ctrl, 'analyse')) return;
    let measured = null;
    try {
      const pcm = await decodePcm({ worker, job, ctrl, signal, input: output, name: 'remix', stage: 'analyse', from: 0, to: 0.5 });
      if (!live()) return;
      measured = await analyser.analyse(pcm.samples, pcm.sampleRate, { signal });
    } catch (err) {
      if (err?.code === 'aborted' || !live()) return;
      log('warn', `Remix analysis skipped (${job.title}): ${err?.message || err}`);
    }
    if (!live()) return;
    const { analysis, verify } = vocalRemixAnalysis(measured, plan, source, { duration: Number(rendered?.duration) || plan.duration });
    if (verify.bpmError !== null && verify.bpmError > 0.5) {
      log('warn', `Remix tempo check (${job.title}): measured ${verify.analysedBpm} BPM, built at ${plan.bpm} BPM`);
    }
    let analysisState = 'pending';
    const checked = validateAnalysis(analysis);
    if (checked.ok) {
      const hadAnalysis = Boolean(library.analysis.get(job.assetId));
      try {
        await library.analysis.put(job.assetId, checked.value);
        analysisState = measured ? 'analysed' : 'planned';
      } catch (err) {
        if (live()) log('warn', `Remix analysis not stored (${job.title}): ${err?.message || err}`);
      }
      if (!live()) {
        if (!hadAnalysis && !assets.has(job.assetId)) await Promise.resolve(library.analysis.remove?.(job.assetId)).catch(() => {});
        return;
      }
    } else {
      log('warn', `Remix analysis not stored (${checked.error})`);
    }

    if (!enter(job, ctrl, 'register')) return;
    const sourceTrack = library.getTrack(job.trackId) || {};
    const existed = assets.has(job.assetId);
    if (!live()) return;
    await assets.put({
      id: job.assetId,
      kind: 'vocal-remix',
      title: job.title,
      artist: sourceTrack.artist || job.artist || '',
      album: sourceTrack.album || '',
      genres: Array.isArray(sourceTrack.genres) ? sourceTrack.genres.slice(0, 20) : [],
      hasArtwork: Boolean(sourceTrack.artwork),
      duration: Number(rendered?.duration) || plan.duration,
      bpm: plan.bpm,
      sources: [{ trackId: job.trackId, fingerprint: job.fingerprint, role: 'full', title: job.sourceTitle, bpm: plan.fit.sourceBpm, rate: plan.stretch, semitones: 0 }],
      stems: [{ trackId: job.trackId, model: job.model, fingerprint: job.fingerprint }],
      settings: structuredClone(job.spec),
      arrangement: plan.arrangement,
      render: {
        gainDb: rendered?.gainDb ?? null, peakDb: rendered?.peakDb ?? null, truePeakDb: rendered?.truePeakDb ?? null,
        loudnessDb: rendered?.loudnessDb ?? null, targetLufs: rendered?.targetLufs ?? plan.master.targetLufs, verify,
      },
      analysis: analysisState,
      ...(checked.ok ? { vocalRegions: checked.value.vocalRegions ?? [] } : {}),
      engine: { sonaraVersion: version, recipeVersion: VOCAL_REMIX_VERSION, model: job.model, device: job.device },
    });
    if (!live()) {
      if (!existed) await assets.remove(job.assetId).catch(() => {});
      return;
    }
    finish(job, ctrl, { state: 'done', stage: 'register', percent: 100 });
    stems.prune().catch((err) => log('warn', `Stem cache cleanup failed: ${err.message}`));
  }

  /**
   * A mashup (src/remix/mashupPlan.js), after the queue picked it:
   *  separate  both tracks (each skipped when its stems are cached; both held against eviction until the job ends);
   *  arrange   the vocal regions of the vocal track (measured on its vocal stem when unknown, stored on its analysis),
   *            the full score (refused pairs fail with the scorer's code), the alignment and the RenderPlan;
   *  render    the sidecar renders B's bed + A's vocal clips (each clip stretched and shifted on its own);
   *  analyse   the render is decoded and analysed (worker_thread) for loudness and a tempo check; the stored analysis
   *            is B's grid, key and sections (B is never moved) with A's vocal regions on the mashup timeline;
   *  register  listed in the library with both sources.
   */
  async function mashupStages(job, ctrl, setRelease) {
    const worker = await runtime.ensureWorker();
    const { signal } = ctrl;
    const live = () => current?.ctrl === ctrl && !signal.aborted;
    const sources = [
      { role: 'vocals', trackId: job.vocalTrackId, fingerprint: job.vocalFingerprint },
      { role: 'instrumental', trackId: job.instTrackId, fingerprint: job.fingerprint },
    ];
    for (const s of sources) {
      const entry = library.getFile(s.trackId);
      if (!entry) throw Object.assign(new Error(''), { code: 'source-missing' });
      const fp = await fingerprintFile(entry.file).catch(() => null);
      if (!fp) throw Object.assign(new Error(''), { code: 'source-missing' });
      if (fp !== s.fingerprint) throw Object.assign(new Error(''), { code: 'source-changed' });
      s.entry = entry;
    }

    // 1. separate both (the vocal track first: its stem decides whether the pair works at all)
    if (!enter(job, ctrl, 'separate')) return;
    const releases = [];
    setRelease(() => { for (const r of releases) r(); });
    for (const [i, s] of sources.entries()) {
      releases.push(await stems.acquire(s.trackId, job.model, s.fingerprint));
      if (!live()) return;
      s.cached = await stems.lookup(s.trackId, job.model, s.fingerprint);
      s.separatedNow = !s.cached;
      if (s.cached) continue;
      const duration = library.getTrack(s.trackId)?.duration;
      const need = BASE_RAM + RAM_PER_SECOND * (Number.isFinite(duration) && duration > 0 ? duration : 600);
      if (freemem() < need) throw Object.assign(new Error(''), { code: 'low-memory' });
      const outDir = await stems.prepare(s.trackId, job.model, s.fingerprint);
      const device = SEPARATION_DEVICES.includes(runtime.device) ? runtime.device : 'auto';
      const res = await worker.request('separate', { input: s.entry.file, outDir, model: job.model, device, maxSeconds: MAX_SOURCE_SECONDS }, {
        signal,
        onProgress: ({ stage: st, frac }) => {
          const f = st === 'load' ? 0 : st === 'write' ? 0.95 + 0.05 * frac : 0.95 * frac;
          update(job, ctrl, { percent: Math.max(job.percent, progressOf(job, 'separate', (i + f) / sources.length)) });
        },
      });
      if (!live()) return;
      update(job, ctrl, { device: res?.device || job.device || null });
      s.cached = await stems.commit(s.trackId, job.model, s.fingerprint, res || {});
      if (!s.cached) throw Object.assign(new Error('The separated stems are incomplete'), { code: 'internal' });
    }
    if (!live()) return;
    const [voc, inst] = sources;

    // 2. arrange: vocal regions, the full score, the alignment, the plan
    if (!enter(job, ctrl, 'arrange')) return;
    await cleanPcm(job);
    const seconds = (s) => Number(s.cached.meta?.duration) || Number(library.getTrack(s.trackId)?.duration) || null;
    let vocalSource = library.analysis?.get(voc.trackId) ?? null;
    const instSource = library.analysis?.get(inst.trackId) ?? null;
    if (!vocalSource || !instSource) throw Object.assign(new Error(MASHUP_ERRORS['not-analysed']), { code: 'not-analysed' });
    let vocalRegions = !voc.separatedNow && Array.isArray(vocalSource.vocalRegions) ? vocalSource.vocalRegions : null;
    if (!vocalRegions) {
      if (!voc.cached.files?.vocals) throw Object.assign(new Error('The vocal stem is missing'), { code: 'internal' });
      const pcm = await decodePcm({ worker, job, ctrl, signal, input: voc.cached.files.vocals, name: 'vocals', stage: 'arrange', from: 0, to: 0.6 });
      if (!live()) return;
      vocalRegions = await analyser.vocalRegions(pcm.samples, pcm.sampleRate, { signal });
      if (!live()) return;
      const latest = library.analysis?.get(voc.trackId) ?? vocalSource;
      const checked = validateAnalysis({ ...latest, vocalRegions });
      if (checked.ok) {
        vocalSource = checked.value;
        try {
          await library.analysis.put(voc.trackId, vocalSource);
        } catch (err) {
          if (!live()) return;
          log('warn', `Vocal regions not stored (${job.title}): ${err?.message || err}`);
        }
      }
    }
    if (!live()) return;
    const meta = (id) => {
      const t = library.getTrack(id) || {};
      return { id, title: t.title, artist: t.artist, genres: Array.isArray(t.genres) ? t.genres : [], energy: t.energy ?? null };
    };
    const instBounded = boundedAnalysis(instSource, seconds(inst));
    const vocalTrack = mashupTrack(meta(voc.trackId), boundedAnalysis({ ...vocalSource, vocalRegions }, seconds(voc)));
    const instTrack = mashupTrack(meta(inst.trackId), instBounded);
    const score = scoreMashup(vocalTrack, instTrack);
    if (!score.ok) throw Object.assign(new Error(MASHUP_ERRORS[score.refuse] || 'These tracks can’t be mashed up'), { code: score.refuse });
    const plan = buildMashupPlan(vocalTrack, instTrack, score, { spec: job.spec, instAnalysis: instBounded, length: instBounded.duration });
    update(job, ctrl, {
      percent: Math.max(job.percent, progressOf(job, 'arrange', 1)),
      score: score.score,
      summary: {
        bpm: plan.bpm, rate: plan.rate, semitones: plan.semitones, score: score.score, duration: plan.duration,
        clips: plan.align.clips, unplaced: plan.align.unplaced, entry: plan.align.entry,
        reasons: score.reasons.map((r) => ({ code: r.code, text: r.text })),
      },
    });
    persist();

    // 3. render
    if (!enter(job, ctrl, 'render')) return;
    const output = assets.fileFor(job.assetId);
    let rendered = job.rendered ? await stat(output).then((st) => (st.size > 0 ? job.renderResult : null)).catch(() => null) : null;
    if (!rendered) {
      await mkdir(path.dirname(output), { recursive: true });
      rendered = await worker.request('render', { plan, stemsDir: inst.cached.dir, vocalStemsDir: voc.cached.dir, output }, {
        signal,
        onProgress: ({ frac }) => update(job, ctrl, { percent: Math.max(job.percent, progressOf(job, 'render', frac)) }),
      });
      if (!live()) return;
      update(job, ctrl, { rendered: true, renderResult: rendered || {} });
      persist();
    }

    // 4. analyse (soft: the mashup is still made when the measurement fails)
    if (!enter(job, ctrl, 'analyse')) return;
    let measured = null;
    try {
      const pcm = await decodePcm({ worker, job, ctrl, signal, input: output, name: 'mashup', stage: 'analyse', from: 0, to: 0.5 });
      if (!live()) return;
      measured = await analyser.analyse(pcm.samples, pcm.sampleRate, { signal });
    } catch (err) {
      if (err?.code === 'aborted' || !live()) return;
      log('warn', `Remix analysis skipped (${job.title}): ${err?.message || err}`);
    }
    if (!live()) return;
    const { analysis, verify } = mashupAnalysis(measured, plan, instBounded, { ...vocalSource, vocalRegions }, { duration: Number(rendered?.duration) || plan.duration });
    let analysisState = 'pending';
    const checked = validateAnalysis(analysis);
    if (checked.ok) {
      const hadAnalysis = Boolean(library.analysis.get(job.assetId));
      try {
        await library.analysis.put(job.assetId, checked.value);
        analysisState = 'inherited';
      } catch (err) {
        if (live()) log('warn', `Remix analysis not stored (${job.title}): ${err?.message || err}`);
      }
      if (!live()) {
        if (!hadAnalysis && !assets.has(job.assetId)) await Promise.resolve(library.analysis.remove?.(job.assetId)).catch(() => {});
        return;
      }
    } else {
      log('warn', `Remix analysis not stored (${checked.error})`);
    }

    // 5. register
    if (!enter(job, ctrl, 'register')) return;
    const vt = library.getTrack(voc.trackId) || {};
    const it = library.getTrack(inst.trackId) || {};
    const existed = assets.has(job.assetId);
    if (!live()) return;
    await assets.put({
      id: job.assetId,
      kind: 'mashup',
      title: job.title,
      artist: [vt.artist, it.artist].filter(Boolean).join(' x ') || job.artist || '',
      album: it.album || '',
      genres: [...new Set([...(Array.isArray(it.genres) ? it.genres : []), ...(Array.isArray(vt.genres) ? vt.genres : [])])].slice(0, 20),
      hasArtwork: Boolean(vt.artwork || it.artwork),
      duration: Number(rendered?.duration) || plan.duration,
      bpm: plan.bpm,
      score: score.score,
      sources: [
        { trackId: voc.trackId, fingerprint: voc.fingerprint, role: 'vocals', title: job.vocalTitle, bpm: vocalTrack.bpm, rate: plan.rate, semitones: plan.semitones },
        { trackId: inst.trackId, fingerprint: inst.fingerprint, role: 'instrumental', title: job.sourceTitle, bpm: instTrack.bpm, rate: 1, semitones: 0 },
      ],
      stems: sources.map((s) => ({ trackId: s.trackId, model: job.model, fingerprint: s.fingerprint })),
      settings: structuredClone(job.spec),
      arrangement: plan.arrangement,
      render: {
        gainDb: rendered?.gainDb ?? null, peakDb: rendered?.peakDb ?? null, truePeakDb: rendered?.truePeakDb ?? null,
        loudnessDb: rendered?.loudnessDb ?? null, targetLufs: rendered?.targetLufs ?? plan.master.targetLufs, verify,
      },
      analysis: analysisState,
      ...(checked.ok ? { vocalRegions: checked.value.vocalRegions ?? [] } : {}),
      engine: { sonaraVersion: version, recipeVersion: MASHUP_VERSION, model: job.model, device: job.device },
    });
    if (!live()) {
      if (!existed) await assets.remove(job.assetId).catch(() => {});
      return;
    }
    finish(job, ctrl, { state: 'done', stage: 'register', percent: 100 });
    stems.prune().catch((err) => log('warn', `Stem cache cleanup failed: ${err.message}`));
  }

  /**
   * Boot, before the API serves requests: loads the saved queue (a job that was running goes back to the queue).
   * Merges with anything already in memory instead of replacing it, so a job submitted early is never lost.
   */
  async function load() {
    if (loaded) return;
    loaded = true;
    let saved = [];
    try {
      const doc = JSON.parse(await readFile(file, 'utf8'));
      const list = Array.isArray(doc?.jobs) ? doc.jobs : [];
      saved = list.filter((j) => j && typeof j === 'object' && JOB_ID_RE.test(j.id) && TRACK_ID_RE.test(j.trackId) && RX_ID_RE.test(j.assetId));
    } catch {
      saved = [];
    }
    let resumed = 0;
    for (const j of saved) {
      if (j.state === 'running') {
        Object.assign(j, { state: 'queued', stage: null, percent: 0 });
        resumed += 1;
      }
    }
    if (resumed) log('info', `Resuming ${resumed} remix job${resumed === 1 ? '' : 's'} after a restart`);
    await rm(pcmDir, { recursive: true, force: true }).catch(() => {}); // decoded audio left by a crash
    const known = new Set(jobs.map((j) => j.id));
    jobs = [...saved.filter((j) => !known.has(j.id)), ...jobs];
    if (jobs.length > saved.length) persist();
  }

  /** After the first library scan: starts the queue timer and the first queued job. */
  function start() {
    started = true;
    if (pollMs > 0 && !timer) {
      timer = setInterval(pump, pollMs);
      timer.unref?.();
    }
    pump();
  }

  /** load() + start() (kept for callers that have both at once). */
  async function recover() {
    await load();
    start();
  }

  return {
    submit,
    cancel,
    runNow,
    load,
    start,
    recover,
    pump,
    get: (id) => snapshot(find(id)),
    list: () => [...jobs].reverse().map(snapshot),
    get active() { return Boolean(current); },
    /** Server shutdown: stops the running job without marking it cancelled (load() requeues it). */
    async close() {
      closing = true;
      clearInterval(timer);
      timer = null;
      current?.ctrl.abort();
      await writing;
    },
  };
}
