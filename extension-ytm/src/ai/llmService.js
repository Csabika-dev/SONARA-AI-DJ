// Local AI in the extension background (Chrome MV3 service worker / Firefox MV3 event page). docs/FREE-AI.md section 4.
//
// The planner runs in the MAIN world of music.youtube.com, which cannot fetch http://127.0.0.1 (CORS and private
// network rules). It asks the ISOLATED bridge, which sends { type: 'sonara-llm', op } here. This background holds the
// optional host permission for 127.0.0.1 / localhost and calls src/ai/localLlm.js with its own fetch, so CORS does
// not apply. Ollama still checks the request Origin (chrome-extension:// or moz-extension://) against OLLAMA_ORIGINS:
// a 403 is reported as code 'forbidden' and the panel shows how to allow the extension.
//
// Guards: the sender must be this extension (sender.id) from a music.youtube.com tab; the request is re-validated with
// cleanLlmRequest; only DEFAULT_ENDPOINTS (loopback) are ever contacted, and planWithLocal refuses anything else.

import { detectLocal, pickLocal, planWithLocal, DEFAULT_ENDPOINTS, PLAN_TIMEOUT_MS } from '../../../src/ai/localLlm.js';
import { isYtmUrl } from '../shared/env.js';
import { LLM_MESSAGE_TYPE, LOCAL_AI_ORIGINS, cleanLlmRequest } from './messages.js';
import { SONARA_PROBE_URL, SONARA_PROBE_TIMEOUT_MS } from './freeAi.js';

export const DETECT_CACHE_MS = 30_000;
/**
 * plan() re-probes once when the cached status has no usable backend ("maybe it was started a moment ago"), but only
 * when that status is older than this. A status probed just now (or by this very call) is trusted, so a described vibe
 * with nothing running falls back to the built-in planner after at most one probe round, not two.
 */
export const RECHECK_MIN_AGE_MS = 5_000;
/** While a plan is running, touch an extension API this often so the background is not suspended as idle. */
export const KEEPALIVE_MS = 20_000;

/** True when the optional local-AI host permissions are granted. Never throws. */
export async function hasLocalAiPermission(api) {
  try {
    return Boolean(await api?.permissions?.contains?.({ origins: [...LOCAL_AI_ORIGINS] }));
  } catch {
    return false;
  }
}

/** True for a runtime message from this extension's own content script on music.youtube.com. Pure. */
export function isTrustedSender(api, sender) {
  if (!sender || typeof sender !== 'object') return false;
  if (!api?.runtime?.id || sender.id !== api.runtime.id) return false;
  const url = typeof sender.url === 'string' && sender.url ? sender.url : sender.tab?.url;
  return Boolean(sender.tab) && isYtmUrl(url) && isYtmUrl(sender.tab.url ?? url);
}

/**
 * Does the SONARA desktop app answer on this computer (http://127.0.0.1:4870)? Any HTTP answer counts (the panel only
 * uses it to link to the app's "Set up free AI"). Loopback only, no credentials, bounded by a timeout. Never throws.
 */
export async function probeSonaraApp({ fetchImpl = (...a) => globalThis.fetch(...a), timeoutMs = SONARA_PROBE_TIMEOUT_MS, timers = globalThis } = {}) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = timers.setTimeout(() => {
      try { controller?.abort(); } catch { /* ignore */ }
      resolve({ running: false });
    }, timeoutMs);
  });
  const probe = Promise.resolve()
    .then(() => fetchImpl(SONARA_PROBE_URL, {
      method: 'GET', credentials: 'omit', cache: 'no-store', redirect: 'manual', ...(controller ? { signal: controller.signal } : {}),
    }))
    .then((res) => {
      try { res?.body?.cancel?.().catch?.(() => {}); } catch { /* ignore */ }
      return { running: Boolean(res) };
    }, () => ({ running: false }));
  try {
    return await Promise.race([probe, timeout]);
  } finally {
    timers.clearTimeout(timer);
  }
}

const NO_PERMISSION = Object.freeze({
  ok: false,
  code: 'no-permission',
  error: 'The free AI is not allowed yet. Press "Use free AI" in SONARA.',
});

/**
 * @param {object} deps
 * @param {object} deps.api                the extension namespace
 * @param {Function} [deps.fetchImpl]      fetch (the background's own)
 * @param {object} [deps.llm]              { detectLocal, pickLocal, planWithLocal } (tests inject fakes)
 * @param {Function} [deps.openSetup]      opens the welcome page at the local AI section
 * @param {Function} [deps.now]
 * @param {object} [deps.timers]           { setInterval, clearInterval }
 * @param {Function} [deps.log]
 * @param {Function} [deps.probeApp]       → { running } for the SONARA desktop app (tests inject fakes)
 */
