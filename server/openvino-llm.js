// The free AI planner on the laptop's own graphics or NPU (docs/FREE-AI.md section 2.8): a small instruct model that
// OpenVINO GenAI runs on the integrated Intel GPU (Arc / Iris, device 'igpu') or the NPU (Intel AI Boost, 'npu'), so
// planning a set leaves the processor to the decks. Backend id 'openvino' next to Ollama and LM Studio.
//
// Device order (the same for every AI job SONARA runs): a working NVIDIA card first (there Ollama plans, and Auto
// prefers it), then the integrated GPU, then the NPU only when the measurement shows it faster than the processor.
// The setup measures each device once and stores the winner (MEASURE_FILE); plans use exactly that device and fail
// with a clear error when it is missing, never moving to another one mid-job.
//
// Pieces:
//  - the model: one pinned Hugging Face revision (OV_MODEL), downloaded over HTTPS from huggingface.co and its CDN
//    hosts only, resumable, checked against the published sizes and hashes, kept in <LOCALAPPDATA>/Sonara/models
//    (Windows) or <dataDir>/models;
//  - the worker: server/remix/llm_worker.py in the remix engine's Python, started with the remix runtime's worker
//    client (stdin/stdout JSON), loads the pipeline once and is stopped after IDLE_MS without work;
//  - the setup job: one click in Settings → AI planner. Like server/ollama-setup.js: one server-owned job with
//    weighted stages, cancel, and steps that are skipped when already done.
// Nothing is downloaded, installed or started unless the host page asks for it; absolute paths never reach the page.

import { spawn as nodeSpawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_TEST_TEXT, validateLocalReply } from './ai.js';
import { downloadFile } from './ollama-setup.js';
import {
  OPENVINO_PACKAGES, OPENVINO_PLATFORMS, cleanUvEnv, createWorkerClient, defaultModelsDir, defaultRuntimeDir, runCommand, scrubPaths, sha256File,
} from './remix/runtime.js';
import { JOURNEY_SPEC_JSON_SCHEMA, LOCAL_SYSTEM_PROMPT, buildUserMessage, parseJsonReply } from '../src/ai/journeySpec.js';

export { OPENVINO_PACKAGES, defaultModelsDir };
export const LLM_WORKER_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'remix', 'llm_worker.py');
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * The model: Qwen2.5 1.5B Instruct, weights in symmetric INT4 (group size 128) as OpenVINO IR, published by the
 * OpenVINO organisation. Apache-2.0. Only the files OpenVINO GenAI needs are downloaded (no tokenizer.json /
 * vocab.json: the tokenizer is the converted OpenVINO one). `sha256` comes from the Hugging Face API's LFS info,
 * `blobId` is the git blob hash of the small files; both were read for this exact revision.
 */
export const OV_MODEL = Object.freeze({
  id: 'qwen2.5-1.5b-instruct-int4-ov',
  name: 'Qwen2.5 1.5B Instruct',
  repo: 'OpenVINO/Qwen2.5-1.5B-Instruct-int4-ov',
  revision: '4d14c299e35d8b74e3471f9e92bd1377fae50736',
  license: 'Apache-2.0',
  licenseUrl: 'https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct/blob/main/LICENSE',
  url: 'https://huggingface.co/OpenVINO/Qwen2.5-1.5B-Instruct-int4-ov',
  files: Object.freeze([
    { name: 'openvino_model.bin', size: 909864660, sha256: 'c06a0c7346e6cad8dea0cdf3f0e11f4f5d3dbc49fa79366b867d17cba7a1c73d' },
    { name: 'openvino_model.xml', size: 2435810, blobId: 'f437f0fad6a47bcb7c924d5e078331598e4d1b25' },
    { name: 'openvino_tokenizer.bin', size: 5588628, sha256: '03c324c45a915c87e03c095b739c567371e5e5e131bf13b2052ac9e659b582cc' },
    { name: 'openvino_tokenizer.xml', size: 25114, blobId: '7c098bc06fadecd3da4954bedd7d1758ffb220cb' },
    { name: 'openvino_detokenizer.bin', size: 2189639, sha256: '3ca47601554a3b871c1e45e8f31aa6e17d726365c075fb430d1a2089484ae8d6' },
    { name: 'openvino_detokenizer.xml', size: 9594, blobId: 'f0bad5b134aff533559768e0add58eeb736bff29' },
    { name: 'config.json', size: 772, blobId: '19b0e46db16fb7843e7a495029a9b64f165dbe63' },
    { name: 'generation_config.json', size: 242, blobId: '5df76225f4dd4775813b505f9071b6713d8a1e2e' },
    { name: 'tokenizer_config.json', size: 7336, blobId: '895a05f7a8830a0814ae0aeea48c55032f435cd7' },
    { name: 'special_tokens_map.json', size: 613, blobId: 'ac23c0aaa2434523c494330aeb79c58395378103' },
    { name: 'added_tokens.json', size: 605, blobId: '482ced4679301bf287ebb310bdd1790eb4514232' },
  ].map((f) => Object.freeze(f))),
});
export const MODEL_BYTES = OV_MODEL.files.reduce((a, f) => a + f.size, 0);
/** Hard cap for one model folder (the pinned files are 0.92 GB). */
export const MODEL_MAX_BYTES = 1.5 * 1024 ** 3;
export const MODEL_MARKER = 'sonara-model.json';
/** The measured devices and the chosen one, next to the model. */
export const MEASURE_FILE = 'sonara-device.json';

