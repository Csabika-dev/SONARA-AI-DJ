// Tiny i18n for SONARA for YouTube Music: English (default) + Hungarian.
//
//   t('mix.deckRole', { deck: 'A', role: 'Live' })   → "Deck A · Live" / "Deck A · Élő"
//   t('source.songs', { count: 3 })                  → "3 songs" / "3 dal" (plural forms picked by vars.count)
//
// Any key missing in the current language falls back to English, then to the key itself. {var} placeholders without
// a value are left as they are. The current language is module state: set it once from the saved preference or the
// browser language (resolveLang), and the UI re-renders on change (onLangChange).

import { DICTS, EN } from './strings.js';

export const LANGS = Object.freeze(['en', 'hu']);
/** What the user can pick: 'auto' follows the browser language. */
export const LANG_PREFS = Object.freeze(['auto', 'en', 'hu']);
export const DEFAULT_LANG = 'en';

let current = DEFAULT_LANG;
const listeners = new Set();

/** First supported language in the browser's list ('hu', 'hu-HU' → 'hu'); English otherwise. Pure. */
export function detectLang(nav) {
  const list = [];
  try {
    if (Array.isArray(nav?.languages)) list.push(...nav.languages);
    if (typeof nav?.language === 'string') list.push(nav.language);
  } catch { /* some navigators throw on access */ }
  for (const raw of list) {
    const code = String(raw || '').trim().toLowerCase().split(/[-_]/)[0];
    if (LANGS.includes(code)) return code;
  }
  return DEFAULT_LANG;
}

/** A saved preference ('en' | 'hu') wins; 'auto' (or anything else) follows the browser. Pure. */
export function resolveLang(pref, nav) {
  return LANGS.includes(pref) ? pref : detectLang(nav);
}

export function normalizeLangPref(pref) {
  return LANG_PREFS.includes(pref) ? pref : 'auto';
}

export function getLang() {
  return current;
}

/** Switch the language ('en' | 'hu'; anything else → English). Listeners run only on a real change. */
export function setLang(lang) {
  const next = LANGS.includes(lang) ? lang : DEFAULT_LANG;
  if (next === current) return current;
  current = next;
  for (const fn of [...listeners]) {
    try { fn(current); } catch { /* a listener bug must not break the switch */ }
  }
  return current;
}

