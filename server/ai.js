// AI journey planning (CONTRACTS §1 journey.js, docs/FREE-AI.md section 2): turns a mood (and optional free
// text) into a JourneySpec. Three sources, chosen by the `ai` setting:
//   - local:  a model on this computer (Ollama, LM Studio, or OpenVINO on the laptop's own graphics / NPU), free;
//             src/ai/localLlm.js and server/openvino-llm.js
//   - claude: the Claude API through the official SDK (ANTHROPIC_API_KEY or `ant auth login`)
//   - builtin: no AI; the host's deterministic parser in src/engine/journey.js
// Every AI reply is validated with the same zod schema and clamped by normalizeSpec. Any failure → null, and
// the host falls back to the built-in parser.

import Anthropic from '@anthropic-ai/sdk';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { z } from 'zod';
import { SYSTEM_PROMPT, buildUserMessage, normalizeSpec } from '../src/ai/journeySpec.js';
import { DEFAULT_ENDPOINTS, PLAN_TIMEOUT_MS, detectLocal, isLoopbackUrl, pickLocal, planWithLocal } from '../src/ai/localLlm.js';

export { MAX_TEXT_LENGTH, MOOD_IDS, SYSTEM_PROMPT, buildUserMessage, normalizeSpec } from '../src/ai/journeySpec.js';

export const MODEL = 'claude-opus-5-5';
const MAX_TOKENS = 16000;
const REQUEST_TIMEOUT_MS = 90_000;
// One overall deadline for a plan / test request, below the web client's 150 s wait (web/app.js
// PLAN_TIMEOUT_MS): in Auto, Claude only gets the time the local attempt left over, and is skipped
// when less than MIN_CLAUDE_MS remains (a paid answer the browser no longer waits for is wasted).
export const PLAN_BUDGET_MS = 140_000;
export const MIN_CLAUDE_MS = 20_000;
const AVAILABILITY_TTL_MS = 5 * 60_000;
export const STATUS_TTL_MS = 30_000;
export const DEFAULT_TEST_TEXT = 'warm deep house building into melodic techno';

export const JourneySpecSchema = z.object({
  label: z.string().describe('Short evocative name for the set, at most 6 words'),
  segments: z.array(z.object({
    share: z.number().describe('Fraction of the set this segment lasts, 0..1; all shares sum to 1'),
    genres: z.array(z.string()).describe('1-4 lower-case genre tags, e.g. "melodic techno", "deep house"'),
    energyStart: z.number().describe('Energy at the start of the segment, 0..1'),
    energyEnd: z.number().describe('Energy at the end of the segment, 0..1'),
    bpmMin: z.number().describe('Lowest tempo in this segment, BPM'),
    bpmMax: z.number().describe('Highest tempo in this segment, BPM'),
  })).describe('2-6 segments in playing order'),
  familiarity: z.number().describe('0 = deep cuts only, 1 = only well-known tracks'),
  searchQueries: z.array(z.string()).describe('6-12 YouTube Music search queries'),
});

// ---------------------------------------------------------------------------------------------------------
// Settings (data/config.json key `ai`)

export const PROVIDERS = ['auto', 'local', 'claude', 'builtin'];
export const LOCAL_BACKEND_CHOICES = ['auto', 'ollama', 'lmstudio', 'openvino'];
const MAX_MODEL_LENGTH = 200;

export const DEFAULT_AI_SETTINGS = Object.freeze({
  provider: 'auto',
  local: Object.freeze({ backend: 'auto', model: null, ollamaUrl: DEFAULT_ENDPOINTS.ollama, lmstudioUrl: DEFAULT_ENDPOINTS.lmstudio }),
});

const trimUrl = (u) => u.trim().replace(/\/+$/, '');
const cleanModel = (m) => (typeof m === 'string' && m.trim() && m.trim().length <= MAX_MODEL_LENGTH && !/[\u0000-\u001f\u007f]/.test(m) ? m.trim() : null);