/** The devices this backend may plan on, in the order they are preferred. */
export const LLM_DEVICES = Object.freeze(['igpu', 'npu']);
export const DEVICE_LABELS = Object.freeze({ igpu: 'Intel graphics', npu: 'NPU', cpu: 'processor' });

/**
 * Generation settings. The NPU runs static shapes: the longest prompt (the planner's system prompt is about 1050
 * tokens, the listener's text at most 1000 characters) and the room left for the answer (a plan is 250-500 tokens).
 */
export const PIPELINE = Object.freeze({ maxPromptLen: 2048, minResponseLen: 768, maxNewTokens: 700, temperature: 0 });
/** The measurement: the real planner prompt, a short answer; a plan's time is estimated for PLAN_TOKENS tokens. */
export const MEASURE = Object.freeze({ maxNewTokens: 48, planTokens: 400 });
export const IDLE_MS = 10 * 60_000;

/**
 * The plan schema with bounds for grammar-constrained decoding: a 1.5B model left alone keeps adding search queries
 * until it runs out of tokens (measured: 20+ near-identical queries, cut off, no JSON). Every list gets the limits
 * the planner prompt asks for, and strings a sane length, so a plan always closes within maxNewTokens.
 */
export const PLAN_SCHEMA = Object.freeze(boundedPlanSchema(JOURNEY_SPEC_JSON_SCHEMA));

export function boundedPlanSchema(schema) {
  const s = structuredClone(schema);
  const p = s.properties;
  p.label = { ...p.label, maxLength: 60 };
  p.segments = { ...p.segments, minItems: 2, maxItems: 6 };
  const seg = p.segments.items.properties;
  seg.genres = { ...seg.genres, minItems: 1, maxItems: 4, items: { ...seg.genres.items, maxLength: 40 } };
  p.searchQueries = { ...p.searchQueries, minItems: 6, maxItems: 12, items: { ...p.searchQueries.items, maxLength: 80 } };
  return s;
}
const PACKAGES_TIMEOUT_MS = 30 * 60_000;
const API_TIMEOUT_MS = 20_000;
const MEASURE_TIMEOUT_MS = 5 * 60_000; // one device: the first load compiles the model (a minute on an old NPU driver)
const MAX_REDIRECTS = 5;
const STATUS_TTL_MS = 30_000;

const clip = (s, n = 200) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

// ---------------------------------------------------------------------------------------------------------
// What this computer has (server/hardware.js profile and the remix engine's measurement). Pure, for tests.

/**
 * Whether a working NVIDIA card plans (Ollama on CUDA). The remix engine's setup knows best: it found CUDA working
 * ('cuda') or not (it measured the other devices). Before that setup: an NVIDIA card in the hardware profile.
 */
export function nvidiaWorks(profile, runtimeDevice = null) {
  if (runtimeDevice === 'cuda') return true;
  if (['igpu', 'npu', 'cpu'].includes(runtimeDevice)) return false;
  return Array.isArray(profile?.gpus) && profile.gpus.some((g) => g?.vendor === 'nvidia');
}

/**
 * What SONARA can use for this backend.
 * `preferred`: Auto plans here before Ollama, because no NVIDIA card works (Ollama would run on the processor).
 * → { present, igpu: { name }|null, npu: { name, driver?, minDriver?, driverOutdated? }|null, supported, preferred,
 *     reason: null | 'none' | 'vendor' | 'platform' }
 */
export function deviceSupport(profile, { platform = process.platform, arch = process.arch, runtimeDevice = null } = {}) {
  const intelGpu = (Array.isArray(profile?.gpus) ? profile.gpus : []).find((g) => g?.vendor === 'intel');
  const npuName = clip(profile?.npu?.name, 80);
  // The PCI ID's vendor (server/hardware.js) when known; the name only for profiles without one.
  const npuVendor = profile?.npu?.vendor;
  const intelNpu = npuName && (npuVendor ? npuVendor === 'intel' : /intel|ai boost/i.test(`${npuName} ${profile?.cpu?.name || ''}`));
  const igpu = intelGpu ? { name: clip(intelGpu.name, 80) } : null;
  const npu = npuName ? { ...profile.npu, name: npuName } : null;
  const present = Boolean(igpu || npu);
  let reason = null;
  if (!present) reason = 'none';
  else if (!igpu && !intelNpu) reason = 'vendor';
  else if (!OPENVINO_PLATFORMS.includes(`${platform}-${arch}`)) reason = 'platform';
  const supported = reason === null;
  return { present, igpu, npu, supported, preferred: supported && !nvidiaWorks(profile, runtimeDevice), reason };
}

/** A plan's estimated time on a measured device (first token + PLAN_TOKENS at the measured speed), or Infinity. */
export function estimatePlanMs(m) {
  if (!m?.ok || !Number.isFinite(m.tokPerS) || m.tokPerS <= 0) return Infinity;
  return (Number.isFinite(m.ttftMs) ? m.ttftMs : 0) + (MEASURE.planTokens / m.tokPerS) * 1000;
}

/**
 * The device to plan on, from the measurements { igpu?, npu?, cpu? } (each { ok, ttftMs, tokPerS }).
 * Graphics first: the integrated GPU whenever it works; else the NPU, only when it is faster than the processor (so
 * the processor must have been measured). → 'igpu' | 'npu' | null
 */
