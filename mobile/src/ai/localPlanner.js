// On-device AI planner: the free local planner of the desktop page, running on the phone itself (llama.rn, the
// React Native binding of llama.cpp). No computer involved.
//
// Device rule (the user's, the same as the desktop): the GPU first, the NPU only when a measured self-test shows it
// faster than the processor, else the processor. setup() downloads the model at the user's click and then runs
// the self-test once; the chosen device is stored. A plan only ever runs on the stored device: if it fails there,
// plan() answers null (the built-in planner takes over), the device is dropped and the setup card asks for a new
// self-test. It never switches device silently in the middle of a job.
//
// Contract (shared with the standalone core, mobile/src/standalone):
//   createLocalPlanner({ storage }) -> {
//     status()  -> Promise<{ state, device, model, progress, phase, error, bench }>
//                  state: 'unsupported' | 'not-installed' | 'downloading' | 'testing' | 'needs-test' | 'ready' | 'error'
//                  device: 'gpu' | 'npu' | 'cpu' | null   (the device the self-test chose)
//                  bench: { gpu?, npu?, cpu? } each { ok, tokensPerSecond } from the last self-test, or null
//     setup({ onProgress, signal }) -> Promise<status>    download + verify (if needed) + self-test; never throws
//     selfTest({ onProgress, signal }) -> Promise<status> measure again (after a device failed); never throws
//     remove()  -> Promise<status>                        cancels a download, deletes the model
//     plan({ moodId, text }) -> Promise<{ spec, source: 'local' } | null>
//                  the exact body POST /api/plan returns on the desktop; null on ANY problem so the caller falls
//                  back to the built-in planner
//   }
//   Extras: planJourney({ moodId, text }) -> spec | null (drop-in for the DJSession planner slot), release().
//
// The prompt, JSON schema, reply parsing and validation are the desktop's own (src/ai/journeySpec.js, copied by
// mobile/scripts/build-ai-shared.mjs): LOCAL_SYSTEM_PROMPT + buildUserMessage, JSON-schema constrained output,
// parseJsonReply -> matchesSpecShape (the zod-free mirror of server/ai.js JourneySpecSchema) -> normalizeSpec.
//
// Native pieces come in through `runtime` (./nativeRuntime.js on the phone, a fake in mobile/test), so this file
// is plain JavaScript. setup()/selfTest()/remove()/plan() never throw; error codes are i18n keys under 'ai.error.*'.

import { MODEL, MIN_RAM_BYTES, DISK_MARGIN_BYTES, isAllowedModelUrl } from './model.js';
import { chooseDevice, confirmDevice, deviceOrder, initParamsFor, tokensPerSecond, totalRamFrom } from './devices.js';
import {
  JOURNEY_SPEC_JSON_SCHEMA,
  LOCAL_SYSTEM_PROMPT,
  MAX_TEXT_LENGTH,
  buildUserMessage,
  matchesSpecShape,
  normalizeSpec,
  parseJsonReply,
} from './shared/journeySpec.js';

export const STORAGE_KEY = 'sonara.ai.local.v2';
/** Same bound as the desktop's local planner (src/ai/localLlm.js): the first plan also loads the model. */
export const PLAN_TIMEOUT_MS = 120_000;
/** One device of the self-test: load the model + a short answer. A device slower than this is no use for plans. */
export const TEST_TIMEOUT_MS = 90_000;
/** Tokens the self-test generates per device (short: battery). */
export const TEST_TOKENS = 32;
/** The model (about 1.1 GB of RAM) is let go after this long without a plan. */
export const IDLE_RELEASE_MS = 3 * 60_000;
export const CONTEXT_SIZE = 4096; // system prompt ~1k tokens + request + a plan of up to MAX_TOKENS
export const MAX_TOKENS = 1024;
export const TEMPERATURE = 0.4; // the desktop's local planner uses the same
export const STOP_WORDS = Object.freeze(['<|im_end|>', '<|endoftext|>']);
/** Codes in status().error; the setup card shows t(`ai.error.${code}`). */
export const ERROR_CODES = Object.freeze([
  'no-runtime', 'low-ram', 'network', 'disk-full', 'size-mismatch', 'hash-mismatch', 'bad-host', 'failed',
  'no-device', 'device-failed',
]);

const MOOD_ID_MAX = 40;
const KIND_RE = /^(gpu|npu|cpu)$/;

