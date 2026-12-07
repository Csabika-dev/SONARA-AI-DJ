// Free local AI: a fetch-injected client for Ollama and LM Studio running on this computer
// (docs/FREE-AI.md section 1.2). Environment-neutral (Node server, browser, extension background):
// only fetch, URL, AbortController and timers. Every call is bounded by a timeout and never throws.
// Only loopback URLs are ever contacted, so nothing here can be pointed at another machine.
// A third backend, 'openvino' (the server's OpenVINO worker on the laptop's own graphics / NPU, server/openvino-llm.js),
// has no URL: the server adds its status as `openvino` next to the two HTTP backends and pickLocal chooses between all
// three.

import { JOURNEY_SPEC_JSON_SCHEMA, LOCAL_SYSTEM_PROMPT, buildUserMessage, parseJsonReply } from './journeySpec.js';

export const BACKENDS = ['ollama', 'lmstudio'];
/** Every local backend a setting may name ('openvino' only exists on the SONARA server). */
export const LOCAL_BACKENDS = [...BACKENDS, 'openvino'];
export const DEFAULT_ENDPOINTS = { ollama: 'http://127.0.0.1:11434', lmstudio: 'http://127.0.0.1:1234' };
export const DETECT_TIMEOUT_MS = 1500;
export const PLAN_TIMEOUT_MS = 120_000; // first request may load the model from disk

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const MODEL_PREFERENCE = ['qwen', 'llama', 'mistral', 'gemma', 'phi', 'gpt-oss'];
const NOT_CHAT_MODEL = /embed|embedding|vision-only/i;
const TEMPERATURE = 0.4;

/** http: only, host 127.0.0.1 | localhost | [::1], any port, no credentials, no path beyond '/'. */
export function isLoopbackUrl(url) {
  if (typeof url !== 'string' || url.length > 200) return false;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === 'http:'
    && LOOPBACK_HOSTS.has(u.hostname.toLowerCase())
    && !u.username && !u.password
    && (u.pathname === '/' || u.pathname === '')
    && !u.search && !u.hash;
}

const baseUrl = (url) => url.replace(/\/+$/, '');
const clip = (s, n = 200) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/**
 * fetch with a hard timeout (and an optional outer abort signal). Never throws.
 * → { ok: true, res } | { ok: false, timedOut: boolean, error }
 */
async function timedFetch(fetchImpl, url, init, timeoutMs, outerSignal) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onOuterAbort = () => controller.abort();
  if (outerSignal) {
    if (outerSignal.aborted) controller.abort();
    else outerSignal.addEventListener('abort', onOuterAbort, { once: true });
  }
  try {
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    return { ok: true, res, timer, cleanup };
  } catch (err) {
    cleanup();
    return { ok: false, timedOut: timedOut || controller.signal.aborted, error: clip(err?.message || err) };
  }
  function cleanup() {
    clearTimeout(timer);
    outerSignal?.removeEventListener?.('abort', onOuterAbort);
  }
}

/** Reads a body as text within the same timeout (a stalled body must not hang us). */
async function readText(res) {
  try {
    return await res.text();
  } catch {
    return null;
  }
}