export function chooseLlmDevice(measured) {
  const gpu = estimatePlanMs(measured?.igpu);
  const npu = estimatePlanMs(measured?.npu);
  const cpu = estimatePlanMs(measured?.cpu);
  if (Number.isFinite(gpu)) return 'igpu';
  if (Number.isFinite(npu) && Number.isFinite(cpu) && npu < cpu) return 'npu';
  return null;
}

/** Whether the processor must be measured too: only to decide whether the NPU may be used (no working graphics). */
export function needsCpuMeasure(measured) {
  return Number.isFinite(estimatePlanMs(measured?.npu)) && !Number.isFinite(estimatePlanMs(measured?.igpu));
}

// ---------------------------------------------------------------------------------------------------------
// Downloads: HTTPS to huggingface.co and its CDN hosts only

/** huggingface.co, and the *.hf.co hosts its downloads redirect to (cas-bridge.xethub.hf.co, cdn-lfs*.hf.co, …). */
export function isAllowedDownloadUrl(url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return false;
  const host = u.hostname.toLowerCase();
  return host === 'huggingface.co' || (host.endsWith('.hf.co') && /^[a-z0-9.-]+$/.test(host));
}

/**
 * A fetch that follows redirects itself and refuses every hop that leaves the allowlist (so a redirect cannot take
 * the download, or its Range header, anywhere else). Same signature as fetch.
 */
export function createAllowlistFetch(fetchImpl = globalThis.fetch, { allowed = isAllowedDownloadUrl, maxRedirects = MAX_REDIRECTS } = {}) {
  return async function allowlistFetch(url, init = {}) {
    let current = String(url);
    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (!allowed(current)) {
        throw Object.assign(new Error(`Downloads only come from huggingface.co (refused ${safeHost(current)})`), { code: 'insecure' });
      }
      const res = await fetchImpl(current, { ...init, redirect: 'manual' });
      const location = res.status >= 300 && res.status < 400 ? res.headers?.get?.('location') : null;
      if (!location) return res;
      try { await res.body?.cancel?.(); } catch { /* nothing to read */ }
      current = new URL(location, current).href;
    }
    throw Object.assign(new Error('Too many redirects'), { code: 'network' });
  };
}

function safeHost(url) {
  try { return new URL(url).hostname.slice(0, 80); } catch { return 'an invalid address'; }
}

export const resolveUrl = (model, file) => `https://huggingface.co/${model.repo}/resolve/${model.revision}/${encodeURIComponent(file)}`;
export const apiUrl = (model) => `https://huggingface.co/api/models/${model.repo}/revision/${model.revision}?blobs=true`;

/**
 * Compares the Hugging Face API's answer for the pinned revision with the pinned file list.
 * → { ok: true } | { ok: false, error }
 */
export function checkApiManifest(model, body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.siblings)) return { ok: false, error: 'Hugging Face sent an unexpected answer' };
  if (typeof body.sha === 'string' && body.sha !== model.revision) return { ok: false, error: 'Hugging Face answered for a different revision' };
  const byName = new Map(body.siblings.filter((s) => s && typeof s.rfilename === 'string').map((s) => [s.rfilename, s]));
  for (const f of model.files) {
    const s = byName.get(f.name);
    if (!s) return { ok: false, error: `${f.name} is missing from the model repository` };
    const size = s.lfs?.size ?? s.size;
    if (size !== f.size) return { ok: false, error: `${f.name} has a different size on Hugging Face` };
    if (f.sha256 && s.lfs?.sha256 !== f.sha256) return { ok: false, error: `${f.name} has a different checksum on Hugging Face` };
    if (f.blobId && s.blobId && s.blobId !== f.blobId) return { ok: false, error: `${f.name} has a different checksum on Hugging Face` };
  }
  return { ok: true };
}

/** git's blob hash (what the Hugging Face API lists as blobId for files kept outside LFS). */
export function gitBlobSha1(buffer) {
  return createHash('sha1').update(`blob ${buffer.length}\0`).update(buffer).digest('hex');
}

async function gitBlobSha1File(file) {
  const { size } = await stat(file);
  return new Promise((resolve, reject) => {
    const hash = createHash('sha1').update(`blob ${size}\0`);
    createReadStream(file).on('error', reject).on('data', (d) => hash.update(d)).on('end', () => resolve(hash.digest('hex')));
  });
}

/** Checks one downloaded file. → true | false */
export async function verifyModelFile(file, entry, { sha256 = sha256File, blobSha1 = gitBlobSha1File } = {}) {
  try {
    if ((await stat(file)).size !== entry.size) return false;
    if (entry.sha256) return (await sha256(file)) === entry.sha256;
    if (entry.blobId) return (await blobSha1(file)) === entry.blobId;
    return false;
  } catch {
    return false;
  }
}

/** The remix engine's Python (server/remix/runtime.js puts its venv in <runtimeDir>/venv). */
export function venvPythonPath(runtimeDir, platform = process.platform) {
  const p = platform === 'win32' ? path.win32 : path.posix;
  return platform === 'win32' ? p.join(runtimeDir, 'venv', 'Scripts', 'python.exe') : p.join(runtimeDir, 'venv', 'bin', 'python');
}