/** POST /api/plan body -> the same clean { moodId, text } server/api.js passes on. */
export function sanitizeRequest(request) {
  const r = request && typeof request === 'object' ? request : {};
  return {
    moodId: typeof r.moodId === 'string' && r.moodId ? r.moodId.slice(0, MOOD_ID_MAX) : 'custom',
    text: typeof r.text === 'string' ? r.text.slice(0, MAX_TEXT_LENGTH) : '',
  };
}

/** The chat the desktop's local planner sends (planWithLocal in src/ai/localLlm.js). */
export function buildPlanMessages({ moodId, text }) {
  return [
    { role: 'system', content: LOCAL_SYSTEM_PROMPT },
    { role: 'user', content: buildUserMessage({ moodId, text }) },
  ];
}

/** llama.rn completion() parameters: JSON-schema constrained (a GBNF grammar in llama.cpp), no thinking. */
export function completionParams(messages) {
  return {
    messages,
    jinja: true,
    enable_thinking: false,
    response_format: { type: 'json_schema', json_schema: { strict: true, schema: JOURNEY_SPEC_JSON_SCHEMA } },
    temperature: TEMPERATURE,
    n_predict: MAX_TOKENS,
    stop: [...STOP_WORDS],
  };
}

/** The self-test's short, deterministic job: the same chat template, a fixed number of tokens. */
export function testParams() {
  return {
    messages: [{ role: 'user', content: 'Count from 1 to 40, separated by commas.' }],
    jinja: true,
    enable_thinking: false,
    temperature: 0,
    n_predict: TEST_TOKENS,
    stop: [...STOP_WORDS],
  };
}

/** Model text -> the /api/plan response body ({ spec, source: 'local' }), or null when it is not a usable plan. */
export function replyToResponse(text) {
  const raw = parseJsonReply(text);
  if (!raw || !matchesSpecShape(raw)) return null;
  const spec = normalizeSpec(raw);
  return spec ? { spec, source: 'local' } : null;
}

const isAbort = (e, signal) => !!signal?.aborted || e?.name === 'AbortError';
const abortError = () => Object.assign(new Error('Aborted'), { name: 'AbortError' });

class SetupError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function makeMemoryStorage() {
  const m = new Map();
  return {
    getItem: async (k) => (m.has(k) ? m.get(k) : null),
    setItem: async (k, v) => void m.set(k, String(v)),
    removeItem: async (k) => void m.delete(k),
  };
}

function defaultRuntime() {
  try {
    // Lazy so node:test (and phones without the native module) never load React Native code.
    // eslint-disable-next-line global-require
    return require('./nativeRuntime.js').createNativeRuntime();
  } catch {
    return null;
  }
}

function cleanBench(b) {
  if (!b || typeof b !== 'object') return null;
  const out = {};
  for (const k of ['gpu', 'npu', 'cpu']) {
    const r = b[k];
    if (!r || typeof r !== 'object') continue;
    out[k] = {
      ok: r.ok === true,
      tokensPerSecond: Number.isFinite(r.tokensPerSecond) ? Math.round(r.tokensPerSecond * 10) / 10 : null,
      ...(r.crashed ? { crashed: true } : {}),
      ...(r.crashed && typeof r.detail === 'string' && r.detail.trim() ? { detail: r.detail.trim().slice(0, DETAIL_MAX) } : {}),
    };
  }
  return Object.keys(out).length ? out : null;
}

/** Longest crash detail kept per device (why Android says the app closed + the AI library's last log lines). */
const DETAIL_MAX = 1500;

/**
 * runtime (see ./nativeRuntime.js):
 *   version, backendDevices(), freeDiskBytes(), modelDir(), ensureDir(dir), fileSize(path), deleteFile(path),
 *   moveFile(from, to), sha256(path), download({ url, to, offset, onBytes, signal }), initContext(params)
 *   -> ctx { gpu, devices, completion(params), stopCompletion(), release() }
 *   optional: watch(on) keeps the AI library's recent log lines while a device runs; crashReport(sinceMs) -> why the
 *   app closed after sinceMs (Android's exit record) and those log lines, as text, or null.
 */
