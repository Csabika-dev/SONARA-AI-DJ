// Tiny i18n core: English (default) + Hungarian.
// Pure JavaScript (no React Native imports) so the pure modules (client.js, live.js, provider.js, moods.js)
// and node:test can use it. The React side (hook, device detection, saved choice) lives in ./react.js.
import en from './en.js';
import hu from './hu.js';

export const DEFAULT_LOCALE = 'en';
export const LOCALES = Object.freeze(['en', 'hu']);
export const DICTIONARIES = Object.freeze({ en, hu });

let current = DEFAULT_LOCALE;
const listeners = new Set();

/** Map any locale tag ("hu", "hu-HU", "hu_HU", "en-US", "de") to a supported locale. hu* → 'hu', else 'en'. */
export function resolveLocale(tag) {
  if (typeof tag !== 'string') return DEFAULT_LOCALE;
  const s = tag.trim().toLowerCase();
  if (/^hu(?:[-_]|$)/.test(s)) return 'hu';
  return DEFAULT_LOCALE;
}

export function isSupportedLocale(locale) {
  return typeof locale === 'string' && LOCALES.includes(locale);
}

/** First usable tag from a list of device locale candidates (null/'' skipped) → supported locale. */
export function pickDeviceLocale(candidates) {
  for (const c of Array.isArray(candidates) ? candidates : [candidates]) {
    if (typeof c === 'string' && c.trim()) return resolveLocale(c);
  }
  return DEFAULT_LOCALE;
}

/** The JS engine's default locale tag (Hermes uses the device locale), or null. */
export function intlLocaleTag() {
  try {
    const tag = Intl.DateTimeFormat().resolvedOptions().locale;
    return typeof tag === 'string' && tag ? tag : null;
  } catch {
    return null;
  }
}

export function getLocale() {
  return current;
}

/** Switch language. Unknown values fall back to English. Listeners run only on a real change. */
export function setLocale(locale) {
  const next = isSupportedLocale(locale) ? locale : resolveLocale(locale);
  if (next === current) return current;
  current = next;
  for (const l of [...listeners]) {
    try {
      l(current);
    } catch {
      /* a broken listener must not break the switch */
    }
  }
  return current;
}

/** listener(locale) on every change. Returns an unsubscribe function. */
export function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** CLDR plural category for `n` ('one' | 'other' for en and hu). */
export function pluralCategory(locale, n) {
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.PluralRules === 'function') {
      return new Intl.PluralRules(locale).select(n);
    }
  } catch {
    /* fall through */
  }
  return n === 1 ? 'one' : 'other';
}

/** Placeholder names in a string: "{a} and {b}" → ['a', 'b']. */
export function placeholders(str) {
  if (typeof str !== 'string') return [];
  return [...str.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
}

function interpolate(str, vars) {
  if (!vars) return str;
  return str.replace(/\{(\w+)\}/g, (whole, name) =>
    Object.prototype.hasOwnProperty.call(vars, name) && vars[name] != null ? String(vars[name]) : whole
  );
}

function pickForm(value, locale, vars) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const n = vars && typeof vars.count === 'number' ? vars.count : NaN;
    const cat = Number.isFinite(n) ? pluralCategory(locale, n) : 'other';
    if (typeof value[cat] === 'string') return value[cat];
    if (typeof value.other === 'string') return value.other;
  }
  return null;
}

/**
 * Translate `key` in `locale`: missing keys fall back to English, then to the key itself.
 * `vars` fills {name} placeholders; `vars.count` picks a plural form when the entry is { one, other }.
 */
export function translate(locale, key, vars, dicts = DICTIONARIES) {
  const own = dicts[locale] ? pickForm(dicts[locale][key], locale, vars) : null;
  const text = own != null ? own : pickForm(dicts[DEFAULT_LOCALE] && dicts[DEFAULT_LOCALE][key], DEFAULT_LOCALE, vars);
  return interpolate(text != null ? text : key, vars);
}

/** Translate in the current language. */
export function t(key, vars) {
  return translate(current, key, vars);
}

/** True when the current language (or `locale`) has its own entry for `key` (no English fallback). */
export function hasKey(key, locale = current) {
  const d = DICTIONARIES[locale];
  return !!d && Object.prototype.hasOwnProperty.call(d, key);
}
