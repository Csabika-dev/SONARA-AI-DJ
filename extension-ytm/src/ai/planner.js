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
import { t } from '../i18n/index.js';

export const DEFAULT_TEST_TEXT = 'warm deep house building into melodic techno';

const BACKEND_NAMES = { ollama: 'Ollama', lmstudio: 'LM Studio' };
export const backendName = (b) => BACKEND_NAMES[b] || t('ai.localAi');

/** Plain-language text for a failure code (shown in the panel, in the current language). Pure. */
export function aiErrorText(code, { backend = null, error = '' } = {}) {
  switch (code) {
    case 'no-permission':
      return t('ai.err.noPermission');
    case 'forbidden':
      return t('ai.hint.forbidden');
    case 'not-running':
      return t('ai.err.notRunning');
    case 'unreachable':
      return t('ai.err.unreachable', { backend: backendName(backend) });
    case 'timeout':
      return t('ai.err.timeout', { backend: backendName(backend) });
    case 'bad-json':
    case 'invalid':
      return backend ? t('ai.err.invalidBackend', { backend: backendName(backend) }) : t('ai.err.invalid');
    case 'http':
      return error ? t('ai.err.httpDetail', { backend: backendName(backend), error }) : t('ai.err.http', { backend: backendName(backend) });
    case 'no-bridge':
    case 'no-background':
    case 'no-reply':
      return t('ai.err.noReply');
    default:
      return error || t('ai.err.failed');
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
      onStatus(t('ai.planning'));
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

    /** → { ok: true, status, selected, sonara } | { ok: false, code, error } (sonara: { running } for the desktop app) */
    async detect({ refresh = false } = {}) {
      let reply;
      try {
        reply = await request({ op: 'detect', refresh: Boolean(refresh) }, { timeoutMs: 10_000 });
      } catch (e) {
        reply = { ok: false, code: 'no-bridge', error: String(e?.message || e) };
      }
      if (!reply || typeof reply !== 'object') reply = { ok: false, code: 'no-reply' };
      if (!reply.ok) return { ok: false, code: reply.code || 'error', error: aiErrorText(reply.code, { error: reply.error }) };
      const sonara = reply.sonara && typeof reply.sonara === 'object' ? { running: reply.sonara.running === true } : null;
      return { ok: true, status: reply.status || null, selected: reply.selected || null, sonara };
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