export function createLocalPlanner({
  storage = makeMemoryStorage(),
  runtime = defaultRuntime(),
  timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id) },
  now = () => Date.now(),
  planTimeoutMs = PLAN_TIMEOUT_MS,
  testTimeoutMs = TEST_TIMEOUT_MS,
  idleReleaseMs = IDLE_RELEASE_MS,
  log = () => {},
} = {}) {
  // persisted: { installed, device, bench, testedAt, pending: { kind, job: 'test'|'plan' } | null, runtimeVersion }
  let saved = null;
  let probed = null; // { supported, reason, devices, ram }
  let setupRun = null; // { promise, controller, progress, phase, listeners }
  let lastError = null;
  let active = null; // { kind, ctx }
  let idleTimer = null;
  let queue = Promise.resolve();

  const dir = () => runtime.modelDir();
  const modelPath = () => `${dir()}${MODEL.file}`;
  const partPath = () => `${modelPath()}.part`;

  async function load() {
    if (saved) return saved;
    let s = null;
    try {
      const raw = await storage.getItem(STORAGE_KEY);
      s = raw ? JSON.parse(raw) : null;
    } catch {
      s = null;
    }
    const pending = s?.pending && KIND_RE.test(s.pending.kind)
      ? { kind: s.pending.kind, job: s.pending.job === 'plan' ? 'plan' : 'test', at: Number.isFinite(s.pending.at) ? s.pending.at : 0 }
      : null;
    saved = {
      installed: s?.installed && s.installed.sha256 === MODEL.sha256 ? s.installed : null,
      device: typeof s?.device === 'string' && KIND_RE.test(s.device) ? s.device : null,
      bench: cleanBench(s?.bench),
      testedAt: Number.isFinite(s?.testedAt) ? s.testedAt : null,
      pending: null,
      runtimeVersion: s?.runtimeVersion ?? null,
    };
    // A new llama.rn build may run differently: measure again before the next plan.
    if (runtime && saved.runtimeVersion !== (runtime.version ?? null)) {
      saved.device = null;
      saved.bench = null;
      saved.testedAt = null;
      saved.runtimeVersion = runtime.version ?? null;
    }
    // The app died while loading or running the model (a native crash can't be caught): record it. A crash in the
    // self-test marks that device failed; a crash during a plan drops the chosen device until a new self-test.
    if (pending) {
      log('warn', `On-device AI: the app stopped while using the ${pending.kind}`);
      let detail = null;
      try {
        detail = (await runtime?.crashReport?.(pending.at)) || null;
      } catch {
        detail = null;
      }
      const crash = { ok: false, tokensPerSecond: null, crashed: true, ...(detail ? { detail: String(detail).slice(0, DETAIL_MAX) } : {}) };
      saved.bench = { ...(saved.bench || {}), [pending.kind]: crash };
      if (detail) log('warn', `On-device AI crash on the ${pending.kind}: ${String(detail).slice(0, 300)}`);
      if (pending.job === 'plan' && saved.device === pending.kind) {
        saved.device = null;
        lastError = 'device-failed';
      }
    }
    await persist();
    return saved;
  }

  function watch(on) {
    try {
      runtime?.watch?.(on);
    } catch {
      /* diagnostics only */
    }
  }

  async function persist() {
    try {
      await storage.setItem(STORAGE_KEY, JSON.stringify(saved));
    } catch {
      /* best effort */
    }
  }

  async function probe() {
    if (probed) return probed;
    if (!runtime) return (probed = { supported: false, reason: 'no-runtime', devices: [], ram: null });
    let devices = [];
    try {
      devices = (await runtime.backendDevices()) || [];
    } catch {
      devices = [];
    }
    if (!devices.length) return (probed = { supported: false, reason: 'no-runtime', devices, ram: null });
    const ram = totalRamFrom(devices);
    if (!ram || ram < MIN_RAM_BYTES) return (probed = { supported: false, reason: 'low-ram', devices, ram });
    return (probed = { supported: true, reason: null, devices, ram });
  }

  function fileSize(path) {
    try {
      return Math.max(0, Number(runtime.fileSize(path)) || 0);
    } catch {
      return 0;
    }
  }

  async function modelPresent(s) {
    return !!s.installed && fileSize(modelPath()) === MODEL.sizeBytes;
  }

  function shape(state, extra = {}) {
    return { state, device: null, model: null, progress: null, phase: null, error: null, bench: null, ram: probed?.ram ?? null, ...extra };
  }

  async function status() {
    const env = await probe();
    if (!env.supported) return shape('unsupported', { error: env.reason });
    const s = await load();
    const base = { device: s.device, model: MODEL.name, bench: s.bench };
    if (setupRun) {
      return shape(setupRun.phase === 'test' ? 'testing' : 'downloading', { ...base, progress: setupRun.progress, phase: setupRun.phase });
    }
    if (await modelPresent(s)) {
      if (s.device) return shape('ready', { ...base, progress: 1 });
      if (lastError) return shape('error', { ...base, progress: 1, error: lastError });
      return shape('needs-test', { ...base, progress: 1 });
    }
    if (s.installed) {
      // The file vanished (cleared storage): back to not installed.
      s.installed = null;
      s.device = null;
      await persist();
    }
    const part = fileSize(partPath());
    const progress = part > 0 && part <= MODEL.sizeBytes ? part / MODEL.sizeBytes : null;
    if (lastError) return shape('error', { ...base, progress, error: lastError });
    return shape('not-installed', { ...base, progress });
  }

  function report(phase, progress, extra = {}) {
    if (!setupRun) return;
    setupRun.phase = phase;
    setupRun.progress = Math.max(0, Math.min(1, progress));
    const snapshot = {
      state: phase === 'test' ? 'testing' : 'downloading', device: null, model: MODEL.name, progress: setupRun.progress,
      error: null, phase, bench: null, ...extra,
    };
    for (const fn of setupRun.listeners) {
      try {
        fn(snapshot);
      } catch {
        /* a UI callback must not break the download */
      }
    }
  }

  async function download(signal) {
    if (!isAllowedModelUrl(MODEL.url)) throw new SetupError('bad-host');
    await runtime.ensureDir(dir());
    let have = fileSize(partPath());
    if (have > MODEL.sizeBytes) {
      await runtime.deleteFile(partPath());
      have = 0;
    }
    if (have < MODEL.sizeBytes) {
      let free = null;
      try {
        free = runtime.freeDiskBytes();
      } catch {
        free = null;
      }
      if (Number.isFinite(free) && free < MODEL.sizeBytes - have + DISK_MARGIN_BYTES) throw new SetupError('disk-full');
      report('download', have / MODEL.sizeBytes);
      // The first URL is checked above, but a redirect may lead anywhere: never let a transfer write more than the
      // model's size (the SHA-256 check below still guards what is loaded).
      const transfer = new AbortController();
      const stop = () => transfer.abort();
      if (signal?.aborted) transfer.abort();
      else signal?.addEventListener?.('abort', stop, { once: true });
      let overflow = false;
      try {
        await runtime.download({
          url: MODEL.url,
          to: partPath(),
          offset: have,
          signal: transfer.signal,
          onBytes: (bytes) => {
            if (bytes > MODEL.sizeBytes) {
              overflow = true;
              transfer.abort();
              return;
            }
            report('download', bytes / MODEL.sizeBytes);
          },
        });
        if (overflow) throw abortError();
      } catch (e) {
        if (overflow) {
          await runtime.deleteFile(partPath());
          throw new SetupError('size-mismatch');
        }
        if (isAbort(e, signal)) throw e;
        throw new SetupError('network');
      } finally {
        signal?.removeEventListener?.('abort', stop);
      }
    }
    if (signal?.aborted) throw abortError();
    const size = fileSize(partPath());
    if (size !== MODEL.sizeBytes) {
      // Too big can never become right; too small resumes next time.
      if (size > MODEL.sizeBytes) await runtime.deleteFile(partPath());
      throw new SetupError(size > MODEL.sizeBytes ? 'size-mismatch' : 'network');
    }
    report('verify', 1);
    let hash = '';
    try {
      hash = String(await runtime.sha256(partPath())).toLowerCase();
    } catch {
      throw new SetupError('failed');
    }
    if (hash !== MODEL.sha256) {
      await runtime.deleteFile(partPath());
      throw new SetupError('hash-mismatch');
    }
    await runtime.deleteFile(modelPath());
    await runtime.moveFile(partPath(), modelPath());
    const s = await load();
    s.installed = { file: MODEL.file, sha256: MODEL.sha256, size: MODEL.sizeBytes };
    s.device = null;
    await persist();
  }

  /** Loads the model on one device, or throws. Respects the deadline. */
  async function openOn(kind, env, deadline) {
    const r = await within(
      // One sequence with the whole context (n_parallel / kv_unified): the plan prompt never shares the cache.
      Promise.resolve(runtime.initContext({
        model: modelPath(),
        n_ctx: CONTEXT_SIZE,
        n_parallel: 1,
        kv_unified: true,
        use_mlock: false,
        ...initParamsFor(kind, env.devices),
      })),
      deadline - now(),
      (late) => late?.release?.().catch?.(() => {}),
    );
    if (r.timedOut) throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
    const ctx = r.value;
    if (!confirmDevice(kind, ctx)) {
      try {
        await ctx?.release?.();
      } catch {
        /* ignore */
      }
      throw new Error(`${kind} not used`);
    }
    return ctx;
  }

  /** Measures every device present (GPU, NPU, CPU) with a short job and stores the choice. */
  async function runSelfTest(env, signal) {
    await releaseContext();
    const s = await load();
    const kinds = deviceOrder(env.devices);
    const results = {};
    for (let i = 0; i < kinds.length; i++) {
      const kind = kinds[i];
      if (signal?.aborted) throw abortError();
      report('test', i / kinds.length, { device: kind });
      // A device that crashed the app last time is not tried again (that would crash it again).
      if (s.bench?.[kind]?.crashed) {
        results[kind] = { ...s.bench[kind], ok: false, tokensPerSecond: null, crashed: true };
        continue;
      }
      s.pending = { kind, job: 'test', at: now() };
      await persist();
      watch(true);
      const deadline = now() + testTimeoutMs;
      let ctx = null;
      try {
        ctx = await openOn(kind, env, deadline);
        const started = now();
        const r = await within(Promise.resolve(ctx.completion(testParams())), deadline - now());
        if (r.timedOut) {
          try { await ctx.stopCompletion?.(); } catch { /* ignore */ }
          results[kind] = { ok: false, tokensPerSecond: null };
        } else {
          const tps = tokensPerSecond(r.value, now() - started);
          results[kind] = { ok: tps !== null, tokensPerSecond: tps };
        }
      } catch {
        results[kind] = { ok: false, tokensPerSecond: null };
      } finally {
        try { await ctx?.release?.(); } catch { /* ignore */ }
      }
      watch(false);
      s.pending = null;
      await persist();
      log('info', `On-device AI self-test: ${kind} ${results[kind].ok ? `${results[kind].tokensPerSecond} tokens/s` : 'failed'}`);
    }
    s.bench = cleanBench(results);
    s.device = chooseDevice(results);
    s.testedAt = now();
    await persist();
    if (!s.device) throw new SetupError('no-device');
  }

  function startRun(job, { onProgress, signal } = {}) {
    if (!setupRun) {
      const controller = new AbortController();
      const run = { controller, progress: 0, phase: job === 'test' ? 'test' : 'download', listeners: new Set(), promise: null };
      setupRun = run;
      lastError = null;
      run.promise = (async () => {
        try {
          const env = await probe();
          const s = await load();
          if (job === 'setup' && !(await modelPresent(s))) await download(controller.signal);
          await enqueue(() => runSelfTest(env, controller.signal));
          lastError = null;
        } catch (e) {
          lastError = isAbort(e, controller.signal) ? null : (e instanceof SetupError ? e.code : 'failed');
          if (lastError) log('warn', `On-device AI setup failed: ${lastError}`);
        } finally {
          setupRun = null;
        }
        return status();
      })();
    }
    const run = setupRun;
    if (typeof onProgress === 'function') run.listeners.add(onProgress);
    const onAbort = () => run.controller.abort();
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    return run.promise.finally(() => {
      run.listeners.delete(onProgress);
      signal?.removeEventListener?.('abort', onAbort);
    });
  }

  async function setup(opts = {}) {
    try {
      const env = await probe();
      if (!env.supported) return status();
      const s = await load();
      if (!setupRun && (await modelPresent(s)) && s.device) return status();
      return await startRun('setup', opts);
    } catch {
      return status();
    }
  }

  /**
   * Follows the setup or self-test already running (a screen that was left and opened again): same result and
   * progress as the original caller, and `signal` cancels it. Never starts a new job: with none running -> status().
   */
  async function follow(opts = {}) {
    try {
      if (!setupRun) return status();
      return await startRun(setupRun.phase === 'test' ? 'test' : 'setup', opts);
    } catch {
      return status();
    }
  }

  async function selfTest(opts = {}) {
    try {
      const env = await probe();
      if (!env.supported) return status();
      const s = await load();
      if (!setupRun && !(await modelPresent(s))) return status();
      // A device that closed the app stays skipped: trying it again would close the app again, every time. It is
      // measured again only with a new llama.rn build (see load()), which may run on it.
      return await startRun('test', opts);
    } catch {
      return status();
    }
  }

  async function releaseContext() {
    if (idleTimer !== null) {
      timers.clearTimeout(idleTimer);
      idleTimer = null;
    }
    const a = active;
    active = null;
    if (a) {
      try {
        await a.ctx.release();
      } catch {
        /* already gone */
      }
    }
  }

  async function remove() {
    if (setupRun) {
      const run = setupRun;
      run.controller.abort();
      await run.promise.catch(() => {});
    }
    await enqueue(async () => {
      await releaseContext();
      for (const p of [modelPath(), partPath()]) {
        try {
          await runtime.deleteFile(p);
        } catch {
          /* not there */
        }
      }
      const s = await load();
      Object.assign(s, { installed: null, device: null, bench: null, testedAt: null, pending: null });
      await persist();
      lastError = null;
    }).catch(() => {});
    return status();
  }

  function enqueue(job) {
    const next = queue.then(job, job);
    queue = next.catch(() => {});
    return next;
  }

  /** Resolves with the promise's value, or { timedOut: true } after ms; onLate(value) gets a late value. */
  function within(promise, ms, onLate) {
    return new Promise((resolve, reject) => {
      if (ms <= 0) {
        promise.then((v) => onLate?.(v), () => {});
        resolve({ timedOut: true });
        return;
      }
      let done = false;
      const id = timers.setTimeout(() => {
        if (done) return;
        done = true;
        promise.then((v) => onLate?.(v), () => {});
        resolve({ timedOut: true });
      }, ms);
      promise.then(
        (value) => {
          if (done) return onLate?.(value);
          done = true;
          timers.clearTimeout(id);
          resolve({ value });
        },
        (err) => {
          if (done) return;
          done = true;
          timers.clearTimeout(id);
          reject(err);
        },
      );
    });
  }

  /** The stored device failed during a plan: drop it (no silent switch) and ask for a new self-test. */
  async function deviceFailed(kind) {
    const s = await load();
    s.pending = null;
    if (s.device === kind) s.device = null;
    s.bench = { ...(s.bench || {}), [kind]: { ok: false, tokensPerSecond: null } };
    lastError = 'device-failed';
    await persist();
    log('warn', `On-device AI: the ${kind} failed during a plan; run the self-test again`);
  }

  function scheduleIdleRelease() {
    if (idleTimer !== null) timers.clearTimeout(idleTimer);
    idleTimer = active ? timers.setTimeout(() => {
      idleTimer = null;
      enqueue(releaseContext);
    }, idleReleaseMs) : null;
  }

  async function planNow(request) {
    if (setupRun) return null;
    const env = await probe();
    if (!env.supported) return null;
    const s = await load();
    if (!(await modelPresent(s)) || !s.device) return null;
    const kind = s.device;
    const deadline = now() + planTimeoutMs;
    const messages = buildPlanMessages(sanitizeRequest(request));
    s.pending = { kind, job: 'plan', at: now() };
    await persist();
    watch(true);
    try {
      if (!active || active.kind !== kind) {
        await releaseContext();
        let ctx;
        try {
          ctx = await openOn(kind, env, deadline);
        } catch (e) {
          if (e?.code === 'TIMEOUT') return null; // slow, not broken: the built-in planner covers this set
          await deviceFailed(kind);
          return null;
        }
        active = { kind, ctx };
      }
      let r;
      try {
        r = await within(Promise.resolve(active.ctx.completion(completionParams(messages))), deadline - now());
      } catch {
        await releaseContext();
        await deviceFailed(kind);
        return null;
      }
      if (r.timedOut) {
        try {
          await active?.ctx.stopCompletion?.();
        } catch {
          /* ignore */
        }
        return null;
      }
      const out = r.value || {};
      const text = typeof out.content === 'string' && out.content.trim() ? out.content : out.text;
      return replyToResponse(text);
    } finally {
      watch(false);
      if (s.pending) {
        s.pending = null;
        await persist();
      }
    }
  }

  async function plan(request) {
    try {
      return await enqueue(async () => {
        try {
          return await planNow(request);
        } finally {
          scheduleIdleRelease();
        }
      });
    } catch {
      return null;
    }
  }

  async function planJourney(request) {
    return (await plan(request))?.spec ?? null;
  }

  async function release() {
    await enqueue(releaseContext).catch(() => {});
  }

  return { status, setup, selfTest, follow, remove, plan, planJourney, release };
}
