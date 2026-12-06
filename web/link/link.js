// The /link page a phone opens by scanning the pairing QR (docs/QR-LINKING.md).
// It reads the pairing code from the URL fragment (#c=123456: never sent to any server), then offers
// "Open in SONARA Remote" (an Android intent that falls back to the APK download when the app is missing; tried
// once automatically on Android), a "Get the app" link, and the address + code to type by hand.
// English or Hungarian by the phone's language. No secrets live here: the server serves this file as-is.

import { detectLanguage, tFor } from '../i18n/index.js';
import { APK_URL, androidIntentUrl, appDeepLink, isPairHost, parseLinkFragment } from '../ui/pairLink.js';

export const AUTO_KEY = 'sonara.link.autoOpened';

/** Everything the page shows, from the URL and the browser. Pure (tested in test/server-link.test.js). */
export function linkModel({ hash = '', host = '', userAgent = '', nav = null } = {}) {
  const lang = detectLanguage(nav ?? { languages: [] }); // nav: navigator (or a lookalike in tests)
  const code = parseLinkFragment(hash);
  const okHost = isPairHost(host) ? host : '';
  const android = /Android/i.test(String(userAgent));
  const ready = Boolean(code && okHost);
  return {
    lang,
    code,
    host: okHost,
    android,
    openHref: ready ? (android ? androidIntentUrl(okHost, code) : appDeepLink(okHost, code)) : null,
    autoOpen: ready && android,
    apkUrl: APK_URL,
  };
}

/** Whether to try the intent on load: once per code per tab. */
export function shouldAutoOpen(model, storage) {
  if (!model.autoOpen) return false;
  try {
    if (storage?.getItem(AUTO_KEY) === model.code) return false;
    storage?.setItem(AUTO_KEY, model.code);
  } catch { /* storage blocked: still try once for this load */ }
  return true;
}

function render(doc, model) {
  const t = (key) => tFor(model.lang, key);
  const $ = (id) => doc.getElementById(id);
  const text = (id, value) => { const el = $(id); if (el) el.textContent = value; };
  doc.documentElement.lang = model.lang;
  doc.title = t('link.title');
  text('link-title', t('link.title'));
  text('link-lead', t('link.lead'));
  text('link-manual', t('link.manual'));
  text('link-address-label', t('link.address'));
  text('link-code-label', t('link.code'));
  text('link-address', model.host || '—');
  text('link-code', model.code ? `${model.code.slice(0, 3)} ${model.code.slice(3)}` : '—');
  $('link-code')?.classList.toggle('is-empty', !model.code); // a quiet dash, not a big bold one
  const get = $('link-get');
  get.textContent = t('link.get');
  get.href = model.apkUrl;
  const open = $('link-open');
  if (model.openHref) {
    open.textContent = t('link.open');
    open.href = model.openHref;
    open.hidden = false;
  }
  const error = $('link-error');
  if (!model.code) { error.textContent = t('link.noCode'); error.hidden = false; }
  const note = $('link-android');
  if (!model.android) { note.textContent = t('link.androidOnly'); note.hidden = false; }
}

function boot() {
  const model = linkModel({
    hash: location.hash,
    // location.host drops a default port (80 / 443); the app would assume 4870, so always pass it.
    host: location.port ? location.host : `${location.hostname}:${location.protocol === 'https:' ? 443 : 80}`,
    userAgent: navigator.userAgent,
    nav: navigator,
  });
  render(document, model);
  let storage = null;
  try { storage = sessionStorage; } catch { storage = null; }
  if (shouldAutoOpen(model, storage)) {
    try { location.href = model.openHref; } catch { /* the button still works */ }
  }
}

if (typeof document !== 'undefined' && typeof location !== 'undefined' && document.getElementById?.('link-open')) boot();
