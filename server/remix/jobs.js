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
import { RX_ID_RE, TRACK_ID_RE, validateAnalysis } from '../analysis-store.js';
import { PCM_RATE, createAnalyser, readPcm } from './analyse.js';
import { rxId } from './assets.js';
import { fingerprintFile } from './stems.js';

export const JOB_STAGES = Object.freeze(['separate', 'render', 'analyse', 'register']);
export const JOB_WEIGHTS = Object.freeze({ separate: 68, render: 22, analyse: 6, register: 4 });
export const MAX_QUEUED = 20;
export const MAX_FINISHED = 50;
export const MAX_SOURCE_SECONDS = 20 * 60;
export const JOB_ID_RE = /^job-[0-9a-f]{12}$/;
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
  cuda: 'The graphics card failed during the separation. Set up the remix engine again to switch to the processor',
  'worker-crashed': 'The remix engine stopped unexpectedly. Try again',
  spawn: 'The remix engine could not start. Set up the remix engine again',
  'not-installed': 'Set up the remix engine first',
  'source-missing': 'The source track is no longer in your library',
  'source-changed': 'The source file changed after the remix was requested. Create it again',
  'too-long': `Tracks longer than ${MAX_SOURCE_SECONDS / 60} minutes can't be remixed yet`,
  'needs-analysis': 'The extended intro needs the track’s beat grid: let SONARA analyse the track first',
});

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
  const snapshot = (j) => (j ? { ...j, plan: [...j.plan], spec: { ...j.spec, gains: j.spec.gains ? { ...j.spec.gains } : null }, error: j.error ? { ...j.error } : null } : null);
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

  function progressOf(stage, frac) {
    let done = 0;
    for (const st of JOB_STAGES) {
      if (st === stage) break;
      done += JOB_WEIGHTS[st];
    }
    const f = Number.isFinite(frac) ? Math.max(0, Math.min(1, frac)) : 0;
    const total = JOB_STAGES.reduce((a, st) => a + JOB_WEIGHTS[st], 0);
    return Math.min(100, Math.floor(((done + JOB_WEIGHTS[stage] * f) / total) * 1000) / 10);
  }

  /** Applies a patch to the running job, unless that run was cancelled or replaced (stale ctrl). */
  function update(job, ctrl, patch) {
    if (current?.ctrl !== ctrl || current.job !== job || job.state !== 'running') return false;
    Object.assign(job, patch);
    return true;
  }

  function enter(job, ctrl, stage) {
    if (!update(job, ctrl, { stage, percent: Math.max(job.percent, progressOf(stage, 0)) })) return false;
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

  async function submit(body) {
    const trackId = body?.trackId;
    if (typeof trackId !== 'string' || !trackId) return httpError(400, 'bad-request', 'trackId is required');
    if (trackId.startsWith('yt-')) return httpError(400, 'not-local', 'Remix Studio works only with your own music files');
    if (RX_ID_RE.test(trackId)) return httpError(400, 'not-local', 'A remix can’t be the source of another remix yet');
    if (!TRACK_ID_RE.test(trackId) || !library.isScanned?.(trackId)) return httpError(404, 'not-found', 'Unknown track');
    const entry = library.getFile(trackId);
    if (!entry) return httpError(404, 'not-found', 'Unknown track');
    const checked = normalizeStemEdit(body);
    if (!checked.ok) return httpError(400, 'bad-request', checked.error);
    const spec = checked.value;
    if (!runtime.ready) return httpError(409, 'not-installed', ERROR_MESSAGES['not-installed']);
    const track = library.getTrack(trackId) || {};
    if (Number.isFinite(track.duration) && track.duration > MAX_SOURCE_SECONDS) {
      return httpError(400, 'too-long', ERROR_MESSAGES['too-long']);
    }
    const analysis = library.analysis?.get(trackId) ?? null;
    try {
      buildStemEditPlan(spec, analysis);
    } catch (err) {
      return httpError(409, err.code || 'bad-request', err.message);
    }
    let fingerprint;
    try {
      fingerprint = await fingerprintFile(entry.file);
    } catch {
      return httpError(404, 'source-missing', ERROR_MESSAGES['source-missing']);
    }
    const assetId = rxId(recipeKey(spec, { trackId, fingerprint }));
    const active = jobs.find((j) => j.assetId === assetId && ACTIVE.has(j.state));
    if (active) return { ok: true, job: snapshot(active) };
    const base = {
      id: `job-${randomBytes(6).toString('hex')}`, kind: 'stem-edit', trackId, spec, assetId, fingerprint,
      title: editTitle(track.title, spec.preset), sourceTitle: clip(track.title || '', 200), artist: clip(track.artist || '', 200),
      model: MODELS[spec.quality], plan: [...JOB_STAGES], stage: null, percent: 0, waiting: null, runNow: false,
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
      const message = ERROR_MESSAGES[code] || clip(err?.message || 'The remix failed');
      finish(job, ctrl, { state: 'error', error: { code, message } });
    } finally {
      release();
      if (current?.ctrl === ctrl && job.state !== 'running') current = null;
      if (!closing) setTimeout(pump, 0);
    }
  }

  async function stage(job, ctrl, setRelease) {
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
      // The device the setup tested: the worker refuses ('cuda') instead of silently falling back to the processor,
      // which would bypass the "CPU jobs wait while a set plays" rule above. It also checks the real decoded length.
      const device = ['cuda', 'mps', 'cpu'].includes(runtime.device) ? runtime.device : 'auto';
      const res = await worker.request('separate', { input: entry.file, outDir, model: job.model, device, maxSeconds: MAX_SOURCE_SECONDS }, {
        signal,
        onProgress: ({ stage: st, frac }) => {
          const f = st === 'load' ? 0 : st === 'write' ? 0.95 + 0.05 * frac : 0.95 * frac;
          update(job, ctrl, { percent: Math.max(job.percent, progressOf('separate', f)) });
        },
      });
      if (!live()) return;
      update(job, ctrl, { device: res?.device || null });
      cached = await stems.commit(job.trackId, job.model, job.fingerprint, res || {});
      if (!cached) throw Object.assign(new Error('The separated stems are incomplete'), { code: 'internal' });
    }
    if (!live()) return;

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
        onProgress: ({ frac }) => update(job, ctrl, { percent: Math.max(job.percent, progressOf('render', frac)) }),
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
    const decode = async (input, name, from, to) => {
      await mkdir(pcmDir, { recursive: true });
      const out = path.join(pcmDir, `${job.id}-${name}.f32`);
      try {
        const res = await worker.request('pcm', { input, output: out, sampleRate: PCM_RATE, maxSeconds: MAX_SOURCE_SECONDS }, {
          signal,
          onProgress: ({ frac }) => update(job, ctrl, { percent: Math.max(job.percent, progressOf('analyse', from + (to - from) * (Number(frac) || 0))) }),
        });
        return { samples: await readPcm(out), sampleRate: Number(res?.sampleRate) || PCM_RATE };
      } finally {
        // also the sidecar's partial file, left behind when a cancel killed it mid-write
        await Promise.all([out, `${out}.part`].map((f) => rm(f, { force: true }).catch(() => {})));
      }
    };
    // Decoded audio left by an earlier cancelled job (a killed sidecar can hold its file open for a moment on
    // Windows, so the cancelling job's own cleanup may miss it). One job runs at a time: nothing else is in use.
    await readdir(pcmDir).then((names) => Promise.all(names.filter((n) => !n.startsWith(`${job.id}-`))
      .map((n) => rm(path.join(pcmDir, n), { force: true }).catch(() => {})))).catch(() => {});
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
    update(job, ctrl, { percent: Math.max(job.percent, progressOf('analyse', 0.9)) });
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
