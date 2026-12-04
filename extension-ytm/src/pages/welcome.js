// Welcome / onboarding page (extension page, bundled to pages/welcome.js). Shows whether the host permissions are
// granted, asks for them with "Grant access" (permissions.request must run inside the click, before any await),
// and opens YouTube Music. DOM is updated with textContent/attributes only.
import { ext, hostPermissions, hasHostPermissions, focusOrOpenYtm, browserName } from '../shared/env.js';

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

if (ext && typeof document !== 'undefined' && document.getElementById('grant')) initWelcome();
