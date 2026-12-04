// Local AI planner for the YouTube Music MAIN world (docs/FREE-AI.md section 4). DJSession calls
// planJourney({ moodId, text }); a null result makes the session use its built-in parser (parseMoodText /
// journeyFromMood), exactly as with `planner: null`.
//
// The model runs on the user's own computer (Ollama or LM Studio), reached through the bridge and the background
// (see ai/llmService.js). A reply is accepted only if it passes matchesSpecShape (the zod-free mirror of the server's
// JourneySpecSchema) AND normalizeSpec returns a spec; anything else is null.
//
// Routing by settings.ai.provider: 'builtin' → never; 'local' → always; 'auto' → only when the listener described
// the vibe in words (presets stay instant).

import { matchesSpecShape, normalizeSpec } from '../../../src/ai/journeySpec.js';

export const DEFAULT_TEST_TEXT = 'warm deep house building into melodic techno';

const BACKEND_NAMES = { ollama: 'Ollama', lmstudio: 'LM Studio' };
export const backendName = (b) => BACKEND_NAMES[b] || 'local AI';

/** Plain-language text for a failure code (shown in the panel). Pure. */
export function aiErrorText(code, { backend = null, error = '' } = {}) {
  switch (code) {
    case 'no-permission':
      return 'Local AI is not allowed yet: press "Allow local AI".';
    case 'forbidden':
      return 'Ollama blocked the extension. Set the environment variable OLLAMA_ORIGINS to chrome-extension://*,moz-extension://* and restart Ollama.';
    case 'not-running':
      return 'No local AI found. Start Ollama or LM Studio\'s local server, then press Detect.';
    case 'unreachable':
      return `Could not reach ${backendName(backend)}. Is it still running?`;
    case 'timeout':
      return `${backendName(backend)} took too long to answer (a first request may load the model: try again).`;
    case 'bad-json':
    case 'invalid':
      return `The model's answer was not a usable plan${backend ? ` (${backendName(backend)})` : ''}. Try another model.`;
    case 'http':
      return `${backendName(backend)} returned an error${error ? `: ${error}` : ''}.`;
    case 'no-bridge':
    case 'no-background':
    case 'no-reply':
      return 'The SONARA extension did not answer. Reload this page and try again.';
    default:
      return error || 'Local AI failed.';
  }
}

/** Validates a raw model reply like the server does (structure, then normalizeSpec). → spec | null. Pure. */
export function acceptSpec(raw) {
  if (!matchesSpecShape(raw)) return null;
  return normalizeSpec(raw);
}

/** Whether a planning call should ask the local model. Pure. */
export function shouldUseLocal(provider, text) {
  if (provider === 'local') return true;
  if (provider === 'auto') return typeof text === 'string' && text.trim().length > 0;
  return false;
}

/**
 * @param {object} deps
 * @param {(msg: object, opts?: object) => Promise<object>} deps.request   bridge request (storage client .llm)
 * @param {() => { provider, backend, model }} deps.getSettings
 * @param {(level: string, message: string) => void} [deps.log]
 * @param {(text: string|null) => void} [deps.onStatus]   "Asking Ollama…" while a plan runs, null when done
 * @param {() => number} [deps.now]
 */
export function createLocalPlanner({ request, getSettings, log = () => {}, onStatus = () => {}, now = () => Date.now() } = {}) {
  if (typeof request !== 'function') throw new Error('createLocalPlanner needs request');
  if (typeof getSettings !== 'function') throw new Error('createLocalPlanner needs getSettings');
  let lastPlan = null;

  const settings = () => {
    const s = getSettings() || {};
    return { provider: s.provider || 'auto', backend: s.backend || 'auto', model: s.model ?? null };
  };

  /** One local planning round trip. Never throws. → { ok, spec, backend, model, ms, code?, error? } */
  async function run({ moodId, text }, s = settings()) {
    const started = now();
    let reply;
    try {
      reply = await request({ op: 'plan', backend: s.backend, model: s.model, moodId: moodId || 'custom', text: text || '' });
    } catch (e) {
      reply = { ok: false, code: 'no-bridge', error: String(e?.message || e) };
    }
    if (!reply || typeof reply !== 'object') reply = { ok: false, code: 'no-reply', error: '' };
    const base = { backend: reply.backend || null, model: reply.model || null, ms: Number.isFinite(reply.ms) ? reply.ms : now() - started };
    if (!reply.ok) return { ok: false, spec: null, code: reply.code || 'error', error: aiErrorText(reply.code, { backend: base.backend, error: reply.error }), ...base };
    const spec = acceptSpec(reply.raw);
    if (!spec) return { ok: false, spec: null, code: 'invalid', error: aiErrorText('invalid', { backend: base.backend }), ...base };
    return { ok: true, spec, ...base };
  }

  function record(r) {
    lastPlan = { ok: r.ok, backend: r.backend, model: r.model, ms: r.ms, at: now(), ...(r.ok ? { label: r.spec.label } : { code: r.code, error: r.error }) };
  }

  return {
    get lastPlan() { return lastPlan; },

    /** DJSession planner interface. Never throws; null → built-in parser. */
    async planJourney({ moodId, text } = {}) {
      const s = settings();
      if (!shouldUseLocal(s.provider, text)) return null;
      onStatus('Asking your local AI to plan the set…');
      let r;
      try {
        r = await run({ moodId, text }, s);
      } finally {
        onStatus(null);
      }
      record(r);
      if (r.ok) log('info', `Local AI planned "${r.spec.label}" with ${r.model} (${backendName(r.backend)}) in ${(r.ms / 1000).toFixed(1)} s`);
      else log('warn', `Local AI planner failed (${r.code}), using the built-in planner`);
      return r.ok ? r.spec : null;
    },

    /** Settings "Test": always asks the model (whatever the provider), with the given or default text. */
    async test(text = '') {
      const t = typeof text === 'string' && text.trim() ? text.trim().slice(0, 1000) : DEFAULT_TEST_TEXT;
      const r = await run({ moodId: 'custom', text: t });
      record(r);
      return r;
    },

    /** → { ok: true, status, selected } | { ok: false, code, error } */
    async detect({ refresh = false } = {}) {
      let reply;
      try {
        reply = await request({ op: 'detect', refresh: Boolean(refresh) }, { timeoutMs: 10_000 });
      } catch (e) {
        reply = { ok: false, code: 'no-bridge', error: String(e?.message || e) };
      }
      if (!reply || typeof reply !== 'object') reply = { ok: false, code: 'no-reply' };
      if (!reply.ok) return { ok: false, code: reply.code || 'error', error: aiErrorText(reply.code, { error: reply.error }) };
      return { ok: true, status: reply.status || null, selected: reply.selected || null };
    },

    /** Opens the extension's welcome page at the "Local AI" section (where the permission is granted). */
    async openSetup() {
      try {
        return await request({ op: 'open-setup' }, { timeoutMs: 10_000 });
      } catch (e) {
        return { ok: false, code: 'no-bridge', error: String(e?.message || e) };
      }
    },
  };
}