export function createLlmService({
  api,
  fetchImpl = (...a) => globalThis.fetch(...a),
  llm = { detectLocal, pickLocal, planWithLocal },
  openSetup = async () => ({}),
  now = () => Date.now(),
  timers = globalThis,
  log = () => {},
  planTimeoutMs = PLAN_TIMEOUT_MS,
  probeApp = () => probeSonaraApp({ fetchImpl }),
} = {}) {
  let cache = null; // { status, at }
  let probing = null;
  let appCache = null; // { sonara, at }

  /** The SONARA app probe, cached like the status (refresh re-probes). Never throws. */
  async function appStatus({ refresh = false } = {}) {
    if (!refresh && appCache && now() - appCache.at < DETECT_CACHE_MS) return appCache.sonara;
    let sonara;
    try {
      const r = await probeApp();
      sonara = { running: Boolean(r?.running) };
    } catch {
      sonara = { running: false };
    }
    appCache = { sonara, at: now() };
    return sonara;
  }

  async function status({ refresh = false } = {}) {
    if (!refresh && cache && now() - cache.at < DETECT_CACHE_MS) return cache.status;
    if (!probing) {
      probing = Promise.resolve()
        .then(() => llm.detectLocal({ fetchImpl, endpoints: { ...DEFAULT_ENDPOINTS } }))
        .then((s) => {
          cache = { status: s, at: now() };
          return s;
        })
        .finally(() => {
          probing = null;
        });
    }
    return probing;
  }

  async function detect(req) {
    if (!(await hasLocalAiPermission(api))) return { ...NO_PERMISSION };
    const [s, sonara] = await Promise.all([status({ refresh: req.refresh }), appStatus({ refresh: req.refresh })]);
    const selected = llm.pickLocal(s, { backend: 'auto' });
    return { ok: true, status: s, selected: selected ? { backend: selected.backend, model: selected.model } : null, sonara };
  }

  function keepAlive() {
    // Calling any extension API resets the idle timer of a Chrome service worker / Firefox event page.
    const touch = () => {
      try {
        const p = api?.runtime?.getPlatformInfo?.();
        if (p && typeof p.catch === 'function') p.catch(() => {});
      } catch { /* best effort */ }
    };
    const id = timers.setInterval(touch, KEEPALIVE_MS);
    return () => timers.clearInterval(id);
  }

  async function plan(req) {
    if (!(await hasLocalAiPermission(api))) return { ...NO_PERMISSION };
    let s = await status();
    let pick = llm.pickLocal(s, { backend: req.backend, model: req.model });
    if (!pick && !(cache && now() - cache.at < RECHECK_MIN_AGE_MS)) {
      // Maybe it was started a moment ago: one fresh probe before giving up (skipped when the status is fresh).
      s = await status({ refresh: true });
      pick = llm.pickLocal(s, { backend: req.backend, model: req.model });
    }
    if (!pick) {
      const which = req.backend === 'ollama' ? 'Ollama' : req.backend === 'lmstudio' ? 'LM Studio' : 'Ollama or LM Studio';
      const forbidden = s?.ollama?.error === 'forbidden (403)' && req.backend !== 'lmstudio';
      return forbidden
        ? { ok: false, code: 'forbidden', error: 'Ollama refused the extension (403)' }
        : { ok: false, code: 'not-running', error: `${which} is not running (or has no model)` };
    }
    // Only the default loopback endpoints, whatever pickLocal returned.
    const url = DEFAULT_ENDPOINTS[pick.backend];
    const stop = keepAlive();
    let r;
    try {
      r = await llm.planWithLocal({
        backend: pick.backend, url, model: pick.model, moodId: req.moodId, text: req.text, fetchImpl, timeoutMs: planTimeoutMs,
      });
    } catch (e) {
      r = { ok: false, code: 'unreachable', error: String(e?.message || e), ms: 0 };
    } finally {
      stop();
    }
    if (!r || typeof r !== 'object') r = { ok: false, code: 'bad-json', error: 'No reply', ms: 0 };
    if (!r.ok) {
      if (r.code === 'unreachable') cache = null;
      log(`local AI plan failed (${pick.backend}, ${pick.model}): ${r.code}`);
      return { ok: false, code: r.code, error: r.error, backend: pick.backend, model: pick.model, ms: r.ms };
    }
    return { ok: true, raw: r.raw, backend: pick.backend, model: pick.model, ms: r.ms };
  }

  /** Handles one already-trusted, cleaned request. Never throws. */
  async function handle(req) {
    try {
      if (req.op === 'detect') return await detect(req);
      if (req.op === 'plan') return await plan(req);
      if (req.op === 'open-setup') {
        await openSetup();
        return { ok: true };
      }
      return { ok: false, code: 'bad-request', error: 'Unknown local AI request' };
    } catch (e) {
      log('local AI request failed', e);
      return { ok: false, code: 'error', error: String(e?.message || e) };
    }
  }

  /**
   * runtime.onMessage listener. Answers through sendResponse and returns true (async), which both Chrome and
   * Firefox support. Messages that are not ours return undefined so other listeners can answer.
   */
  function onMessage(msg, sender, sendResponse) {
    if (!msg || typeof msg !== 'object' || msg.type !== LLM_MESSAGE_TYPE) return undefined;
    const respond = (v) => {
      try { sendResponse(v); } catch { /* the tab went away */ }
    };
    if (!isTrustedSender(api, sender)) {
      respond({ ok: false, code: 'forbidden-sender', error: 'Refused' });
      return false;
    }
    const req = cleanLlmRequest(msg);
    if (!req) {
      respond({ ok: false, code: 'bad-request', error: 'Refused local AI request' });
      return false;
    }
    handle(req).then(respond);
    return true;
  }

  return { onMessage, handle, status, detect, plan, appStatus };
}