/** Lenient load: anything invalid becomes the default. → AiSettings (a fresh object) */
export function cleanAiSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const local = src.local && typeof src.local === 'object' ? src.local : {};
  const url = (v, fallback) => (typeof v === 'string' && isLoopbackUrl(v.trim()) ? trimUrl(v) : fallback);
  return {
    provider: PROVIDERS.includes(src.provider) ? src.provider : DEFAULT_AI_SETTINGS.provider,
    local: {
      backend: LOCAL_BACKEND_CHOICES.includes(local.backend) ? local.backend : 'auto',
      model: cleanModel(local.model),
      ollamaUrl: url(local.ollamaUrl, DEFAULT_ENDPOINTS.ollama),
      lmstudioUrl: url(local.lmstudioUrl, DEFAULT_ENDPOINTS.lmstudio),
    },
  };
}

/**
 * Strict save: validates a partial patch and merges it onto `base` (default: the defaults).
 * → { ok: true, value: AiSettings } | { ok: false, error }
 */
export function validateAiPatch(patch, base = DEFAULT_AI_SETTINGS) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, error: 'Settings must be an object' };
  const next = cleanAiSettings(base);
  if (patch.provider !== undefined) {
    if (!PROVIDERS.includes(patch.provider)) return { ok: false, error: `provider must be one of ${PROVIDERS.join(', ')}` };
    next.provider = patch.provider;
  }
  if (patch.local !== undefined) {
    const l = patch.local;
    if (!l || typeof l !== 'object' || Array.isArray(l)) return { ok: false, error: 'local must be an object' };
    if (l.backend !== undefined) {
      if (!LOCAL_BACKEND_CHOICES.includes(l.backend)) return { ok: false, error: `local.backend must be one of ${LOCAL_BACKEND_CHOICES.join(', ')}` };
      next.local.backend = l.backend;
    }
    if (l.model !== undefined) {
      if (l.model === null || l.model === '') next.local.model = null;
      else if (cleanModel(l.model) === null) return { ok: false, error: `local.model must be a model name of at most ${MAX_MODEL_LENGTH} characters` };
      else if (/embed/i.test(l.model)) return { ok: false, error: 'local.model is an embedding model, which cannot plan a journey: pick a chat model' };
      else next.local.model = cleanModel(l.model);
    }
    for (const key of ['ollamaUrl', 'lmstudioUrl']) {
      if (l[key] === undefined) continue;
      if (typeof l[key] !== 'string' || !isLoopbackUrl(l[key].trim())) {
        return { ok: false, error: `local.${key} must be an http:// address on this computer (127.0.0.1, localhost or [::1])` };
      }
      next.local[key] = trimUrl(l[key]);
    }
  }
  return { ok: true, value: next };
}

// ---------------------------------------------------------------------------------------------------------
// Claude (unchanged behaviour)

/**
 * Best-effort check for Claude credentials: ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN, or a
 * profile from `ant auth login` that the SDK's credential chain can resolve.
 */
