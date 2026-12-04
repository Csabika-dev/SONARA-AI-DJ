// Welcome / onboarding page (extension page, bundled to pages/welcome.js). Shows whether the host permissions are
// granted, asks for them with "Grant access" (permissions.request must run inside the click, before any await),
// and opens YouTube Music. DOM is updated with textContent/attributes only.
import { ext, hostPermissions, hasHostPermissions, focusOrOpenYtm, browserName } from '../shared/env.js';
import { detectLocal } from '../../../src/ai/localLlm.js';
import { LOCAL_AI_ORIGINS } from '../ai/messages.js';
import { hasLocalAiPermission } from '../ai/llmService.js';
import { t, setLang, resolveLang } from '../i18n/index.js';
import { EN } from '../i18n/strings.js';

/** Same key as app/settings.js SETTINGS_KEY (not imported: that would pull the engine into this page; a test checks it). */
export const WELCOME_SETTINGS_KEY = 'sonara.ytm.settings';
const SETTINGS_KEY = WELCOME_SETTINGS_KEY;

const STATES = ['checking', 'granted', 'missing', 'denied', 'error'];
/** The English status texts (the page shows t('welcome.status.<state>') in the current language). */
export const STATUS_TEXT = Object.freeze(Object.fromEntries(STATES.map((k) => [k, EN[`welcome.status.${k}`]])));

/** Pure: the view model for a permission state. */
export function viewFor(state) {
  const key = Object.hasOwn(STATUS_TEXT, state) ? state : 'missing';
  return {
    state: key === 'denied' || key === 'error' ? 'missing' : key,
    text: t(`welcome.status.${key}`),
    grantDisabled: key === 'granted' || key === 'checking',
    grantLabel: key === 'granted' ? t('welcome.granted') : t('welcome.grant'),
  };
}

/** Pure: the footer tip per browser. */
export function browserTip(name) {
  return name === 'firefox' ? t('welcome.tip.firefox') : t('welcome.tip.chrome');
}

/**
 * The page language: the language picked in the SONARA panel (settings.ui.lang in extension storage), else the
 * browser language (hu* → Hungarian). Never throws.
 */
export async function welcomeLang({ api = ext, nav = globalThis.navigator } = {}) {
  let pref = 'auto';
  try {
    const area = api?.storage?.local;
    if (area?.get) {
      const got = await area.get(SETTINGS_KEY);
      const raw = got?.[SETTINGS_KEY];
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (parsed && typeof parsed === 'object') pref = parsed.ui?.lang ?? 'auto';
    }
  } catch { pref = 'auto'; }
  return resolveLang(pref, nav);
}

/** Every element with data-i18n="key" gets the key's text; <html lang> follows the language. */
export function localizePage(doc = globalThis.document) {
  const nodes = typeof doc?.querySelectorAll === 'function' ? doc.querySelectorAll('[data-i18n]') : [];
  for (const el of nodes) {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = t(key);
  }
  try { doc.documentElement.setAttribute('lang', t('welcome.htmlLang')); } catch { /* fake documents */ }
}

/**
 * Wires the page. Returns { refresh(), grant(), open(), state() } for tests.
 * @param {{ doc?: Document, api?: object }} [opts]
 */
export function initWelcome({ doc = globalThis.document, api = ext } = {}) {
  const $ = (id) => doc.getElementById(id);
  const grantBtn = $('grant');
  const statusEl = $('access-status');
  const openBtn = $('open-ytm');
  const tipEl = $('browser-tip');
  let current = 'checking';

  function render(state) {
    current = state;
    const v = viewFor(state);
    if (statusEl) {
      statusEl.textContent = v.text;
      statusEl.setAttribute('data-state', v.state);
    }
    if (grantBtn) {
      grantBtn.disabled = v.grantDisabled;
      grantBtn.textContent = v.grantLabel;
    }
  }

  async function refresh() {
    render((await hasHostPermissions(api)) ? 'granted' : 'missing');
    return current;
  }

  function grant() {
    // Called directly from the click handler: the request must start synchronously inside the user gesture.
    let pending;
    try {
      pending = api.permissions.request({ origins: hostPermissions(api) });
    } catch {
      render('error');
      return Promise.resolve(current);
    }
    return Promise.resolve(pending).then(
      (ok) => {
        render(ok ? 'granted' : 'denied');
        return current;
      },
      () => {
        render('error');
        return current;
      },
    );
  }

  async function open() {
    try {
      return await focusOrOpenYtm(api);
    } catch {
      doc.defaultView?.location?.assign?.('https://music.youtube.com/');
      return { action: 'navigated' };
    }
  }

  const showTip = () => { if (tipEl) tipEl.textContent = browserTip(browserName(api)); };
  showTip();
  grantBtn?.addEventListener('click', () => {
    grant();
  });
  openBtn?.addEventListener('click', () => {
    open();
  });
  const onChange = () => {
    refresh();
  };
  api.permissions?.onAdded?.addListener?.(onChange);
  api.permissions?.onRemoved?.addListener?.(onChange);

  render('checking');
  const ready = refresh();
  /** Re-render the dynamic texts after a language switch. */
  const relocalize = () => { render(current); showTip(); };
  return { refresh, grant, open, state: () => current, ready, relocalize };
}