function parseJson(text) {
  if (typeof text !== 'string') return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function emptyStatus(url, error) {
  return { running: false, url, models: [], error };
}

async function probe(fetchImpl, url, path, timeoutMs) {
  if (!isLoopbackUrl(url)) return { error: 'unexpected reply' };
  const r = await timedFetch(fetchImpl, baseUrl(url) + path, { method: 'GET', headers: { Accept: 'application/json' } }, timeoutMs);
  if (!r.ok) return { error: r.timedOut ? 'timed out' : 'not running' };
  try {
    const { res } = r;
    if (res.status === 403) return { error: 'forbidden (403)' };
    if (!res.ok) return { error: 'unexpected reply' };
    const body = parseJson(await readText(res));
    if (!body || typeof body !== 'object') return { error: 'unexpected reply' };
    return { body };
  } finally {
    r.cleanup();
  }
}

/**
 * True for an Ollama model that runs on ollama.com rather than this computer ("cloud" models such as
 * `gpt-oss:120b-cloud`): /api/tags lists them with remote_host / remote_model, and their names end in
 * `-cloud` or `:cloud`. Such a model would send the vibe text off this computer, so it is never picked
 * automatically and is labelled "(cloud)" in the model list.
 */
export function isCloudModel(m) {
  if (!m) return false;
  if (typeof m === 'object' && (m.cloud === true || m.remote_host || m.remote_model)) return true;
  const id = typeof m === 'string' ? m : (m.id ?? m.name ?? m.model);
  return typeof id === 'string' && /[-:]cloud$/i.test(id);
}

async function detectOllama(fetchImpl, url, timeoutMs) {
  const { body, error } = await probe(fetchImpl, url, '/api/tags', timeoutMs);
  if (error) return emptyStatus(url, error);
  if (!Array.isArray(body.models)) return emptyStatus(url, 'unexpected reply');
  const models = [];
  for (const m of body.models) {
    if (!m || typeof m !== 'object') continue;
    const id = typeof m.name === 'string' && m.name ? m.name : (typeof m.model === 'string' ? m.model : '');
    // Embedding models cannot chat: Ollama answers /api/chat for them with HTTP 400.
    if (!id || id.length > 200 || NOT_CHAT_MODEL.test(id)) continue;
    const size = typeof m.details?.parameter_size === 'string' ? clip(m.details.parameter_size, 20) : '';
    const base = size ? `${id} (${size})` : id;
    if (isCloudModel({ ...m, id })) models.push({ id, label: `${base} (cloud)`, cloud: true });
    else models.push({ id, label: base });
  }
  return { running: true, url, models };
}

async function detectLmStudio(fetchImpl, url, timeoutMs) {
  const { body, error } = await probe(fetchImpl, url, '/v1/models', timeoutMs);
  if (error) return emptyStatus(url, error);
  if (!Array.isArray(body.data)) return emptyStatus(url, 'unexpected reply');
  const models = [];
  for (const m of body.data) {
    const id = typeof m?.id === 'string' ? m.id : '';
    if (!id || id.length > 200 || NOT_CHAT_MODEL.test(id)) continue;
    models.push({ id, label: id });
  }
  return { running: true, url, models };
}

/**
 * Probes both backends in parallel; never throws. Unreachable / timeout / non-JSON / unexpected shape → running:false.
 * → { ollama: BackendStatus, lmstudio: BackendStatus }
 * BackendStatus = { running, url, models: [{ id, label }], error? }
 */
export async function detectLocal({ fetchImpl = globalThis.fetch, endpoints = DEFAULT_ENDPOINTS, timeoutMs = DETECT_TIMEOUT_MS } = {}) {
  const ep = { ...DEFAULT_ENDPOINTS, ...(endpoints || {}) };
  const safe = (p, url) => p.catch(() => emptyStatus(url, 'not running'));
  if (typeof fetchImpl !== 'function') {
    return { ollama: emptyStatus(ep.ollama, 'not running'), lmstudio: emptyStatus(ep.lmstudio, 'not running') };
  }
  const [ollama, lmstudio] = await Promise.all([
    safe(detectOllama(fetchImpl, ep.ollama, timeoutMs), ep.ollama),
    safe(detectLmStudio(fetchImpl, ep.lmstudio, timeoutMs), ep.lmstudio),
  ]);
  return { ollama, lmstudio };
}

const modelId = (m) => (typeof m === 'string' ? m : m?.id);

/**
 * Preferred model if listed, else a heuristic pick: skip /embed|embedding|vision-only/i, prefer names matching
 * qwen | llama | mistral | gemma | phi | gpt-oss (in that order), else the first. Ollama cloud models are
 * never picked automatically (only when the user selects one by name). → id | null
 */
export function chooseModel(models, preferred = null) {
  const list = (Array.isArray(models) ? models : []).filter((m) => typeof modelId(m) === 'string' && modelId(m));
  const ids = list.map(modelId);
  if (preferred && ids.includes(preferred)) return preferred;
  const usable = list.filter((m) => !isCloudModel(m)).map(modelId).filter((id) => !NOT_CHAT_MODEL.test(id));
  for (const family of MODEL_PREFERENCE) {
    const hit = usable.find((id) => id.toLowerCase().includes(family));
    if (hit) return hit;
  }
  return usable[0] ?? null;
}

/**
 * Picks the backend: `backend` if 'ollama'|'lmstudio'|'openvino' and running; 'auto' → ollama if running with a model,
 * else lmstudio if running with a model, else OpenVINO (a preferred `model` listed by either HTTP backend wins).
 * When the OpenVINO status says `preferred` (no working NVIDIA card: Ollama would run on the processor), Auto takes
 * OpenVINO (the laptop's graphics or NPU) first.
 * → { backend, url, model } | null
 */
export function pickLocal(status, { backend = 'auto', model = null } = {}) {
  if (!status || typeof status !== 'object') return null;
  const openvino = () => {
    const s = status.openvino;
    if (!s?.running) return null;
    const id = typeof s.model === 'string' && s.model ? s.model : modelId((s.models || [])[0]);
    return id ? { backend: 'openvino', url: null, model: id } : null;
  };
  if (backend === 'openvino') return openvino();
  const tryBackend = (name, preferred) => {
    const s = status[name];
    if (!s?.running) return null;
    const chosen = chooseModel(s.models, preferred);
    return chosen ? { backend: name, url: s.url, model: chosen } : null;
  };
  if (BACKENDS.includes(backend)) return tryBackend(backend, model);
  if (model) {
    for (const name of BACKENDS) {
      if (status[name]?.running && (status[name].models || []).some((m) => modelId(m) === model)) return tryBackend(name, model);
    }
  }
  if (status.openvino?.preferred) return openvino() || tryBackend('ollama', null) || tryBackend('lmstudio', null);
  return tryBackend('ollama', null) || tryBackend('lmstudio', null) || openvino();
}

function errorText(text) {
  const body = parseJson(text);
  const msg = body?.error?.message ?? body?.error ?? body?.message ?? text;
  return clip(typeof msg === 'string' ? msg : JSON.stringify(msg));
}

function requestFor(backend, url, model, messages, { think = true, responseFormat = true } = {}) {
  if (backend === 'ollama') {
    const body = {
      model, stream: false, keep_alive: '10m',
      format: JOURNEY_SPEC_JSON_SCHEMA,
      options: { temperature: TEMPERATURE, num_ctx: 8192 },
      messages,
    };
    if (think) body.think = false;
    return { endpoint: `${baseUrl(url)}/api/chat`, body };
  }
  const body = { model, stream: false, temperature: TEMPERATURE, max_tokens: 2000, messages };
  if (responseFormat) {
    body.response_format = { type: 'json_schema', json_schema: { name: 'journey_spec', strict: true, schema: JOURNEY_SPEC_JSON_SCHEMA } };
  }
  return { endpoint: `${baseUrl(url)}/v1/chat/completions`, body };
}

function replyText(backend, body) {
  if (!body || typeof body !== 'object') return null;
  if (backend === 'ollama') return typeof body.message?.content === 'string' ? body.message.content : null;
  const content = body.choices?.[0]?.message?.content;
  return typeof content === 'string' ? content : null;
}

/**
 * One planning call. Never throws. Returns the parsed (NOT yet validated) object.
 * → { ok: true, raw, ms } | { ok: false, code, error, ms }
 *   code: 'unreachable' | 'timeout' | 'forbidden' | 'http' | 'bad-json' | 'bad-url'
 */
export async function planWithLocal({ backend, url, model, moodId = 'custom', text = '', fetchImpl = globalThis.fetch, timeoutMs = PLAN_TIMEOUT_MS, signal } = {}) {
  const started = Date.now();
  const fail = (code, error) => ({ ok: false, code, error, ms: Date.now() - started });
  if (!BACKENDS.includes(backend)) return fail('bad-url', 'Unknown local AI backend');
  if (!isLoopbackUrl(url)) return fail('bad-url', 'Local AI must run on this computer (loopback address only)');
  if (typeof model !== 'string' || !model) return fail('http', 'No local model selected');
  if (typeof fetchImpl !== 'function') return fail('unreachable', 'fetch is not available');

  const messages = [
    { role: 'system', content: LOCAL_SYSTEM_PROMPT },
    { role: 'user', content: buildUserMessage({ moodId, text }) },
  ];
  const deadline = started + timeoutMs;
  const flags = { think: true, responseFormat: true };

  for (let attempt = 0; attempt < 2; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return fail('timeout', `The local model did not answer within ${Math.round(timeoutMs / 1000)} s`);
    const { endpoint, body } = requestFor(backend, url, model, messages, flags);
    const r = await timedFetch(fetchImpl, endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    }, remaining, signal);
    if (!r.ok) {
      if (r.timedOut) return fail('timeout', signal?.aborted ? 'Cancelled' : `The local model did not answer within ${Math.round(timeoutMs / 1000)} s`);
      return fail('unreachable', `Could not reach ${backend === 'ollama' ? 'Ollama' : 'LM Studio'}`);
    }
    let textBody;
    try {
      textBody = await readText(r.res);
    } finally {
      r.cleanup();
    }
    const { res } = r;
    if (res.status === 403) return fail('forbidden', `${backend === 'ollama' ? 'Ollama' : 'LM Studio'} refused the request (403)`);
    if (!res.ok) {
      const msg = errorText(textBody ?? '');
      if (res.status === 400 && attempt === 0) {
        if (backend === 'ollama' && flags.think && /think/i.test(msg)) { flags.think = false; continue; }
        if (backend === 'lmstudio' && flags.responseFormat && /response_format/i.test(msg)) { flags.responseFormat = false; continue; }
      }
      return fail('http', `HTTP ${res.status}${msg ? `: ${msg}` : ''}`);
    }
    if (textBody === null) return fail('timeout', 'The local model stopped answering');
    const content = replyText(backend, parseJson(textBody));
    const raw = parseJsonReply(content);
    if (!raw) return fail('bad-json', 'The local model did not reply with a JSON plan');
    return { ok: true, raw, ms: Date.now() - started };
  }
  return fail('http', 'The local model rejected the request');
}