/** Environment for every Python SONARA starts for this backend: OpenVINO and Hugging Face telemetry off. */
export function workerEnv(env = process.env) {
  return {
    ...env,
    OPENVINO_TELEMETRY_OPTOUT: '1',
    HF_HUB_DISABLE_TELEMETRY: '1',
    HF_HUB_OFFLINE: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
  };
}

// ---------------------------------------------------------------------------------------------------------
// The setup job

export const STAGE_WEIGHTS = Object.freeze({ check: 1, packages: 12, download: 66, verify: 5, measure: 11, test: 4, select: 1 });

export function idleSetup() {
  return {
    state: 'idle', stage: null, plan: [], percent: 0, completed: 0, total: 0, cancellable: false,
    error: null, needs: null, test: null, measured: null, device: null, startedAt: null, finishedAt: null,
  };
}

/** Planner-facing errors from the worker (its codes and the worker client's). → { code, error } */
export function describeWorkerError(err) {
  const c = typeof err?.code === 'string' ? err.code : 'internal';
  switch (c) {
    case 'aborted': return { code: 'timeout', error: 'Cancelled' };
    case 'spawn': return { code: 'unreachable', error: 'Could not start the AI on the graphics / NPU (the remix engine’s Python is missing)' };
    case 'worker-crashed': case 'stopped': return { code: 'unreachable', error: 'The AI on the graphics / NPU stopped unexpectedly' };
    case 'no-openvino': return { code: 'unreachable', error: 'OpenVINO is not installed in the remix engine: run the setup again' };
    case 'no-model': return { code: 'unreachable', error: 'The AI model is not downloaded: run the setup again' };
    case 'no-device': return { code: 'unreachable', error: `${clip(scrubPaths(err.message), 120) || 'The device chosen at setup is not available'}. Run the setup again to measure the devices once more` };
    case 'prompt-too-long': return { code: 'http', error: 'The request is too long for the model on the NPU' };
    case 'low-memory': return { code: 'http', error: 'Not enough memory for the AI model' };
    case 'load': return { code: 'unreachable', error: clip(scrubPaths(err.message), 240) || 'Could not load the model' };
    default: return { code: 'http', error: clip(scrubPaths(err?.message || 'The AI failed'), 240) };
  }
}

/**
 * createOpenvinoLlm({ hardware, runtime, runtimeDir, modelsDir, activate, ... }) → {
 *   info() → Promise<Info> (for the page; no paths), status() → Promise<BackendStatus & { supported, preferred, device }>,
 *   plan({ moodId, text, timeoutMs, signal }) → Promise<{ ok, raw, ms, stats } | { ok: false, code, error, ms }>,
 *   setup() → job, setupState() → job, cancelSetup() → { ok, setup }, stop()
 * }
 * `runtime`: the remix runtime (ready / device / setupState()); `activate()` selects this backend and saves it.
 */
