// Welcome / onboarding page (extension page, bundled to pages/welcome.js). Shows whether the host permissions are
// granted, asks for them with "Grant access" (permissions.request must run inside the click, before any await),
// and opens YouTube Music. DOM is updated with textContent/attributes only.
import { ext, hostPermissions, hasHostPermissions, focusOrOpenYtm, browserName } from '../shared/env.js';
import { detectLocal } from '../../../src/ai/localLlm.js';
import { LOCAL_AI_ORIGINS } from '../ai/messages.js';
import { hasLocalAiPermission } from '../ai/llmService.js';

export const STATUS_TEXT = Object.freeze({
  checking: 'Checking…',
  granted: 'Access granted',
  missing: 'Access needed',
  denied: 'Not granted. Press Grant access and choose Allow.',
  error: 'Could not ask for access. Open the add-on settings and allow the YouTube sites.',
});

/** Pure: the view model for a permission state. */
export function viewFor(state) {
  const key = Object.hasOwn(STATUS_TEXT, state) ? state : 'missing';
  return {
    state: key === 'denied' || key === 'error' ? 'missing' : key,
    text: STATUS_TEXT[key],
    grantDisabled: key === 'granted' || key === 'checking',
    grantLabel: key === 'granted' ? 'Access granted' : 'Grant access',
  };
}

/** Pure: the footer tip per browser. */
export function browserTip(name) {
  if (name === 'firefox') {
    return 'Tip: pin SONARA to the toolbar (Extensions button, gear, Pin to Toolbar) so the panel is one click away.';
  }
  return 'Tip: pin SONARA to the toolbar (puzzle-piece button, pin icon) so the panel is one click away.';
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

  if (tipEl) tipEl.textContent = browserTip(browserName(api));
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
  return { refresh, grant, open, state: () => current, ready };
}

// ---------------------------------------------------------------------------------------------------------------
// Local AI section (#local-ai): optional host permission for 127.0.0.1 / localhost, then a direct probe of Ollama and
// LM Studio (this page is an extension page: with the permission its fetch is not subject to CORS).

export const AI_STATUS_TEXT = Object.freeze({
  checking: 'Checking…',
  granted: 'Allowed',
  missing: 'Not allowed yet',
  denied: 'Not allowed. Press Allow local AI and choose Allow.',
  error: 'Could not ask. Allow 127.0.0.1 for SONARA in the browser\'s extension settings.',
});

/** Pure: lines for the detected list. */
export function detectedLines(status) {
  if (!status) return [];
  return ['ollama', 'lmstudio'].map((b) => {
    const name = b === 'ollama' ? 'Ollama' : 'LM Studio';
    const st = status[b];
    if (!st?.running) return `${name}: ${st?.error === 'forbidden (403)' ? 'blocked the extension (403)' : st?.error || 'not running'}`;
    const models = (st.models || []).map((m) => m.label || m.id);
    return `${name}: running${models.length ? `, ${models.slice(0, 4).join(', ')}${models.length > 4 ? ` + ${models.length - 4} more` : ''}` : ', no model downloaded yet'}`;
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

  function render(state) {
    current = state;
    if (statusEl) {
      statusEl.textContent = AI_STATUS_TEXT[state] || AI_STATUS_TEXT.missing;
      statusEl.setAttribute('data-state', state === 'granted' ? 'granted' : state === 'checking' ? 'checking' : 'missing');
    }
    if (grantBtn) {
      grantBtn.disabled = state === 'granted' || state === 'checking';
      grantBtn.textContent = state === 'granted' ? 'Local AI allowed' : 'Allow local AI';
    }
    if (detectBtn) detectBtn.disabled = state !== 'granted';
  }

  function showDetected(status) {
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
  return { refresh, grant, detect: probe, state: () => current, ready };
}

if (ext && typeof document !== 'undefined' && document.getElementById('grant')) initWelcome();
if (ext && typeof document !== 'undefined' && document.getElementById('grant-ai')) initLocalAi();