export async function claudeAvailable(env = process.env) {
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return true;
  try {
    const { defaultCredentials } = await import('@anthropic-ai/sdk/lib/credentials/credential-chain');
    return (await defaultCredentials({ baseURL: env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com' })) !== null;
  } catch {
    return false;
  }
}

function describeError(err) {
  if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) return 'Claude credentials were rejected';
  if (err instanceof Anthropic.RateLimitError) return 'Claude rate limit reached';
  if (err instanceof Anthropic.APIConnectionTimeoutError) return 'Claude request timed out';
  if (err instanceof Anthropic.APIConnectionError) return 'Could not reach the Claude API';
  if (err instanceof Anthropic.APIError) return `Claude API error ${err.status ?? ''}`.trim();
  return `Claude planning failed: ${String(err?.message || err).split('\n')[0].slice(0, 200)}`;
}

/**
 * createClaudePlanner({ client, log }) → { planJourney({ moodId, text }) → Promise<JourneySpec|null>, available() }
 * `client` is injected in tests; otherwise an SDK client is created when credentials exist.
 */
export function createClaudePlanner({ client = null, log = () => {}, checkCredentials = claudeAvailable, now = Date.now } = {}) {
  let sdkClient = client;
  let availability = client ? { value: true, at: Infinity } : null;

  async function available() {
    if (availability && now() - availability.at < AVAILABILITY_TTL_MS) return availability.value;
    const value = await checkCredentials();
    availability = { value, at: now() };
    return value;
  }

  async function getClient() {
    if (sdkClient) return sdkClient;
    if (!(await available())) return null;
    sdkClient = new Anthropic();
    return sdkClient;
  }

  async function planJourney({ moodId = 'custom', text = '', timeoutMs = REQUEST_TIMEOUT_MS, signal } = {}) {
    try {
      if (signal?.aborted) return null;
      const anthropic = await getClient();
      if (!anthropic) return null;
      const timeout = Math.max(1, Math.min(REQUEST_TIMEOUT_MS, Number.isFinite(timeoutMs) ? timeoutMs : REQUEST_TIMEOUT_MS));
      const response = await anthropic.messages.parse({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        output_config: { effort: 'low', format: zodOutputFormat(JourneySpecSchema) },
        system: SYSTEM_PROMPT,
        messages: [{ role: 'user', content: buildUserMessage({ moodId, text }) }],
      }, signal ? { timeout, signal } : { timeout });

      if (response.stop_reason === 'refusal') {
        log('warn', `Claude declined to plan this journey${response.stop_details?.category ? ` (${response.stop_details.category})` : ''}`);
        return null;
      }
      if (response.stop_reason === 'max_tokens') {
        log('warn', 'Claude journey plan was cut off');
        return null;
      }
      const spec = normalizeSpec(response.parsed_output);
      if (!spec) log('warn', 'Claude returned an unusable journey plan');
      return spec;
    } catch (err) {
      if (err instanceof Anthropic.AuthenticationError) availability = { value: false, at: now() };
      log('warn', describeError(err));
      return null;
    }
  }

  return { planJourney, available };
}

// ---------------------------------------------------------------------------------------------------------
// Local model reply → JourneySpec (FREE-AI 1.3: the same zod schema as the Claude path, then normalizeSpec)

/** → { spec } | { error } */
export function validateLocalReply(raw) {
  const parsed = JourneySpecSchema.safeParse(raw);
  if (!parsed.success) return { error: 'The local model replied with JSON that does not match the plan schema' };
  const spec = normalizeSpec(parsed.data);
  if (!spec) return { error: 'The local model returned a plan with no usable segment' };
  return { spec };
}

const BACKEND_NAMES = { ollama: 'Ollama', lmstudio: 'LM Studio', openvino: 'OpenVINO' };
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

// ---------------------------------------------------------------------------------------------------------
// Router

/**
 * createPlanner(...) → {
 *   planJourney({ moodId, text }) → Promise<JourneySpec|null>,      never throws
 *   plan({ moodId, text }) → Promise<{ spec, source: 'local'|'claude'|null }>,
 *   test({ text }) → Promise<{ ok, provider, backend?, model?, ms, spec, error? }>,
 *   available() → Promise<boolean>,                                Claude credentials (health.claude)
 *   status({ refresh }) → Promise<AiStatus>, peekStatus() → AiStatus|null,
 *   getSettings(), setSettings(next), attachOpenvino(backend), lastPlan
 * }
 * `openvino` (server/openvino-llm.js, optional): { status({ refresh }) → BackendStatus & { preferred }, plan(...) } —
 * the third local backend (the laptop's own graphics / NPU); its status joins the probe as `local.openvino`.
 */
export function createPlanner({
  client = null,
  log = () => {},
  checkCredentials = claudeAvailable,
  now = Date.now,
  fetchImpl = globalThis.fetch,
  settings = DEFAULT_AI_SETTINGS,
  detect = null,
  localTimeoutMs = PLAN_TIMEOUT_MS,
  budgetMs = PLAN_BUDGET_MS,
  minClaudeMs = MIN_CLAUDE_MS,
  openvino = null,
} = {}) {
  let current = cleanAiSettings(settings);
  let ovBackend = openvino;
  let lastPlan = null;
  let lastClaudeMessage = null;
  const claude = createClaudePlanner({
    client,
    checkCredentials,
    now,
    log: (level, message) => {
      lastClaudeMessage = message;
      log(level, message);
    },
  });
  const runDetect = detect || ((endpoints) => detectLocal({ fetchImpl, endpoints }));

  // Probe cache: one result per endpoint pair, shared by concurrent callers.
  let detection = null; // { at, key, local }
  let probing = null;
  let claudeKnown = null; // last known Claude availability (for peekStatus)
  const endpointKey = () => `${current.local.ollamaUrl}|${current.local.lmstudioUrl}`;

  async function probeLocal() {
    const key = endpointKey();
    if (probing && probing.key === key) return probing.promise;
    const promise = (async () => {
      let local;
      try {
        local = await runDetect({ ollama: current.local.ollamaUrl, lmstudio: current.local.lmstudioUrl });
      } catch {
        local = null;
      }
      if (!local || typeof local !== 'object') local = {};
      // An injected `detect` (tests) stands for the whole local world, OpenVINO included (it may return `openvino`).
      let ovStatus = detect ? local.openvino : null;
      if (!detect && ovBackend) {
        try { ovStatus = await ovBackend.status({ refresh: false }); } catch { ovStatus = { running: false }; }
      }
      if (ovStatus === undefined || ovStatus === null || (!ovBackend && !detect)) delete local.openvino;
      else {
        local.openvino = typeof ovStatus === 'object' && typeof ovStatus.running === 'boolean'
          ? { ...ovStatus, url: null, models: Array.isArray(ovStatus.models) ? ovStatus.models : [] }
          : { running: false, url: null, models: [], error: 'unexpected reply' };
      }
      for (const name of ['ollama', 'lmstudio']) {
        const s = local[name];
        if (!s || typeof s !== 'object' || typeof s.running !== 'boolean') {
          local[name] = { running: false, url: name === 'ollama' ? current.local.ollamaUrl : current.local.lmstudioUrl, models: [], error: 'unexpected reply' };
        } else if (!Array.isArray(s.models)) {
          s.models = [];
        }
      }
      detection = { at: now(), key, local };
      return detection;
    })();
    probing = { key, promise };
    try {
      return await promise;
    } finally {
      if (probing?.promise === promise) probing = null;
    }
  }

  async function ensureDetection(refresh) {
    const fresh = detection && detection.key === endpointKey() && now() - detection.at < STATUS_TTL_MS;
    if (refresh || !fresh) await probeLocal();
    return detection;
  }

  function buildStatus(claudeOk) {
    const local = detection?.local || {
      ollama: { running: false, url: current.local.ollamaUrl, models: [] },
      lmstudio: { running: false, url: current.local.lmstudioUrl, models: [] },
    };
    const pick = pickLocal(local, current.local);
    const selected = pick ? { backend: pick.backend, model: pick.model } : null;
    let active = 'builtin';
    if (current.provider === 'claude') active = claudeOk ? 'claude' : 'builtin';
    else if (current.provider === 'local') active = selected ? 'local' : 'builtin';
    else if (current.provider === 'auto') active = selected ? 'local' : claudeOk ? 'claude' : 'builtin';
    return {
      provider: current.provider,
      active,
      claude: Boolean(claudeOk),
      local: { ollama: local.ollama, lmstudio: local.lmstudio, ...(local.openvino ? { openvino: local.openvino } : {}), selected },
      checkedAt: detection?.at ?? 0,
    };
  }

  async function available() {
    claudeKnown = await claude.available();
    return claudeKnown;
  }

  async function status({ refresh = false } = {}) {
    const [, claudeOk] = await Promise.all([ensureDetection(refresh), available()]);
    return buildStatus(claudeOk);
  }

  /** Last computed status without probing (null before the first probe). */
  function peekStatus() {
    return detection ? buildStatus(claudeKnown) : null;
  }

  function record(entry) {
    lastPlan = { ...entry, at: now() };
    return lastPlan;
  }

  /** One local attempt. → { spec, backend?, model?, ms, error?, skipped? } */
  async function planLocal({ moodId, text }, { quietWhenNone = false, deadline = Infinity, signal } = {}) {
    const started = now();
    if (signal?.aborted) return { spec: null, ms: 0, error: 'Cancelled', cancelled: true };
    await ensureDetection(false);
    let pick = pickLocal(detection.local, current.local);
    if (!pick && now() - detection.at > 2000) {
      // Someone may have just started Ollama / LM Studio: look again once before giving up.
      await probeLocal();
      pick = pickLocal(detection.local, current.local);
    }
    if (!pick) {
      const error = current.local.backend === 'openvino'
        ? 'The AI on this laptop’s graphics / NPU is not set up (Settings → AI planner → Run the free AI on this laptop’s graphics)'
        : 'No local AI model is running (start Ollama or LM Studio, then press Refresh in Settings)';
      if (quietWhenNone) return { spec: null, ms: 0, error, skipped: true };
      log('warn', `Local AI: ${error}`);
      record({ provider: 'local', ok: false, ms: 0, error });
      return { spec: null, ms: 0, error };
    }
    const name = `${BACKEND_NAMES[pick.backend]}, ${pick.model}`;
    const timeoutMs = Math.max(1, Math.min(localTimeoutMs, deadline - now()));
    const result = pick.backend === 'openvino'
      ? await callOpenvino({ moodId, text, timeoutMs, signal })
      : await planWithLocal({ ...pick, moodId, text, fetchImpl, timeoutMs, signal });
    const ms = Number.isFinite(result.ms) ? result.ms : now() - started;
    if (!result.ok && signal?.aborted) {
      log('info', `Local AI (${name}) stopped: the request was cancelled`);
      return { spec: null, backend: pick.backend, model: pick.model, ms, error: 'Cancelled', cancelled: true };
    }
    let spec = null;
    let error = null;
    if (!result.ok) {
      error = result.error || 'Local AI failed';
      // The model may have gone away: probe again next time instead of trusting the cache.
      if (result.code === 'unreachable' || result.code === 'forbidden') detection = null;
    } else {
      const checked = validateLocalReply(result.raw);
      spec = checked.spec || null;
      error = checked.error || null;
    }
    if (spec) log('info', `Local AI (${name}) planned "${spec.label}" in ${seconds(ms)}`);
    else log('warn', `Local AI (${name}) failed after ${seconds(ms)}: ${error}`);
    record({ provider: 'local', backend: pick.backend, model: pick.model, ok: Boolean(spec), ms, ...(spec ? {} : { error }) });
    return { spec, backend: pick.backend, model: pick.model, ms, ...(spec ? {} : { error }) };
  }

  /** The OpenVINO backend's planning call (same result shape as planWithLocal). Never throws. */
  async function callOpenvino(args) {
    if (!ovBackend) return { ok: false, code: 'unreachable', error: 'The AI on the graphics / NPU is not available', ms: 0 };
    try {
      return await ovBackend.plan(args);
    } catch (err) {
      return { ok: false, code: 'http', error: String(err?.message || err).slice(0, 200), ms: 0 };
    }
  }

  /** One Claude attempt. → { spec, ms, error? } */
  async function planClaude({ moodId, text }, { deadline = Infinity, signal } = {}) {
    const started = now();
    if (signal?.aborted) return { spec: null, ms: 0, error: 'Cancelled', cancelled: true };
    if (!(await available())) {
      const error = 'No Claude credentials (set ANTHROPIC_API_KEY or run `ant auth login`)';
      record({ provider: 'claude', ok: false, ms: 0, error });
      return { spec: null, ms: 0, error };
    }
    lastClaudeMessage = null;
    const spec = await claude.planJourney({ moodId, text, timeoutMs: deadline - now(), signal });
    const ms = now() - started;
    if (!spec && signal?.aborted) return { spec: null, ms, error: 'Cancelled', cancelled: true };
    const error = spec ? null : lastClaudeMessage || 'Claude did not return a plan';
    if (spec) log('info', `Claude planned "${spec.label}" in ${seconds(ms)}`);
    record({ provider: 'claude', ok: Boolean(spec), ms, ...(spec ? {} : { error }) });
    return { spec, ms, ...(spec ? {} : { error }) };
  }

  /** → { spec, source } following the routing table in FREE-AI 2.2. Never throws. */
  /** Auto: may Claude still start? (time left, and the caller is still waiting) */
  function claudeFits(deadline, signal) {
    if (signal?.aborted) return false;
    const left = deadline - now();
    if (left >= minClaudeMs) return true;
    log('warn', `Skipped the Claude fallback: only ${seconds(Math.max(0, left))} of the planning time was left`);
    return false;
  }

  /**
   * → { spec, source } following the routing table in FREE-AI 2.2. Never throws.
   * `signal` (optional) aborts the work when the HTTP client has gone away.
   */
  async function plan({ moodId = 'custom', text = '', signal } = {}) {
    try {
      const deadline = now() + budgetMs;
      const opts = { deadline, signal };
      const hasText = typeof text === 'string' && text.trim() !== '';
      const args = { moodId, text: typeof text === 'string' ? text : '' };
      switch (current.provider) {
        case 'builtin':
          return { spec: null, source: null };
        case 'claude': {
          const r = await planClaude(args, opts);
          return { spec: r.spec, source: r.spec ? 'claude' : null };
        }
        case 'local': {
          const r = await planLocal(args, opts);
          return { spec: r.spec, source: r.spec ? 'local' : null };
        }
        default: {
          // Auto: a described vibe tries the free local model first; presets never wait for it.
          if (hasText) {
            const r = await planLocal(args, { ...opts, quietWhenNone: true });
            if (r.spec) return { spec: r.spec, source: 'local' };
          }
          if (!signal?.aborted && (await available()) && claudeFits(deadline, signal)) {
            const r = await planClaude(args, opts);
            if (r.spec) return { spec: r.spec, source: 'claude' };
          }
          return { spec: null, source: null };
        }
      }
    } catch (err) {
      log('warn', `AI planning failed: ${String(err?.message || err).split('\n')[0].slice(0, 200)}`);
      return { spec: null, source: null };
    }
  }

  async function planJourney(args) {
    return (await plan(args)).spec;
  }

  /** Settings → Test: always plans with `text`, using the provider the settings select. Never throws. */
  async function test({ text = DEFAULT_TEST_TEXT, signal } = {}) {
    const args = { moodId: 'custom', text: typeof text === 'string' && text.trim() ? text : DEFAULT_TEST_TEXT };
    const deadline = now() + budgetMs;
    const opts = { deadline, signal };
    const out = (provider, r) => ({
      ok: Boolean(r.spec),
      provider,
      ...(r.backend ? { backend: r.backend, model: r.model } : {}),
      ms: r.ms ?? 0,
      spec: r.spec ?? null,
      ...(r.spec ? {} : { error: r.error || 'No plan' }),
    });
    try {
      switch (current.provider) {
        case 'builtin':
          return { ok: false, provider: 'builtin', ms: 0, spec: null, error: 'The built-in planner is selected: there is no AI to test' };
        case 'claude':
          return out('claude', await planClaude(args, opts));
        case 'local':
          return out('local', await planLocal(args, opts));
        default: {
          const local = await planLocal(args, { ...opts, quietWhenNone: true });
          if (local.spec || local.cancelled) return out('local', local);
          if (await available()) {
            if (!claudeFits(deadline, signal)) {
              return out('local', { ...local, error: `${local.error}. Not enough time was left to try Claude` });
            }
            const r = await planClaude(args, opts);
            if (r.spec || local.skipped) return out('claude', r);
            return out('claude', { ...r, error: `Local AI: ${local.error}. Claude: ${r.error}` });
          }
          return out('local', local);
        }
      }
    } catch (err) {
      return { ok: false, provider: current.provider, ms: 0, spec: null, error: String(err?.message || err).slice(0, 200) };
    }
  }

  function getSettings() {
    return cleanAiSettings(current);
  }

  function setSettings(next) {
    current = cleanAiSettings(next);
    return getSettings();
  }

  /** Connects the OpenVINO backend (server/openvino-llm.js) after the planner was built; the next status probes it. */
  function attachOpenvino(next) {
    ovBackend = next || null;
    detection = null;
  }

  return {
    planJourney,
    plan,
    test,
    available,
    status,
    peekStatus,
    getSettings,
    setSettings,
    attachOpenvino,
    get lastPlan() {
      return lastPlan;
    },
  };
}
