// "Use free AI": the one-button setup of the free local AI planner in the YouTube Music panel (docs/FREE-AI.md
// section 4). Pure helpers shared by the controller (app/controller.js), the panel (ui/aiSection.js) and the
// background (ai/llmService.js).
//
// The flow: the button asks for the optional 127.0.0.1 / localhost permission (an extension page has to ask: the
// panel lives in the YouTube Music page), detects Ollama / LM Studio, and when a chat model is there it selects it and
// runs a quick test. When Ollama is missing (or has no model) the panel explains in one sentence that one click in the
// SONARA desktop app (Settings → "Set up free AI") installs everything (on Windows; elsewhere the app shows the one-line
// install), links to the app when its server answers on this computer (else to the docs), and keeps checking every few
// seconds while the panel is open until the model is there. When Ollama blocks the extension (403) it leads with the
// OLLAMA_ORIGINS steps: the desktop setup only applies that setting to an Ollama it starts itself.

/** Where the SONARA desktop app answers on this computer (the default port of `npm start`). */
export const SONARA_APP_PORT = 4870;
/** What the background probes (loopback, covered by the optional host permission). */
export const SONARA_PROBE_URL = `http://127.0.0.1:${SONARA_APP_PORT}/`;
/** What the panel links to when the app answers. */
export const SONARA_APP_URL = `http://localhost:${SONARA_APP_PORT}/`;
/** What the panel links to when the app does not answer: the site docs (download + "Set up free AI"). */
export const SONARA_DOCS_URL = 'https://csabika-dev.github.io/SONARA-AI-DJ/docs/';
/** How long the background waits for the SONARA app to answer. */
export const SONARA_PROBE_TIMEOUT_MS = 1500;
/** While the setup waits (permission, install, 403) and the panel is open, re-check this often. */
export const AI_SETUP_POLL_MS = 4000;

/**
 * Setup phases:
 *   checking    looking for local AI right now
 *   permission  the extension may not reach 127.0.0.1 yet: a SONARA tab with "Allow free AI" was opened
 *   install     no Ollama / LM Studio with a chat model: set it up in the desktop app (one click)
 *   forbidden   Ollama answers 403 to the extension: set OLLAMA_ORIGINS and restart Ollama
 *   error       the extension itself could not ask (bridge / background missing)
 *   testing     a model was found and selected: quick test plan running
 *   ready       the test planned a set
 *   failed      a model was found but the test failed
 */
export const SETUP_PHASES = Object.freeze(['checking', 'permission', 'install', 'forbidden', 'error', 'testing', 'ready', 'failed']);
/** Phases that wait for something outside the panel and are re-checked every AI_SETUP_POLL_MS. */
export const WAITING_PHASES = Object.freeze(['permission', 'install', 'forbidden', 'error']);
/** Phases while the setup is busy (the button is disabled). */
export const BUSY_PHASES = Object.freeze(['checking', 'testing']);

export const isWaiting = (phase) => WAITING_PHASES.includes(phase);
export const isBusy = (phase) => BUSY_PHASES.includes(phase);

/** True when Ollama answered 403 (it blocks the extension's origin). Pure. */
export function isForbidden(status) {
  return status?.ollama?.error === 'forbidden (403)';
}

/**
 * The phase after a detection round. `r` is the planner's detect reply ({ ok, code, status, selected }). Pure.
 * A selected (chat-capable) model wins; then no permission; then 403; then "install".
 */
export function phaseAfterDetect(r) {
  if (!r || typeof r !== 'object') return 'error';
  if (!r.ok) return r.code === 'no-permission' ? 'permission' : 'error';
  if (r.selected) return 'testing';
  if (isForbidden(r.status)) return 'forbidden';
  return 'install';
}

/**
 * The operating system the browser runs on: 'windows' | 'mac' | 'linux' | 'other', or 'unknown' outside a browser
 * (Node's navigator has no Mozilla user agent). Reads navigator.userAgentData.platform, else navigator.platform and the
 * user agent. Never throws.
 */
export function hostOs(g = globalThis) {
  try {
    const nav = g?.navigator;
    const ua = String(nav?.userAgent || '');
    const hint = String(nav?.userAgentData?.platform || '');
    if (!hint && !/^Mozilla\//.test(ua)) return 'unknown';
    const s = `${hint} ${nav?.platform || ''} ${ua}`;
    if (/Win/i.test(s)) return 'windows';
    if (/Mac|iPhone|iPad/i.test(s)) return 'mac';
    if (/Linux|X11|CrOS|BSD/i.test(s)) return 'linux';
    return 'other';
  } catch {
    return 'unknown';
  }
}

/**
 * True when the desktop app's "Set up free AI" installs Ollama by itself on this OS (only on Windows; elsewhere it
 * shows the one-line install). Unknown counts as yes. Pure.
 */
export function autoInstalls(os) {
  return os === 'windows' || os === 'unknown' || !os;
}

/** The i18n key of the "not set up yet" text: `${prefix}` on Windows, `${prefix}Manual` elsewhere. Pure. */
export function installKey(prefix, os) {
  return autoInstalls(os) ? prefix : `${prefix}Manual`;
}

/** Where "Open SONARA" points: the app when it answered on this computer, else the docs. Pure. */
export function appLink(sonara) {
  return sonara?.running ? { href: SONARA_APP_URL, app: true } : { href: SONARA_DOCS_URL, app: false };
}

/**
 * The settings to save once a model was found: the planner is switched on (Built-in → Auto), and the model choice
 * is kept when that model is still there, else back to Automatic (which picked the found model). Pure.
 */
export function settingsForSelected(current = {}, status = null) {
  const provider = current.provider === 'builtin' || !current.provider ? 'auto' : current.provider;
  const b = current.backend;
  const keep = (b === 'ollama' || b === 'lmstudio') && current.model
    && Array.isArray(status?.[b]?.models) && status[b].running && status[b].models.some((m) => m?.id === current.model);
  return keep ? { provider, backend: b, model: current.model } : { provider, backend: 'auto', model: null };
}
