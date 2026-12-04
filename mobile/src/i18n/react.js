// React Native side of i18n: device language detection, the remembered choice and a hook that re-renders
// on a language switch. No extra native dependency: the device language comes from React Native's own
// I18nManager constants and the JS engine's Intl default locale.
import { useCallback, useSyncExternalStore } from 'react';
import { I18nManager, NativeModules } from 'react-native';
import { getLocale, intlLocaleTag, isSupportedLocale, pickDeviceLocale, setLocale, subscribe, t } from './index.js';
import { loadLanguage, saveLanguage } from '../storage';

/** Locale tags the device reports, best source first (any may be missing). */
export function deviceLocaleCandidates() {
  const out = [];
  try {
    const c = I18nManager && typeof I18nManager.getConstants === 'function' ? I18nManager.getConstants() : null;
    if (c && c.localeIdentifier) out.push(c.localeIdentifier); // Android: "hu_HU"
  } catch {
    /* ignore */
  }
  try {
    const nm = NativeModules && NativeModules.I18nManager;
    if (nm && nm.localeIdentifier) out.push(nm.localeIdentifier);
  } catch {
    /* ignore */
  }
  out.push(intlLocaleTag());
  try {
    const s = NativeModules && NativeModules.SettingsManager && NativeModules.SettingsManager.settings;
    if (s) out.push(s.AppleLocale || (Array.isArray(s.AppleLanguages) ? s.AppleLanguages[0] : null));
  } catch {
    /* ignore */
  }
  return out;
}

export function detectDeviceLocale() {
  return pickDeviceLocale(deviceLocaleCandidates());
}

/** Start in the device language right away (no English flash), then apply the remembered choice. */
export async function initLocale() {
  setLocale(detectDeviceLocale());
  const saved = await loadLanguage();
  if (isSupportedLocale(saved)) setLocale(saved);
  return getLocale();
}

/** Switch language and remember it. */
export function chooseLocale(locale) {
  const next = setLocale(locale);
  saveLanguage(next);
  return next;
}

export function useLocale() {
  return useSyncExternalStore(subscribe, getLocale);
}

/** `t` that re-renders the component when the language changes. */
export function useT() {
  const locale = useLocale();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useCallback((key, vars) => t(key, vars), [locale]);
}
