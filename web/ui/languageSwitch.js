// EN | HU switch (top bar and Settings): picks the interface language and remembers it (sonara.lang). Every switch
// on the page follows the current language, whichever one was pressed.

import { h } from './dom.js';
import { L, LANGUAGES, LANGUAGE_NAMES, getLanguage, onLanguageChange, setLanguage } from '../i18n/index.js';

/**
 * createLanguageSwitch({ storage, compact?, id? }) -> { el, sync(), dispose() }
 *  - storage: { get, set } (JSON) where the choice is remembered
 *  - compact: short EN / HU buttons (top bar); otherwise the languages' own names (Settings)
 */
export function createLanguageSwitch({ storage = null, compact = false, doc = globalThis.document } = {}) {
  const buttons = LANGUAGES.map((lang) => {
    const b = h('button.seg.lang-btn', {
      type: 'button', role: 'radio', lang, dataset: { lang },
      title: LANGUAGE_NAMES[lang],
      'aria-label': LANGUAGE_NAMES[lang],
      onclick: () => setLanguage(lang, { storage, doc }),
    }, compact ? lang.toUpperCase() : LANGUAGE_NAMES[lang]);
    return b;
  });
  const el = h(`div.segmented.lang-switch${compact ? '.lang-compact' : ''}`, { role: 'radiogroup', 'aria-label': L('lang.label') }, ...buttons);

  function sync() {
    const lang = getLanguage();
    for (const b of buttons) b.setAttribute('aria-checked', String(b.dataset.lang === lang));
  }
  const off = onLanguageChange(sync);
  sync();
  return { el, sync, dispose: off };
}