// ---------------------------------------------------------------------------------------------------------------
// Local AI section (#local-ai): optional host permission for 127.0.0.1 / localhost, then a direct probe of Ollama and
// LM Studio (this page is an extension page: with the permission its fetch is not subject to CORS).

/** The English local-AI status texts (shown via t('welcome.ai.<state>')). */
export const AI_STATUS_TEXT = Object.freeze(Object.fromEntries(STATES.map((k) => [k, EN[`welcome.ai.${k}`]])));

/** Pure: lines for the detected list. */
export function detectedLines(status) {
  if (!status) return [];
  return ['ollama', 'lmstudio'].map((b) => {
    const name = b === 'ollama' ? 'Ollama' : 'LM Studio';
    const st = status[b];
    if (!st?.running) {
      if (st?.error === 'forbidden (403)') return t('welcome.ai.blocked', { name });
      return st?.error ? t('welcome.ai.error2', { name, error: st.error }) : t('welcome.ai.notRunning', { name });
    }
    const all = (st.models || []).map((m) => m.label || m.id);
    if (!all.length) return t('welcome.ai.noModel', { name });
    const models = all.slice(0, 4).join(', ');
    return all.length > 4 ? t('welcome.ai.runningMore', { name, models, more: all.length - 4 }) : t('welcome.ai.running', { name, models });
  });
}

/**
 * Wires the Local AI section. Returns { refresh(), grant(), detect(), state() } for tests.
 * @param {{ doc?: Document, api?: object, detect?: Function }} [opts]  detect(): → { ollama, lmstudio }
 */
export function initLocalAi({ doc = globalThis.document, api = ext, detect = () => detectLocal({ fetchImpl: (...a) => globalThis.fetch(...a) }) } = {}) {
  const $ = (id) => doc.getElementById(id);
  const grantBtn = $('grant-ai');
  const detectBtn = $('detect-ai');
  const statusEl = $('ai-status');
  const listEl = $('ai-detected');
  const forbiddenEl = $('ai-forbidden');
  let current = 'checking';
  let lastStatus = null;

  function render(state) {
    current = state;
    if (statusEl) {
      statusEl.textContent = t(`welcome.ai.${Object.hasOwn(AI_STATUS_TEXT, state) ? state : 'missing'}`);
      statusEl.setAttribute('data-state', state === 'granted' ? 'granted' : state === 'checking' ? 'checking' : 'missing');
    }
    if (grantBtn) {
      grantBtn.disabled = state === 'granted' || state === 'checking';
      grantBtn.textContent = state === 'granted' ? t('welcome.ai.allowed') : t('welcome.ai.allow');
    }
    if (detectBtn) detectBtn.disabled = state !== 'granted';
  }

  function showDetected(status) {
    lastStatus = status;
    if (!listEl) return;
    while (listEl.firstChild) listEl.removeChild(listEl.firstChild);
    for (const line of detectedLines(status)) {
      const li = doc.createElement('li');
      li.textContent = line;
      listEl.appendChild(li);
    }
    if (forbiddenEl) forbiddenEl.hidden = status?.ollama?.error !== 'forbidden (403)';
  }

  async function probe() {
    if (current !== 'granted') return null;
    let status = null;
    try {
      status = await detect();
    } catch {
      status = null;
    }
    showDetected(status);
    return status;
  }

  async function refresh() {
    render((await hasLocalAiPermission(api)) ? 'granted' : 'missing');
    if (current === 'granted') await probe();
    return current;
  }

  function grant() {
    // Inside the click: permissions.request must start synchronously in the user gesture (Firefox enforces it).
    let pending;
    try {
      pending = api.permissions.request({ origins: [...LOCAL_AI_ORIGINS] });
    } catch {
      render('error');
      return Promise.resolve(current);
    }
    return Promise.resolve(pending).then(
      async (ok) => {
        render(ok ? 'granted' : 'denied');
        if (ok) await probe();
        return current;
      },
      () => {
        render('error');
        return current;
      },
    );
  }

  grantBtn?.addEventListener('click', () => {
    grant();
  });
  detectBtn?.addEventListener('click', () => {
    probe();
  });
  const onChange = () => {
    refresh();
  };
  api.permissions?.onAdded?.addListener?.(onChange);
  api.permissions?.onRemoved?.addListener?.(onChange);
  render('checking');
  const ready = refresh();
  const relocalize = () => { render(current); if (lastStatus) showDetected(lastStatus); };
  return { refresh, grant, detect: probe, state: () => current, ready, relocalize };
}

/** Page start: wire both sections, then switch the static and dynamic texts to the page language. */
export async function startWelcomePage({ doc = globalThis.document, api = ext, nav = globalThis.navigator } = {}) {
  const parts = [];
  if (doc.getElementById('grant')) parts.push(initWelcome({ doc, api }));
  if (doc.getElementById('grant-ai')) parts.push(initLocalAi({ doc, api }));
  setLang(await welcomeLang({ api, nav }));
  localizePage(doc);
  for (const p of parts) p.relocalize();
  return parts;
}

if (ext && typeof document !== 'undefined' && (document.getElementById('grant') || document.getElementById('grant-ai'))) {
  startWelcomePage().catch(() => {});
}