export function onLangChange(fn) {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Plural category for a count ('one' | 'other'); English and Hungarian both use these two. */
export function pluralCategory(lang, count) {
  const n = Number(count);
  try {
    const cat = new Intl.PluralRules(lang).select(n);
    if (cat === 'one' || cat === 'other') return cat;
  } catch { /* no Intl: fall through */ }
  return n === 1 ? 'one' : 'other';
}

/** Replace {name} with vars.name (left as is when the value is missing). Pure. */
export function interpolate(text, vars) {
  if (!vars || typeof text !== 'string') return text;
  return text.replace(/\{(\w+)\}/g, (m, k) => (vars[k] === undefined || vars[k] === null ? m : String(vars[k])));
}

function pick(value, lang, vars) {
  if (value && typeof value === 'object') {
    const cat = pluralCategory(lang, vars?.count);
    return value[cat] ?? value.other ?? value.one ?? '';
  }
  return value;
}

/** True when `key` exists in the dictionary of `lang`. */
export function hasKey(key, lang = current) {
  return Object.hasOwn(DICTS[lang] || {}, key);
}

/** Translate `key` in the current (or given) language, English as the fallback. */
export function t(key, vars, lang = current) {
  const dict = DICTS[lang] || EN;
  let value;
  let used = lang;
  if (Object.hasOwn(dict, key)) value = dict[key];
  else if (Object.hasOwn(EN, key)) { value = EN[key]; used = 'en'; }
  else return interpolate(String(key), vars);
  return interpolate(pick(value, used, vars), vars);
}

/** Like t(), but `fallback` (e.g. the engine's own English label) when the key does not exist anywhere. */
export function tOr(key, fallback, vars) {
  return Object.hasOwn(EN, key) || hasKey(key) ? t(key, vars) : fallback;
}

// ---------------------------------------------------------------------------------------------------------------
// Deferred translations for the DOM builder (ui/h.js): tr(key, vars) marks a text child or a property value; the
// builder renders it now and again on every language switch.

const MARK = Symbol.for('sonara.i18n');

export function tr(key, vars) {
  return { [MARK]: true, key, vars };
}

export function isTr(v) {
  return Boolean(v && typeof v === 'object' && v[MARK] === true);
}

export function renderTr(m) {
  return typeof m.vars === 'function' ? t(m.key, m.vars()) : t(m.key, m.vars);
}

// ---------------------------------------------------------------------------------------------------------------
// Errors from the YouTube Music client and the catalog: they carry an i18n key (err.i18nKey) and/or a code; the
// English message stays for the logs.

const CODE_KEYS = {
  NOT_FOUND: 'err.ytm.notFound',
  BAD_LINK: 'err.ytm.badLink',
  NO_ARTISTS: 'err.addArtist',
  NO_SONGS: 'err.ytm.noArtistSongs',
  BAD_RESPONSE: 'err.ytm.badResponse',
  AUTH: 'err.ytm.auth',
  TIMEOUT: 'err.ytm.timeout',
  NETWORK: 'err.ytm.network',
  SERVER: 'err.ytm.server',
  HTTP: 'err.ytm.http',
};

/**
 * The user-facing text of an error (Error, { message, i18nKey, code } or a string). A known i18nKey always wins;
 * a known code is translated outside English (English keeps the more detailed message); else the message itself.
 */
export function errorText(e, lang = current) {
  if (e === null || e === undefined || e === '') return t('source.unknownError', undefined, lang);
  if (typeof e === 'string') return e;
  const key = typeof e.i18nKey === 'string' ? e.i18nKey : null;
  if (key && Object.hasOwn(EN, key)) return t(key, e.i18nVars, lang);
  const byCode = typeof e.code === 'string' ? CODE_KEYS[e.code] : null;
  if (byCode && lang !== 'en') return t(byCode, undefined, lang);
  const msg = typeof e.message === 'string' && e.message ? e.message : String(e);
  return msg === '[object Object]' ? t('source.unknownError', undefined, lang) : msg;
}

// ---------------------------------------------------------------------------------------------------------------
// Mood names and descriptions (the moods live in src/engine/moods.js; genre names stay as they are).

export function moodLabel(mood) {
  if (!mood) return '';
  return tOr(`mood.${mood.id}`, mood.label || mood.id);
}

export function moodDescription(mood) {
  if (!mood) return '';
  return tOr(`moodDesc.${mood.id}`, mood.description || '');
}

// ---------------------------------------------------------------------------------------------------------------
// Engine text (src/engine/session.js and transitions.js speak English): translate the known sentences, pass anything
// else (track titles, setup errors) through unchanged.

const PHRASES = [
  ['blend', /^Smooth blend into (.+)$/s],
  ['bassSwap', /^Bass swap into (.+)$/s],
  ['filter', /^Filter sweep into (.+)$/s],
  ['echoOut', /^Echo out, then (.+)$/s],
  ['cut', /^Straight cut into (.+)$/s],
  ['crossfade', /^Crossfade into (.+)$/s],
  ['mix', /^Mixing into (.+)$/s],
];

const fixTitle = (title) => (title === 'the next track' ? t('transition.theNext') : title);

/** "Smooth blend into Strobe" → "Lágy átkeverés: Strobe". Unknown text is returned unchanged. */
export function localizeTransition(text) {
  if (typeof text !== 'string' || current === 'en') return text;
  for (const [style, re] of PHRASES) {
    const m = re.exec(text);
    if (m) return t(`transition.phrase.${style}`, { title: fixTitle(m[1]) });
  }
  return text;
}

const STATUS_EXACT = {
  Ready: 'status.ready',
  'Planning the journey': 'status.planning',
  'Re-planning the journey': 'status.replanning',
  'Finding music': 'status.finding',
  Stopped: 'status.stopped',
  Paused: 'status.paused',
  Resumed: 'status.resumed',
  'Skipping: choosing the next track': 'status.skipChoosing',
  'Looking for playable music': 'status.lookingPlayable',
};

/** The engine's status line in the current language. Unknown text is returned unchanged. */
export function localizeStatus(text) {
  if (typeof text !== 'string' || current === 'en') return text;
  if (Object.hasOwn(STATUS_EXACT, text)) return t(STATUS_EXACT[text]);
  let m = /^Playing (.+)$/s.exec(text);
  if (m) return t('status.playing', { title: m[1] });
  m = /^Skipping: (.+)$/s.exec(text);
  if (m) return t('status.skipping', { what: localizeTransition(m[1]) });
  m = /^Waiting for an ad to finish before (.+)$/s.exec(text);
  if (m) return t('status.waitingAd', { what: localizeTransition(m[1]) });
  return localizeTransition(text);
}