export function createOpenvinoLlm({
  hardware = null,
  runtime = null,
  runtimeDir = null,
  dataDir,
  modelsDir = null,
  spawnImpl = nodeSpawn,
  fetchImpl = globalThis.fetch,
  platform = process.platform,
  arch = process.arch,
  env = process.env,
  log = () => {},
  activate = async () => {},
  onReady = async () => {},
  workerScript = LLM_WORKER_SCRIPT,
  idleMs = IDLE_MS,
  makeWorker = createWorkerClient,
  findUv = null,
  hash = {}, // { sha256, blobSha1 } overrides (tests)
  now = Date.now,
  stallMs,
  model: spec = OV_MODEL, // the pinned model (tests use a tiny one)
} = {}) {
  const specBytes = spec.files.reduce((a, f) => a + f.size, 0);
  const p = platform === 'win32' ? path.win32 : path.posix;
  const rtDir = runtimeDir || defaultRuntimeDir({ dataDir: dataDir || path.join(ROOT_DIR, 'data'), platform, env });
  const python = venvPythonPath(rtDir, platform);
  const modelDir = p.join(modelsDir || defaultModelsDir({ dataDir: dataDir || path.join(ROOT_DIR, 'data'), platform, env }), spec.id);
  const markerFile = p.join(modelDir, MODEL_MARKER);
  const measureFile = p.join(modelDir, MEASURE_FILE);
  const download = createAllowlistFetch(fetchImpl);
  const env_ = () => workerEnv(env);

  let worker = null;
  let lane = Promise.resolve();
  let installed = null; // { value, at }
  let chosen; // undefined = not read; null = none; { device, measured, openvino, at }
  let lastRun = null; // { device, loadMs, ttftMs, tokPerS, tokens, ms, at }

  async function support() {
    let profile = null;
    try { profile = hardware ? await hardware.profile() : null; } catch { profile = null; }
    return deviceSupport(profile, { platform, arch, runtimeDevice: runtime?.device ?? null });
  }

  function engineState() {
    const settingUp = runtime?.setupState?.()?.state === 'running';
    return { available: Boolean(runtime), installed: Boolean(runtime?.ready), settingUp };
  }

  async function isFile(file) {
    try { return (await stat(file)).isFile(); } catch { return false; }
  }

  /** The model folder holds the pinned revision, verified (the marker) and every file at its size. Cached. */
  async function modelInstalled({ refresh = false } = {}) {
    if (!refresh && installed && now() - installed.at < STATUS_TTL_MS) return installed.value;
    let value = false;
    try {
      const m = JSON.parse(await readFile(markerFile, 'utf8'));
      if (m?.revision === spec.revision && m?.repo === spec.repo) {
        value = true;
        for (const f of spec.files) {
          const s = await stat(p.join(modelDir, f.name)).catch(() => null);
          if (!s || s.size !== f.size) { value = false; break; }
        }
      }
    } catch { value = false; }
    installed = { value, at: now() };
    return value;
  }

  /** The stored device choice (MEASURE_FILE). → { device, measured, openvino, at } | null */
  async function readChoice({ refresh = false } = {}) {
    if (chosen !== undefined && !refresh) return chosen;
    try {
      const j = JSON.parse(await readFile(measureFile, 'utf8'));
      chosen = j && LLM_DEVICES.includes(j.device) && j.model === spec.id ? j : null;
    } catch { chosen = null; }
    return chosen;
  }

  async function saveChoice(value) {
    const tmp = `${measureFile}.tmp`;
    await writeFile(tmp, JSON.stringify(value, null, 2));
    await rename(tmp, measureFile);
    chosen = value;
  }

  function client() {
    if (!worker) {
      worker = makeWorker({ spawnImpl, python, script: workerScript, env: env_(), idleMs, log: (level, msg) => log(level, String(msg).replace(/^Remix engine:/, 'OpenVINO AI:')) });
      // The worker mostly waits for the device: below normal, so its processor share never competes with the decks.
      worker.setPriority?.('below-normal');
    }
    return worker;
  }

  /** One worker request at a time; planning calls and the setup's steps queue behind each other. */
  function enqueue(fn) {
    const run = lane.then(fn, fn);
    lane = run.catch(() => {});
    return run;
  }

  const pipelineArgs = (device) => ({
    model: modelDir, device, maxPromptLen: PIPELINE.maxPromptLen, minResponseLen: PIPELINE.minResponseLen, cacheDir: p.join(modelDir, `cache-${device}`),
  });

  /** Raw generation on `device`. → worker result { text, ms, ttftMs, tokens, tokPerS, loadMs, promptTokens } (throws) */
  function generate({ device, system, user, maxNewTokens = PIPELINE.maxNewTokens, schema = null, signal } = {}) {
    return enqueue(async () => {
      if (signal?.aborted) throw Object.assign(new Error('Cancelled'), { code: 'aborted' });
      const r = await client().request('generate', {
        ...pipelineArgs(device), system, user, maxNewTokens, temperature: PIPELINE.temperature, ...(schema ? { schema } : {}),
      }, { signal });
      lastRun = {
        device,
        loadMs: Number.isFinite(r?.loadMs) ? r.loadMs : lastRun?.loadMs ?? null,
        ttftMs: Number.isFinite(r?.ttftMs) ? r.ttftMs : null,
        tokPerS: Number.isFinite(r?.tokPerS) ? r.tokPerS : null,
        tokens: Number.isFinite(r?.tokens) ? r.tokens : null,
        ms: Number.isFinite(r?.ms) ? r.ms : null,
        at: now(),
      };
      return r;
    });
  }

  /**
   * One planning call (the local-model contract of src/ai/localLlm.js planWithLocal) on the stored device. Never
   * throws. → { ok: true, raw, ms, stats } | { ok: false, code, error, ms }
   */
  async function plan({ moodId = 'custom', text = '', timeoutMs = 120_000, signal, device = null } = {}) {
    const started = now();
    const fail = (code, error) => ({ ok: false, code, error, ms: now() - started });
    if (!(await modelInstalled())) return fail('unreachable', 'The AI model is not set up');
    if (!engineState().installed) return fail('unreachable', 'The remix engine is not set up');
    const use = device || (await readChoice())?.device;
    if (!use) return fail('unreachable', 'The graphics / NPU AI is not set up');
    const timer = AbortSignal.timeout(Math.max(1, timeoutMs));
    const both = signal ? AbortSignal.any([signal, timer]) : timer;
    try {
      const r = await generate({
        device: use, system: LOCAL_SYSTEM_PROMPT, user: buildUserMessage({ moodId, text }), schema: PLAN_SCHEMA, signal: both,
      });
      const raw = parseJsonReply(typeof r?.text === 'string' ? r.text : '');
      if (!raw) return fail('bad-json', 'The model did not reply with a JSON plan');
      return { ok: true, raw, ms: now() - started, stats: { ...lastRun } };
    } catch (err) {
      if (err?.code === 'aborted') {
        if (signal?.aborted) return fail('timeout', 'Cancelled');
        return fail('timeout', `The model did not answer within ${Math.round(timeoutMs / 1000)} s`);
      }
      const d = describeWorkerError(err);
      return fail(d.code, d.error);
    }
  }

  async function status({ refresh = false } = {}) {
    const s = await support();
    const engine = engineState();
    const choice = await readChoice({ refresh });
    const ready = s.supported && engine.installed && Boolean(choice) && (await modelInstalled({ refresh }));
    const deviceName = choice?.device === 'igpu' ? s.igpu?.name : choice?.device === 'npu' ? s.npu?.name : null;
    const base = { url: null, supported: s.supported, preferred: s.preferred, device: choice?.device ?? null, name: deviceName || null };
    if (!ready) {
      const error = !s.present ? 'no device' : !s.supported ? 'unsupported' : !engine.installed ? 'no engine' : 'not set up';
      return { running: false, models: [], ...base, error };
    }
    return { running: true, models: [{ id: spec.id, label: `${spec.name} (${DEVICE_LABELS[choice.device]})` }], model: spec.id, ...base };
  }

  // ---- the setup job ----
  let job = idleSetup();
  let jobCtrl = null;
  let stages = [];

  const snapshot = () => ({
    ...job, plan: [...job.plan], error: job.error ? { ...job.error } : null, test: job.test ? { ...job.test } : null,
    measured: job.measured ? structuredClone(job.measured) : null,
  });

  function progressOf(stage, frac) {
    const total = stages.reduce((a, st) => a + (STAGE_WEIGHTS[st] || 0), 0) || 1;
    let done = 0;
    for (const st of stages) {
      if (st === stage) break;
      done += STAGE_WEIGHTS[st] || 0;
    }
    const f = Number.isFinite(frac) ? Math.max(0, Math.min(1, frac)) : 0;
    return Math.min(100, Math.floor(((done + (STAGE_WEIGHTS[stage] || 0) * f) / total) * 1000) / 10);
  }

  function update(ctrl, patch) {
    if (jobCtrl !== ctrl) return false;
    job = { ...job, ...patch, plan: [...stages] };
    return true;
  }

  function enter(ctrl, stage, { cancellable = true } = {}) {
    if (!stages.includes(stage)) stages.push(stage);
    return update(ctrl, { stage, cancellable, completed: 0, total: 0, percent: Math.max(job.percent, progressOf(stage, 0)) });
  }

  function finish(ctrl, patch) {
    if (jobCtrl !== ctrl) return;
    job = { ...job, cancellable: false, finishedAt: now(), plan: [...stages], ...patch };
    jobCtrl = null;
    if (job.state === 'done') log('info', `OpenVINO AI is ready (${spec.name} on the ${DEVICE_LABELS[job.device] || job.device})`);
    else if (job.state === 'error') log('warn', `OpenVINO AI setup stopped: ${job.error?.message}`);
    else if (job.state === 'needs-engine') log('info', 'OpenVINO AI setup: the remix engine must be set up first');
  }

  const stepError = (ctrl, code, message, extra = {}) => finish(ctrl, { state: 'error', error: { code, message: clip(scrubPaths(message), 300) }, ...extra });

  async function uvPath() {
    if (findUv) {
      try { return (await findUv()) || null; } catch { return null; }
    }
    const exe = platform === 'win32' ? 'uv.exe' : 'uv';
    const own = p.join(rtDir, 'bin', exe);
    if (await isFile(own)) return own;
    const pathVar = env.PATH ?? env.Path ?? env.path ?? '';
    for (const dir of String(pathVar).split(platform === 'win32' ? ';' : ':')) {
      const d = dir.trim().replace(/^"(.*)"$/, '$1');
      if (d && p.isAbsolute(d) && (await isFile(p.join(d, exe)))) return p.join(d, exe);
    }
    return null;
  }

  async function packagesOk() {
    const r = await runCommand(spawnImpl, python, ['-I', '-c', 'import openvino, openvino_genai, openvino_tokenizers; print("ok")'], { env: env_(), timeoutMs: 2 * 60_000 });
    return r.code === 0 && /ok/.test(r.stdout);
  }

  async function downloadModel(ctrl) {
    enter(ctrl, 'download');
    // 1. The Hugging Face API must describe the pinned revision exactly as SONARA knows it.
    let body = null;
    try {
      const res = await download(apiUrl(spec), { headers: { Accept: 'application/json' }, signal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(API_TIMEOUT_MS)]) });
      if (!res.ok) throw new Error(`Hugging Face answered HTTP ${res.status}`);
      body = JSON.parse(await res.text());
    } catch (err) {
      if (ctrl.signal.aborted) return false;
      stepError(ctrl, 'download', `Could not reach Hugging Face: ${clip(err?.message || err)}`);
      return false;
    }
    const checked = checkApiManifest(spec, body);
    if (!checked.ok) { stepError(ctrl, 'manifest', checked.error); return false; }
    if (specBytes > MODEL_MAX_BYTES) { stepError(ctrl, 'too-big', 'The model is unexpectedly large'); return false; }
    await mkdir(modelDir, { recursive: true });
    // 2. Each missing file (a .part left by an earlier try is resumed). Files already at their size are checked later.
    let before = 0;
    const todo = [];
    for (const f of spec.files) {
      const s = await stat(p.join(modelDir, f.name)).catch(() => null);
      if (s && s.size === f.size) before += f.size;
      else todo.push(f);
    }
    update(ctrl, { completed: before, total: specBytes, percent: Math.max(job.percent, progressOf('download', before / specBytes)) });
    let done = before;
    for (const f of todo) {
      if (ctrl.signal.aborted || jobCtrl !== ctrl) return false;
      try {
        await downloadFile({
          url: resolveUrl(spec, f.name), dest: p.join(modelDir, f.name), fetchImpl: download, signal: ctrl.signal,
          maxBytes: f.size, label: 'the AI model', ...(stallMs ? { stallMs } : {}),
          onProgress: ({ completed }) => {
            const c = done + Math.min(completed, f.size);
            update(ctrl, { completed: c, total: specBytes, percent: Math.max(job.percent, progressOf('download', c / specBytes)) });
          },
        });
      } catch (err) {
        if (err?.code === 'aborted' || ctrl.signal.aborted) return false;
        const msg = err?.code === 'too-big' ? `${f.name} is larger than expected` : err?.message || err;
        stepError(ctrl, err?.code === 'insecure' ? 'insecure' : 'download', clip(msg));
        return false;
      }
      done += f.size;
    }
    return true;
  }

  async function verifyModel(ctrl) {
    enter(ctrl, 'verify');
    await rm(markerFile, { force: true }).catch(() => {});
    installed = null;
    const total = spec.files.length;
    let i = 0;
    for (const f of spec.files) {
      if (ctrl.signal.aborted || jobCtrl !== ctrl) return false;
      const file = p.join(modelDir, f.name);
      if (!(await verifyModelFile(file, f, hash))) {
        await rm(file, { force: true }).catch(() => {});
        log('warn', `AI model file ${f.name} did not match its published checksum`);
        stepError(ctrl, 'checksum', `${f.name} did not match its published checksum. Press the button again to download it once more`);
        return false;
      }
      i += 1;
      update(ctrl, { percent: Math.max(job.percent, progressOf('verify', i / total)) });
    }
    const tmp = `${markerFile}.tmp`;
    await writeFile(tmp, JSON.stringify({ repo: spec.repo, revision: spec.revision, files: total, verifiedAt: new Date(now()).toISOString() }, null, 2));
    await rename(tmp, markerFile);
    installed = { value: true, at: now() };
    return true;
  }

  /** Loads the model on one device and times a short answer to the real planner prompt. Never throws (but cancel). */
  async function measureOne(ctrl, device, frac0, frac1) {
    const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(MEASURE_TIMEOUT_MS)]);
    try {
      const loaded = await enqueue(() => client().request('load', pipelineArgs(device), {
        signal,
        onProgress: ({ frac }) => update(ctrl, { percent: Math.max(job.percent, progressOf('measure', frac0 + (frac1 - frac0) * 0.7 * frac)) }),
      }));
      const r = await generate({
        device, system: LOCAL_SYSTEM_PROMPT, user: buildUserMessage({ moodId: 'custom', text: DEFAULT_TEST_TEXT }), maxNewTokens: MEASURE.maxNewTokens, signal,
      });
      const m = {
        ok: Number.isFinite(r?.tokPerS) && r.tokPerS > 0,
        loadMs: Number.isFinite(loaded?.loadMs) ? loaded.loadMs : null,
        ttftMs: Number.isFinite(r?.ttftMs) ? r.ttftMs : null,
        tokPerS: Number.isFinite(r?.tokPerS) ? r.tokPerS : null,
      };
      if (!m.ok) m.error = 'no speed was measured';
      m.planMs = Number.isFinite(estimatePlanMs(m)) ? Math.round(estimatePlanMs(m)) : null;
      return m;
    } catch (err) {
      if (ctrl.signal.aborted) return null;
      if (err?.code === 'aborted') return { ok: false, error: 'it did not answer in time' };
      return { ok: false, error: describeWorkerError(err).error };
    } finally {
      update(ctrl, { percent: Math.max(job.percent, progressOf('measure', frac1)) });
    }
  }

  async function runSetup(ctrl) {
    stages = ['check'];
    enter(ctrl, 'check');
    const s = await support();
    if (!s.present) return stepError(ctrl, 'none', 'This computer has no Intel graphics or NPU that SONARA can use');
    if (!s.supported) return stepError(ctrl, s.reason === 'platform' ? 'platform' : 'vendor', 'SONARA cannot use this computer’s graphics or NPU for the AI yet');
    const engine = engineState();
    if (!engine.available) return stepError(ctrl, 'no-engine', 'Remix Studio is switched off, and this AI runs in its engine');
    if (engine.settingUp || !engine.installed) {
      return finish(ctrl, { state: 'needs-engine', needs: 'engine', error: { code: 'needs-engine', message: 'Set up the remix engine first: this AI runs in its Python' } });
    }
    const havePackages = await packagesOk();
    if (ctrl.signal.aborted || jobCtrl !== ctrl) return;
    const haveModel = await modelInstalled({ refresh: true });
    stages = ['check'];
    if (!havePackages) stages.push('packages');
    if (!haveModel) stages.push('download', 'verify');
    stages.push('measure', 'test', 'select');
    update(ctrl, {});

    if (!havePackages) {
      enter(ctrl, 'packages');
      const uv = await uvPath();
      if (!uv) return stepError(ctrl, 'no-uv', 'The remix engine’s installer (uv) was not found: run the remix engine setup again');
      log('info', 'OpenVINO AI: installing OpenVINO into the remix engine');
      const r = await runCommand(spawnImpl, uv, ['pip', 'install', '--python', python, ...OPENVINO_PACKAGES], {
        env: { ...cleanUvEnv(env_()), UV_CACHE_DIR: p.join(rtDir, 'cache'), UV_NO_CONFIG: '1', UV_LINK_MODE: 'copy', UV_NO_PROGRESS: '1' },
        signal: ctrl.signal, timeoutMs: PACKAGES_TIMEOUT_MS,
      });
      if (ctrl.signal.aborted || jobCtrl !== ctrl) return;
      if (r.code !== 0) {
        log('warn', `OpenVINO AI setup (packages): ${clip(scrubPaths(r.stderr), 600)}`);
        return stepError(ctrl, 'packages', `Could not install OpenVINO: ${clip(scrubPaths(r.stderr.split(/\r?\n/).filter(Boolean).slice(-2).join(' ')), 200) || `exit code ${r.code}`}`);
      }
      worker?.stop();
    }
    if (!haveModel) {
      if (!(await downloadModel(ctrl))) return;
      if (!(await verifyModel(ctrl))) return;
    }

    // Measure: each device present (the first load compiles the model for it; later starts read the compiled cache).
    enter(ctrl, 'measure');
    const measured = {};
    const todo = LLM_DEVICES.filter((d) => s[d]);
    for (const [i, device] of todo.entries()) {
      const m = await measureOne(ctrl, device, i / (todo.length + 1), (i + 1) / (todo.length + 1));
      if (!m || ctrl.signal.aborted || jobCtrl !== ctrl) return;
      measured[device] = m;
      update(ctrl, { measured: structuredClone(measured) });
    }
    if (needsCpuMeasure(measured)) {
      const m = await measureOne(ctrl, 'cpu', todo.length / (todo.length + 1), 1);
      if (!m || ctrl.signal.aborted || jobCtrl !== ctrl) return;
      measured.cpu = m;
    }
    // One process holds one model: the measurements leave the last device loaded, so start fresh.
    await enqueue(() => client().request('unload', {}).catch(() => {}));
    const device = chooseLlmDevice(measured);
    log('info', `OpenVINO AI measured: ${Object.entries(measured).map(([d, m]) => `${d} ${m.ok ? `${m.tokPerS} tokens/s, first token ${Math.round(m.ttftMs ?? 0)} ms` : m.error}`).join('; ')} → ${device || 'none'}`);
    update(ctrl, { measured: structuredClone(measured), device });
    if (!device) {
      const slow = measured.npu?.ok && !measured.igpu?.ok;
      return stepError(ctrl, slow ? 'slower' : 'measure', slow ? 'The NPU was slower than the processor' : 'The model did not run on the graphics or the NPU');
    }

    enter(ctrl, 'test');
    const r = await plan({ moodId: 'custom', text: DEFAULT_TEST_TEXT, timeoutMs: 180_000, signal: ctrl.signal, device });
    if (ctrl.signal.aborted || jobCtrl !== ctrl) return;
    const checked = r.ok ? validateLocalReply(r.raw) : { error: r.error };
    if (!checked.spec) return stepError(ctrl, 'test', checked.error || 'The test plan failed');
    const test = {
      ok: true, model: spec.name, device, label: checked.spec.label, ms: r.ms,
      loadMs: measured[device]?.loadMs ?? null, ttftMs: r.stats?.ttftMs ?? null, tokPerS: r.stats?.tokPerS ?? null, tokens: r.stats?.tokens ?? null,
    };
    update(ctrl, { test });

    enter(ctrl, 'select', { cancellable: false });
    try {
      await saveChoice({ model: spec.id, device, measured, at: new Date(now()).toISOString() });
      await activate();
    } catch (err) {
      return stepError(ctrl, 'select', clip(err?.message || err));
    }
    try { await onReady(); } catch { /* the status refreshes on its own */ }
    finish(ctrl, { state: 'done', stage: 'ready', percent: 100, test, device });
  }

  function setup() {
    if (job.state === 'running') return snapshot();
    const ctrl = new AbortController();
    jobCtrl = ctrl;
    stages = ['check'];
    job = { ...idleSetup(), state: 'running', stage: 'check', cancellable: true, startedAt: now() };
    log('info', 'Setting up the free AI on the graphics / NPU');
    runSetup(ctrl).catch((err) => {
      if (jobCtrl !== ctrl) return;
      finish(ctrl, { state: 'error', error: { code: 'internal', message: clip(scrubPaths(err?.message || err)) } });
    });
    return snapshot();
  }

  function cancelSetup() {
    if (job.state !== 'running' || !jobCtrl) return { ok: false, code: 'not-running', setup: snapshot() };
    if (!job.cancellable) return { ok: false, code: 'not-cancellable', setup: snapshot() };
    const ctrl = jobCtrl;
    jobCtrl = null;
    job = { ...job, state: 'cancelled', cancellable: false, finishedAt: now() };
    ctrl.abort();
    log('info', 'OpenVINO AI setup cancelled');
    return { ok: true, setup: snapshot() };
  }

  /** What Settings → AI planner shows (no paths). */
  async function info({ refresh = false } = {}) {
    const s = await support();
    const engine = engineState();
    const choice = await readChoice({ refresh });
    return {
      platform,
      devices: { igpu: s.igpu, npu: s.npu },
      supported: s.supported,
      preferred: s.preferred,
      reason: s.reason,
      engine,
      device: choice?.device ?? null,
      measured: choice?.measured ? structuredClone(choice.measured) : null,
      model: {
        id: spec.id, name: spec.name, repo: spec.repo, license: spec.license, licenseUrl: spec.licenseUrl,
        url: spec.url, bytes: specBytes, installed: await modelInstalled({ refresh }),
      },
      worker: { running: Boolean(worker?.running), busy: Boolean(worker?.busy) },
      lastRun: lastRun ? { ...lastRun } : null,
      setup: snapshot(),
    };
  }

  return {
    info,
    status,
    plan,
    generate,
    setup,
    setupState: snapshot,
    cancelSetup,
    stop() {
      if (job.state === 'running') cancelSetup();
      worker?.stop();
    },
    get modelDir() { return modelDir; },
    get python() { return python; },
  };
}
